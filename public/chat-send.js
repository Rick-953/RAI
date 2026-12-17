function beginForegroundStream(sessionId) {
  const stream = { sessionId: String(sessionId || ''), notices: new Set(), stopped: false };
  stream.requestReady = new Promise(resolve => { stream.resolveRequest = resolve; });
  appState.foregroundStream = stream;
  appState.currentRequestId = null;
  appState.isStreaming = true;
  syncComposerAction();
  return stream;
}

function bindForegroundRequest(stream, requestId) {
  if (stream !== appState.foregroundStream) return;
  stream.resolveRequest();
  if (!requestId || appState.currentRequestId === requestId) return;
  appState.currentRequestId = requestId;
  if (stream.stopped) void stopGeneration();
  // The subscription may have received the first snapshot before fetch returned its headers.
  removeLiveStreamMessages(requestId);
}

function showContextCompressionNotice(event, stream) {
  if (stream !== appState.foregroundStream) return;
  const shortened = Number(event.truncatedToolResults) > 0;
  const kind = shortened ? 'tool' : 'history';
  if (stream.notices.has(kind)) return;
  stream.notices.add(kind);
  const chinese = isChineseLanguage(appState.language);
  if (shortened) {
    showToast(chinese ? '工具输出过长，发送给模型的内容已截取。已完成的操作不会自动重复。'
      : 'Tool output was shortened for the model. Completed operations won’t be repeated automatically.');
  } else {
    showToast(chinese ? '上下文已自动压缩，原始历史仍然保留。' : 'Context compressed automatically. Original history retained.');
  }
}

const CHAT_STREAM_CONTINUATION_LIMIT = 2;

function mergeContinuationText(previous = '', next = '') {
  const left = String(previous || '');
  const right = String(next || '');
  if (!right) return left;
  if (!left) return right;
  if (right === left || left.endsWith(right)) return left;
  if (right.startsWith(left)) return right;

  const maxOverlap = Math.min(left.length, right.length, 12000);
  for (let length = maxOverlap; length > 0; length -= 1) {
    if (left.slice(-length) === right.slice(0, length)) {
      return left + right.slice(length);
    }
  }
  const separator = /\s$/.test(left) || /^\s/.test(right) ? '' : '\n\n';
  return `${left}${separator}${right}`;
}

function buildChatContinuationMessages(messages, partialContent) {
  const instruction = isChineseLanguage(appState.language)
    ? '上一条回答的传输意外中断。请只从中断处继续完成，不要重复已经输出的内容，也不要解释中断原因。'
    : 'The previous answer stream was interrupted. Continue only from the cutoff, without repeating existing text or explaining the interruption.';
  return [
    ...(Array.isArray(messages) ? messages : []),
    { role: 'assistant', content: String(partialContent || '') },
    { role: 'user', content: instruction }
  ];
}

async function recoverIncompleteChatStream({
  basePayload,
  messages,
  flowSegments,
  partialContent = '',
  partialReasoning = '',
  continuationOfRequestId = '',
  stream = null
} = {}) {
  let content = String(partialContent || '');
  let reasoning = String(partialReasoning || '');
  let sources = [];
  let model = '';
  const rootRequestId = String(continuationOfRequestId || '');
  let requestId = rootRequestId;
  let errorMessage = '';

  for (let attempt = 1; attempt <= CHAT_STREAM_CONTINUATION_LIMIT; attempt += 1) {
    if (stream && (stream.stopped || stream !== appState.foregroundStream)) break;
    const response = await fetch(`${API_BASE}/chat/stream`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${appState.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        ...(basePayload || {}),
        messages: buildChatContinuationMessages(messages, content),
        skipUserSave: true,
        continuationOfRequestId: rootRequestId || null,
        continuationPrefix: content,
        continuationAttempt: attempt
      })
    });
    if (!response.ok) {
      errorMessage = await getApiErrorMessage(response, `HTTP ${response.status}`);
      continue;
    }
    requestId = String(response.headers.get('X-Request-ID') || requestId || '').trim();
    if (stream) bindForegroundRequest(stream, requestId);
    if (!response.body) {
      errorMessage = isChineseLanguage(appState.language) ? '续传响应体为空' : 'Continuation response body is empty';
      continue;
    }

    const reader = window.RaiDiagnostics ? window.RaiDiagnostics.reader(response) : response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let attemptContent = '';
    let attemptReasoning = '';
    let receivedDone = false;
    let terminalFailure = false;
    let warned = false;
    let answerOffset = -1;
    const tools = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (value) buffer += decoder.decode(value, { stream: !done });
        if (done) buffer += decoder.decode();
        const lines = buffer.split(/\r?\n/);
        buffer = done ? '' : (lines.pop() || '');
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data: ')) continue;
          const raw = trimmed.slice(6);
          if (!raw || raw === '[DONE]') continue;
          let event;
          try {
            event = JSON.parse(raw);
          } catch (_) {
            continue;
          }
          if (isToolStatusEvent(event) || event.type === 'local_agent_tool_call' || event.type === 'tool_pending_client') {
            tools.push({ offset: attemptContent.length, row: executionToolSegment(event) });
          } else if (event.type === 'answer_start' && Number.isInteger(event.content_offset) && event.content_offset >= 0 && answerOffset < 0) {
            answerOffset = event.content_offset;
          } else if (event.type === 'done') {
            if (event.actualModel) model = event.actualModel;
            receivedDone = true;
            terminalFailure ||= event.degraded === true || warned;
          } else if (event.type === 'content' && event.content) {
            attemptContent += event.content;
          } else if (event.type === 'reasoning' && event.content) {
            attemptReasoning += String(event.content);
          } else if (event.type === 'sources' && Array.isArray(event.sources)) {
            sources = mergeAndReindexSources(sources, event.sources);
          } else if (event.type === 'context_compressed') {
            if (stream) showContextCompressionNotice(event, stream);
          } else if (event.type === 'model_info' && event.model) {
            model = event.actualModel || event.model;
          } else if (event.type === 'stream_warning') {
            warned = true;
            errorMessage = String(event.message || '');
          } else if (event.type === 'error' || event.type === 'cancelled') {
            terminalFailure = true;
            if (stream && event.type === 'cancelled') stream.stopped = true;
            errorMessage = String(event.message || event.error || event.type);
          } else if (event.choices?.[0]?.delta?.content) {
            attemptContent += event.choices[0].delta.content;
          }
        }
        if (done) break;
      }
    } catch (error) {
      errorMessage = String(error?.message || 'continuation_stream_interrupted');
    }

    // Offset the new events after any text overlap removed by the existing continuation merger.
    let cursor = content.length;
    content = mergeContinuationText(content, attemptContent);
    const attemptStart = content.length - attemptContent.length;
    for (const { offset, row } of tools) {
      const end = Math.max(cursor, attemptStart + offset);
      appendExecutionContent(flowSegments, content.slice(cursor, end), cursor);
      if (Number.isInteger(row.trace?.content_offset)) row.content_offset = attemptStart + row.trace.content_offset;
      appendExecutionEvent(flowSegments, row);
      cursor = end;
    }
    appendExecutionContent(flowSegments, content.slice(cursor), cursor);
    reasoning = mergeContinuationText(reasoning, attemptReasoning);
    if (receivedDone || terminalFailure || tools.length) {
      return { completed: receivedDone && !terminalFailure && !warned && !stream?.stopped, content, reasoning, sources, model, requestId, attempts: attempt,
        finalOffset: answerOffset < 0 ? -1 : attemptStart + answerOffset, error: errorMessage };
    }
  }

  return {
    completed: false,
    content,
    reasoning,
    sources,
    model,
    requestId,
    attempts: CHAT_STREAM_CONTINUATION_LIMIT,
    error: errorMessage || 'missing_done_event'
  };
}

function appendVisibleInterjection(interjection) {
  const content = String(interjection?.content || '').trim();
  if (!content) return;
  // The HTTP acknowledgement and the stream echo can arrive in either order.
  if (interjection.createdAt && appState.messages.some(message => message.interjection &&
      message.created_at === interjection.createdAt && message.content === content)) return;
  const message = {
    role: 'user',
    content,
    created_at: interjection?.createdAt || new Date().toISOString(),
    interjection: true
  };
  appState.messages.push(message);
  if (typeof renderMessages === 'function') renderMessages();
  if (typeof scrollToBottom === 'function') scrollToBottom();
  const row = document.getElementById('messagesList')?.children[appState.messages.length - 1];
  if (row?.__raiMessage === message) return row;
}

async function submitStreamingInterjection(messageText) {
  const content = String(messageText || '').replace(/\r\n/g, '\n').trim();
  if (!content) return false;
  // Match normalizeStreamingInterjection on the server before it slices UTF-16.
  if (content.length > 1200) {
    showToast(i18nText('composer-interject-limit'));
    return false;
  }
  const hasAttachments = currentAttachments.length > 0;
  const stream = composerStream();
  const navigation = appState.sessionNavigationGeneration;
  const input = document.getElementById('messageInput');
  const draft = input.value;
  if (stream?.requestReady && !appState.currentRequestId) {
    await stream.requestReady;
    if (stream !== composerStream() || draft !== input.value) return false;
  }
  const requestId = appState.currentRequestId || stream?.requestId;
  if (!requestId || stream?.stopped) {
    showToast(isChineseLanguage(appState.language) ? '当前回答暂时无法插话，草稿已保留。' : 'Cannot interject right now. Your draft was kept.');
    return false;
  }

  try {
    const response = await fetch(`${API_BASE}/chat/interject`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${appState.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        requestId,
        message: content
      })
    });
    if (!response.ok) {
      if (response.status === 404) releaseResumedStream(requestId);
      throw new Error(`HTTP ${response.status}`);
    }
    const { item } = await response.json();
    if (navigation !== appState.sessionNavigationGeneration) return true;
    let origin = null;
    if (input.value === draft && draft.trim() === content) {
      origin = captureDraftOrigin(input, content);
      input.value = '';
      autoResizeInput();
    }
    const interjection = item || { content, createdAt: new Date().toISOString() };
    if (stream === composerStream() && appState.activeResearch?.isResearch && appState.activeResearch.state) {
      appState.activeResearch.state.interjections.push(interjection);
      appState.activeResearch.render?.();
      scrollToBottom();
    } else {
      const row = appendVisibleInterjection(interjection);
      if (origin && row && !cancelDraftFlight && stream === composerStream()) {
        startDraftFlight(origin, row, stream);
      }
    }
    if (hasAttachments) {
      showToast(isChineseLanguage(appState.language) ? '回答生成中，插话暂不支持附件；已只发送文字' : 'While generating, interjections send text only; attachments were skipped');
    } else {
      showToast(isChineseLanguage(appState.language) ? '已加入当前讨论' : 'Added to current discussion');
    }
    return true;
  } catch (error) {
    console.error(' 讨论插话失败:', error);
    if (navigation !== appState.sessionNavigationGeneration) return false;
    showToast(isChineseLanguage(appState.language) ? '插话发送失败，请稍后重试' : 'Failed to add message to the discussion');
    return false;
  }
}

let cancelDraftFlight = null;

function captureDraftOrigin(input, message) {
  if (!message || input.value.trim() !== message || matchMedia('(prefers-reduced-motion: reduce)').matches) return null;
  const rect = input.getBoundingClientRect();
  return rect.width && rect.height ? rect : null;
}

function startDraftFlight(origin, row, stream) {
  cancelDraftFlight?.();
  if (!origin || !row?.classList.contains('user')) return;
  const target = row.querySelector('.message-content > .message-text');
  if (!target || target.querySelector('video, audio, iframe, img, canvas')) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const generation = appState.sessionNavigationGeneration;
  const duration = 1000;
  row.classList.remove('message-entering');
  const box = target.getBoundingClientRect();
  if (!box.width || !box.height) return;

  // Keep the real bubble in flow. This inert copy can cross the scroll clip
  // without moving the scroll anchor or changing the composer's hit targets.
  const bubble = target.cloneNode(true);
  bubble.removeAttribute('id');
  for (const node of bubble.querySelectorAll('[id]')) node.removeAttribute('id');
  bubble.inert = true;
  bubble.setAttribute('aria-hidden', 'true');
  bubble.classList.add('draft-flight');
  const style = getComputedStyle(target);
  const insetX = parseFloat(style.paddingLeft);
  const insetY = parseFloat(style.paddingTop);
  const fromX = origin.left - insetX;
  const fromY = origin.top - insetY;
  const startScale = Math.min(1, (origin.width + 2 * insetX) / box.width);
  const crop = Math.max(0, box.height - origin.height - 2 * insetY);
  const surface = style.backgroundColor;
  bubble.style.width = box.width + 'px';
  bubble.style.lineHeight = style.lineHeight;
  bubble.style.fontSize = style.fontSize;
  document.body.appendChild(bubble);
  target.classList.add('draft-in-flight');

  const started = performance.now();
  let last = started;
  let landingY = Math.min(box.top, fromY);
  let frameId;
  function finish() {
    cancelAnimationFrame(frameId);
    cancelDraftFlight = null;
    row.style.removeProperty('--draft-arrival');
    target.classList.remove('draft-in-flight');
    bubble.remove();
  }
  function frame(now) {
    const elapsed = Math.max(0, now - last);
    last = Math.max(last, now);
    const progress = (last - started) / duration;
    if (progress >= 1 || reduced.matches || !target.isConnected || stream.stopped || stream.aborted ||
        generation !== appState.sessionNavigationGeneration || appState.scrollFollowMode === 'pausedByUser') {
      finish();
      return;
    }
    // The keyboard, streamed reply and attachments can all move the landing point.
    const end = target.getBoundingClientRect();
    if (!end.width || Math.abs(end.width - box.width) > 1) return finish();
    const smoothing = Math.min(48, (1 - progress) * duration / 3);
    const destinationY = progress < .12 ? Math.min(fromY, end.top) : end.top;
    landingY += (destinationY - landingY) * (1 - Math.exp(-elapsed / smoothing));
    const travel = 1 - Math.pow(1 - Math.min(1, progress / .8), 2.35);
    const lift = Math.sin(Math.PI * travel);
    const settle = Math.max(0, (progress - .64) / .36);
    const recoil = Math.sin(settle * Math.PI * 2) * (1 - settle);
    const x = fromX + (end.left - fromX) * travel + 3 * recoil;
    const arc = Math.min(56, 18 + Math.abs(end.left - fromX) * .095);
    const y = fromY + (landingY - fromY) * travel - arc * lift - 7 * recoil;
    const scale = startScale + (1 - startScale) * travel + .055 * lift + .009 * recoil;
    bubble.style.transform = `translate3d(${x}px,${y}px,0) perspective(950px)
      rotateX(${7 * lift}deg) rotateY(${-4 * lift}deg) rotateZ(${-1.7 * lift}deg) scale(${scale})`;
    bubble.style.backgroundColor = `color-mix(in srgb, ${surface} ${Math.min(100, travel * 210)}%, transparent)`;
    bubble.style.boxShadow = `0 ${2 + 13 * lift}px ${6 + 22 * lift}px rgb(0 0 0 / ${.06 + .17 * lift})`;
    if (crop) bubble.style.maxHeight = box.height - crop * (1 - travel) + 'px';
    if (progress > .5) row.style.setProperty('--draft-arrival', Math.min(1, (progress - .5) * 4));
    frameId = requestAnimationFrame(frame);
  }
  cancelDraftFlight = finish;
  frame(started);
}

async function sendChatMessage(message = null, options = {}) {
  const input = document.getElementById('messageInput');
  if (!input) {
    console.error(' 消息输入框未找到');
    return;
  }
  const streamAtSend = composerStream();
  const navigation = appState.sessionNavigationGeneration;
  const draft = input.value;
  const staleSend = () => streamAtSend !== composerStream() || navigation !== appState.sessionNavigationGeneration
    || draft !== input.value;
  // 如果在 ChatFlow iframe 模式下，发送前先请求最新的画布上下文
  if (isChatFlowIframeMode) {
    console.log(' 发送前请求画布上下文...');
    await new Promise(resolve => requestCanvasContext(resolve));
  }

  // 检测超长输入并自动转换为文件附件
  if (!isComposerStreaming() && await checkAndConvertLongInput()) {
    // 输入已被转换为附件，等待下次发送
    return;
  }

  if (options.preferenceSource && !canContinuePreferences(options.preferenceSource)) return;
  const providedMessage = message !== null && message !== undefined ? String(message).trim() : '';
  const messageText = providedMessage || input.value.trim();
  const immediateTitleSource = messageText
    || currentAttachments[0]?.originalName
    || currentAttachments[0]?.fileName
    || message;
  const immediateConversationTitle = deriveImmediateConversationTitleFromUserMessage(immediateTitleSource);

  // 附件还在上传时先等待上传完成，否则聊天请求会先发出去、LLM 看不到刚选的文件。
  if (pendingAttachmentUpload) {
    if (sendWaitingForAttachmentUpload) return;
    const previousFailures = failedAudioUploads;
    sendWaitingForAttachmentUpload = true;
    showToast(isChineseLanguage(appState.language) ? '正在等待附件上传完成…' : 'Waiting for the attachment upload to finish…');
    try {
      while (pendingAttachmentUpload) await pendingAttachmentUpload;
    } catch (uploadWaitError) {
      showToast(isChineseLanguage(appState.language) ? '附件上传失败，请重试。' : 'Attachment upload failed. Please retry.');
      return;
    } finally {
      sendWaitingForAttachmentUpload = false;
    }
    if (failedAudioUploads !== previousFailures) return;
  }

  // 允许只发送附件（无文字内容）
  if (!messageText && currentAttachments.length === 0) return;
  const audioFiles = currentAttachments.filter(item => item.type === 'audio');
  if (audioFiles.length && !appState.customApiMode) {
    if (isComposerStreaming() || audioFiles.some(item => !item.fileId && !item.filePath)) {
      showToast(i18nText('audio-unsent'));
      return;
    }
    const target = resolveSendRequestConfig(options).model;
    if (isModelDisabledByAdmin('gpt-6.3-astra') && !target.startsWith('gemini-')) {
      showToast(i18nText('audio-disabled'));
      return;
    }
    if (!['gemini-3-flash', 'gemini-3.6-flash-low'].includes(target) && (
        !['auto', 'fast-auto', 'think-auto', 'gpt-6.3-astra'].includes(target)
        || currentAttachments.some(item => item.type === 'video')
        || audioFiles.some(item => !/\.(wav|mp3)$/i.test(item.fileName || item.originalName)))) {
      showToast(i18nText('audio-format'));
      return;
    }
  }
  const selectedSkillNames = window.RaiWebSkills ? window.RaiWebSkills.prepareSend(resolveSendRequestConfig(options)) : [];
  if (selectedSkillNames === null) return;
  const selectedSkillDraft = window.RaiWebSkills?.captureDraft?.();
  if (window.RaiLocalAgent?.isSelected?.()) {
    if (resolveSendRequestConfig(options).researchMode !== 'off' || appState.agentMode === true || appState.customApiMode) {
      showToast(isChineseLanguage(appState.language)
        ? '远程电脑暂不支持研究讨论或自定义 API。请切回普通对话执行电脑任务，或明确断开电脑后再使用这些模式；本次未发送。'
        : 'Remote PC tools are unavailable in Research or Custom API mode. Use normal chat for PC tasks, or explicitly disconnect first. Nothing was sent.');
      return;
    }
    try { await window.RaiLocalAgent.prepareChat(); }
    catch (error) { showToast(error.message || '远程电脑未连接；本次未发送。'); return; }
  }
  if (staleSend()) return;
  if (appState.abortController) {
    showToast(i18nText('custom-api-generating'));
    return;
  }
  if (appState.customApiMode) {
    if (!await requireCustomApiAccount()) return;
    if (staleSend()) return;
    if (currentAttachments.length || selectedSkillNames.length || appState.agentMode || isResearchModeEnabled()) {
      showToast(i18nText('custom-api-text-only', '自定义 API 当前支持文字对话，请移除附件或技能，并关闭 Agent／研究模式后再发送。')); return;
    }
    if (isComposerStreaming()) { showToast(i18nText('custom-api-generating')); return; }
    if (!messageText) {
      showToast(isChineseLanguage(appState.language) ? '自定义 API 模式暂不支持仅发送附件' : 'Attachments-only messages are unavailable in custom API mode');
      return;
    }
    const composerOrigin = firstSendOrigin();
    const draftOrigin = captureDraftOrigin(input, messageText);
    input.value = '';
    autoResizeInput();
    appState.messages.push({ role: 'user', content: messageText, created_at: new Date().toISOString() });
    renderMessages({ composerOrigin });
    return sendCustomApiMessage(buildContextMessagesFromState(appState.messages), captureUserAuthContext(), draftOrigin);
  }
  closeModelModal();
  if (isComposerStreaming()) {
    if (!messageText) {
      showToast(isChineseLanguage(appState.language) ? '回答生成中，插话需要输入文字' : 'Type text to interject while generating');
      return;
    }
    await submitStreamingInterjection(messageText);
    return;
  }

  if (!appState.currentSession && appState.currentSessionMemoryMode !== 'classic-temp') {
    let created = false;
    appState.sendStarting = true;
    try {
      created = await createNewSession({
        focus: false,
        preserveComposerMode: true,
        preserveInternetMode: true,
        webSkillDraft: selectedSkillDraft,
        initialTitle: immediateConversationTitle,
        preserveCanvasDraft: chatFlowState.isOpen
      });
    } finally {
      appState.sendStarting = false;
    }
    if (!created || !appState.currentSession) return;
  }

  const sendOwner = appState.user?.id;
  const sendGeneration = appState.sessionNavigationGeneration;
  const canvasFlowId = chatFlowState.isOpen
    ? await ensureCanvasFlowForSend()
    : null;
  if (sendGeneration !== appState.sessionNavigationGeneration || sendOwner !== appState.user?.id) return;

  if (options.preferenceSource && !canContinuePreferences(options.preferenceSource)) return;
  if (selectedSkillDraft && !window.RaiWebSkills.consume(selectedSkillDraft)) return;
  const composerOrigin = firstSendOrigin();
  const draftOrigin = captureDraftOrigin(input, messageText);
  input.value = '';
  autoResizeInput();

  //  处理引用内容
  let finalMessageContent = messageText || message || (isChineseLanguage(appState.language) ? '请分析这个文件' : 'Please analyze this file.');
  if (appState.currentQuote) {
    const quoteLabel = appState.currentQuote.role === 'user'
      ? (isChineseLanguage(appState.language) ? '引用用户' : 'Quoting User')
      : (isChineseLanguage(appState.language) ? '引用AI' : 'Quoting AI');
    // 截取引用内容（最多200字符）
    const quotedContent = (appState.currentQuote.content || '').slice(0, 200) +
      (appState.currentQuote.content.length > 200 ? '...' : '');
    finalMessageContent = `${quoteLabel}：${quotedContent}\n---\n${messageText || message || ''}`.trim();

    // 清除引用状态
    appState.currentQuote = null;
    updateQuoteUI();
    console.log(' 引用内容已添加到消息');
  }

	  // 构建带附件的用户消息
	  syncCurrentSessionTitleNow(immediateConversationTitle || deriveImmediateConversationTitleFromUserMessage(finalMessageContent));

	  const userMsg = {
	    role: 'user',
	    content: finalMessageContent,
    created_at: new Date().toISOString()
  };

  // Send every attached file as owned metadata; never inline large Base64 or local blob URLs.
  if (currentAttachments.length) {
    userMsg.attachments = currentAttachments.map(attachment => ({
      type: attachment.type,
      fileName: attachment.fileName,
      originalName: attachment.originalName || attachment.fileName,
      mimeType: attachment.mimeType || '',
      size: attachment.size || 0,
      fileId: attachment.fileId || null,
      filePath: attachment.filePath || null
    }));
    console.log(' 消息包含附件', { count: userMsg.attachments.length, metadataMode: true });
  }

  appState.messages.push(userMsg);
  chatFlowState.messages = appState.messages;
  renderMessages({ composerOrigin });

  // 构建发送给服务器的消息数组；重新生成折叠的旧回复仅供用户查看，不再进入模型上下文。
  const messages = buildContextMessagesFromState(appState.messages, { includeLastUserTimeHint: true });

  // ==================== ChatFlow 画布上下文注入 ====================
  // 如果在 ChatFlow iframe 模式下，将画布上下文附加到最后一条用户消息
  if (isChatFlowIframeMode && chatFlowCanvasContext) {
    const lastUserMsgIndex = messages.map(m => m.role).lastIndexOf('user');
    if (lastUserMsgIndex >= 0) {
      messages[lastUserMsgIndex] = {
        ...messages[lastUserMsgIndex],
        content: messages[lastUserMsgIndex].content + '\n\n' + chatFlowCanvasContext
      };
      console.log(' 已注入画布上下文到用户消息');
    }
  }

  // 清除当前附件
  const hadAttachment = currentAttachments.length > 0;
  removeAttachment();
  window.RaiWebSkills?.sealConsumed?.(selectedSkillDraft);
  updateAttachmentUI();  // 更新UI显示

  const requestConfig = resolveSendRequestConfig(options);
  let actualRequestModel = null; // Per-turn provenance; never inherit another conversation's model.
  appState.lastModelUsed = '';

  const streamSessionId = String(appState.currentSession?.id || '');
  const streamNavigationGeneration = appState.sessionNavigationGeneration;
  const streamOwner = appState.user?.id;
  let canvasPatch = null;
  const stream = beginForegroundStream(streamSessionId);
  const isActiveStreamSession = () => (
    stream === appState.foregroundStream &&
    streamOwner === appState.user?.id &&
    streamNavigationGeneration === appState.sessionNavigationGeneration &&
    streamSessionId === String(appState.currentSession?.id || '')
  );
  let streamRequestId = '';
  if (chatFlowState.isOpen) {
    setChatFlowActivityNotice(
      isChineseLanguage(appState.language) ? 'RAI 正在处理画布' : 'RAI is working with the canvas',
      getChatFlowWorkingSummary()
    );
  }

  const aiMsgDiv = document.createElement('div');
  aiMsgDiv.className = 'message assistant';
  armMessageEntranceAnimation(aiMsgDiv);
  aiMsgDiv.dataset.raiStreamActive = '1';
  aiMsgDiv.dataset.raiMessageKey = `active-stream:${streamSessionId}:${Date.now()}`;
  const thinkingLabelText = '';

  // 根据当前模式确定初始加载状态文本
  const initialStatusText = appState.internetMode
    ? (isChineseLanguage(appState.language) ? '联网搜索中...' : 'Searching...')
    : (requestConfig.thinkingMode
      ? (isChineseLanguage(appState.language) ? '推理中...' : 'Reasoning...')
      : (isChineseLanguage(appState.language) ? '思考中...' : 'Thinking...'));
  const currentResearchMode = requestConfig.researchMode;
  const enableProcessTrace = currentResearchMode === 'fast' || currentResearchMode === 'deep';
  const isResearchModeActive = enableProcessTrace;
  const processTraceStepHtml = enableProcessTrace ? `
            <!-- 步骤2: AI 实时讨论 -->
            <div class="thinking-step" id="stepProcessTrace" data-status="pending">
              <div class="thinking-step-node"></div>
              <div class="thinking-step-content">
                <button class="process-trace-toggle" id="processTraceToggle" type="button" aria-controls="processTraceList" aria-expanded="false">
                  <span>${isChineseLanguage(appState.language) ? 'AI 实时讨论' : 'Live AI Discussion'}</span>
                  <span class="disclosure-chevron" aria-hidden="true"></span>
                </button>
                <div class="thinking-step-detail" id="processTraceDetail">${isChineseLanguage(appState.language) ? '等待模型输出...' : 'Waiting for model output...'}</div>
                <div class="agent-trace-toolbar" id="agentTraceToolbar" style="display: none;">
                  <button class="agent-trace-btn" id="agentExpandAllBtn">${isChineseLanguage(appState.language) ? '展开全部' : 'Expand All'}</button>
                  <button class="agent-trace-btn" id="agentCollapseAllBtn">${isChineseLanguage(appState.language) ? '折叠全部' : 'Collapse All'}</button>
                </div>
                <div class="agent-task-list" id="agentTaskList"></div>
                <div class="agent-draft-list" id="agentDraftList"></div>
                <div class="agent-metrics" id="agentMetrics" style="display: none;"></div>
                <div class="process-trace-list" id="processTraceList" inert></div>
              </div>
            </div>
            ` : '';

  aiMsgDiv.innerHTML = `
        <div class="message-avatar">
          <span class="rai-saturn ai-avatar processing" aria-hidden="true"></span>
          <span class="loading-status">${initialStatusText}</span>
        </div>
        <div class="message-content">
          <!-- 搜索状态显示区域 -->
          <div class="search-status" id="searchStatus" style="display: none;">
            <span id="searchStatusText">正在分析问题...</span>
          </div>

          <!-- 思考 / 研究过程 UI -->
          <div class="thinking-timeline ${isResearchModeActive ? 'research-chat-timeline' : ''}" id="thinkingTimeline" style="display: none;">
            <!-- 步骤1: 分析问题 -->
            <div class="thinking-step" id="stepToolDecision" data-status="pending">
              <div class="thinking-step-node"></div>
              <div class="thinking-step-content">
                <div class="thinking-step-title">${isResearchModeActive
                  ? (isChineseLanguage(appState.language) ? '多模型讨论' : 'Multi-model Discussion')
                  : (isChineseLanguage(appState.language) ? 'RAI正在分析问题' : 'RAI Analyzing')}</div>
                <div class="thinking-step-detail" id="toolDecisionDetail"></div>
              </div>
            </div>
            ${processTraceStepHtml}

            <!-- 动态步骤：搜索 / 生成 按真实事件顺序追加 -->
            <div id="timelineDynamicSteps"></div>

            <!-- 当前轮工具调用详情 -->
            <div class="tool-trace-panel" id="toolTracePanel" hidden>
              <div class="tool-trace-heading">
                <span>${isChineseLanguage(appState.language) ? '工具调用' : 'Tool calls'}</span>
                <span class="tool-trace-count" id="toolTraceCount">0</span>
              </div>
              <div class="tool-trace-list" id="toolTraceList" aria-live="polite"></div>
            </div>

          <div class="rai-reasoning-block" id="raiReasoningBlock" data-reasoning-mode="collapsed" style="display: none;">
            <div class="rai-reasoning-header">
              <button class="rai-reasoning-toggle" aria-expanded="false" aria-controls="raiReasoningContent" id="raiReasoningToggle" type="button">
                <span class="rai-reasoning-label">
                  <span class="rai-reasoning-icon">${getSvgIcon('psychology', 'material-symbols-outlined', 14)}</span>
                  <span>${isChineseLanguage(appState.language) ? '思考过程' : 'Thinking'}</span>
                </span>
                <span class="disclosure-chevron" aria-hidden="true"></span>
              </button>
              <span class="rai-reasoning-modes" role="group">
                <button type="button" class="rai-reasoning-mode selected" data-reasoning-mode="collapsed" aria-pressed="true" aria-label="${isChineseLanguage(appState.language) ? '折叠思考' : 'Collapse thinking'}">${getSvgIcon('unfold_less', 'material-symbols-outlined', 15)}</button>
                <button type="button" class="rai-reasoning-mode" data-reasoning-mode="live" aria-pressed="false" aria-label="${isChineseLanguage(appState.language) ? '滚动思考' : 'Live thinking'}">${getSvgIcon('vertical_align_bottom', 'material-symbols-outlined', 15)}</button>
                <button type="button" class="rai-reasoning-mode" data-reasoning-mode="expanded" aria-pressed="false" aria-label="${isChineseLanguage(appState.language) ? '展开思考' : 'Expand thinking'}">${getSvgIcon('unfold_more', 'material-symbols-outlined', 15)}</button>
              </span>
            </div>
            <div class="rai-reasoning-content" id="raiReasoningContent" inert></div>
          </div>
          </div>

          <div class="message-text stream-flow" id="streamingContent"></div>
        </div>
      `;

  const messagesList = document.getElementById('messagesList');
  startDraftFlight(draftOrigin, messagesList?.lastElementChild, stream);
  if (messagesList) {
    messagesList.appendChild(aiMsgDiv);
  }

  // 添加思考折叠功能的事件监听器
  // 思考内容折叠按钮（圆角矩形，无描边，正文位置）
  const raiReasoningBlock = aiMsgDiv.querySelector('#raiReasoningBlock');
  const raiReasoningToggle = aiMsgDiv.querySelector('#raiReasoningToggle');
  const raiReasoningContent = aiMsgDiv.querySelector('#raiReasoningContent');
  if (raiReasoningToggle && raiReasoningBlock) {
    raiReasoningToggle.addEventListener('click', function () {
      const next = appState.thinkingUIMode === 'collapsed' ? 'expanded' : 'collapsed';
      setReasoningDisplayMode(next);
      if (raiReasoningContent && next !== 'collapsed') raiReasoningContent.scrollTop = raiReasoningContent.scrollHeight;
    });
    raiReasoningBlock.querySelectorAll('[data-reasoning-mode]').forEach((button) => {
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        setReasoningDisplayMode(button.dataset.reasoningMode);
      });
    });
  }

  scrollToBottom();

  // 时间轴元素引用
  const thinkingTimeline = aiMsgDiv.querySelector('#thinkingTimeline');
  const stepToolDecision = aiMsgDiv.querySelector('#stepToolDecision');
  const timelineDynamicSteps = aiMsgDiv.querySelector('#timelineDynamicSteps');
  const stepProcessTrace = aiMsgDiv.querySelector('#stepProcessTrace');
  const stepDeepThinking = null;
  const toolDecisionDetail = aiMsgDiv.querySelector('#toolDecisionDetail');
  let generatingStepEl = null;
  const processTraceDetail = aiMsgDiv.querySelector('#processTraceDetail');
  const processTraceList = aiMsgDiv.querySelector('#processTraceList');
  const processTraceToggle = aiMsgDiv.querySelector('#processTraceToggle');
  const agentTraceToolbar = aiMsgDiv.querySelector('#agentTraceToolbar');
  const agentExpandAllBtn = aiMsgDiv.querySelector('#agentExpandAllBtn');
  const agentCollapseAllBtn = aiMsgDiv.querySelector('#agentCollapseAllBtn');
  const agentTaskList = aiMsgDiv.querySelector('#agentTaskList');
  const agentDraftList = aiMsgDiv.querySelector('#agentDraftList');
  const agentMetrics = aiMsgDiv.querySelector('#agentMetrics');
  const deepThinkingContent = null;
  const toolStatusBar = aiMsgDiv.querySelector('#searchStatus');
  const toolStatusText = aiMsgDiv.querySelector('#searchStatusText');
  const toolTracePanel = aiMsgDiv.querySelector('#toolTracePanel');
  const toolTraceList = aiMsgDiv.querySelector('#toolTraceList');
  const toolTraceCount = aiMsgDiv.querySelector('#toolTraceCount');
  const toolTraceItems = new Map();
  const toolTraceSnapshots = new Map();
  const generatedArtifactAttachments = [];
  let activeToolTraceId = '';

  function appendGeneratedArtifact(attachment) {
    if (!attachment || !attachment.type || !aiMsgDiv) return;
    const identity = String(attachment.filePath || attachment.downloadPath || '');
    if (generatedArtifactAttachments.some((item) => String(item.filePath || item.downloadPath || '') === identity)) return;
    generatedArtifactAttachments.push(attachment);
  }

  function upsertToolTraceItem(event = {}) {
    if (!toolTraceList) return;
    const tool = String(event.tool || event.name || event.kind || 'tool');
    const id = String(event.tool_call_id || event.call_id || `${tool}:${event.round || 0}:${event.query || event.skill || event.file_name || event.url || ''}`);
    const status = String(event.status || 'running').toLowerCase();
    const isCurrent = status === 'running' || status === 'pending';
    if (toolTracePanel) toolTracePanel.hidden = true; // Tool details are shown in the ordered execution process.
    let item = toolTraceItems.get(id);
    if (!item) {
      item = document.createElement('div');
      item.className = 'tool-trace-item tool-trace-collapsed';
      item.dataset.traceId = id;
      item.innerHTML = '<button type="button" class="tool-trace-summary" aria-expanded="false"><span class="tool-trace-title"></span><span class="disclosure-chevron" aria-hidden="true"></span></button><div class="tool-trace-detail" tabindex="0"></div>';
      const summaryButton = item.querySelector('.tool-trace-summary');
      summaryButton?.addEventListener('click', () => {
        item.dataset.userToggled = '1';
        const expanded = item.classList.toggle('tool-trace-expanded');
        item.classList.toggle('tool-trace-collapsed', !expanded);
        summaryButton.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      });
      toolTraceList.appendChild(item);
      toolTraceItems.set(id, item);
    }
    const summary = item.querySelector('.tool-trace-summary');
    const detail = item.querySelector('.tool-trace-detail');
    const text = summarizeToolTrace(event);
    const title = summary?.querySelector('.tool-trace-title');
    if (title) title.textContent = text;
    if (detail) {
      const detailText = String(event.detail || event.output || event.message || '').slice(0, 12000);
      detail.textContent = detailText;
      const downloadUrl = String(event.download_url || event.downloadPath || '').trim();
      if (downloadUrl && !item.querySelector('.tool-trace-download')) {
        const download = document.createElement('a');
        download.className = 'tool-trace-download';
        download.href = downloadUrl;
        download.textContent = isChineseLanguage(appState.language) ? '下载' : 'Download';
        download.setAttribute('aria-label', isChineseLanguage(appState.language) ? '下载文件' : 'Download file');
        download.addEventListener('click', (clickEvent) => clickEvent.stopPropagation());
        item.appendChild(download);
      }
      toolTraceSnapshots.set(id, {
        id,
        tool,
        label: formatToolTraceLabel(tool),
        summary: text,
        detail: detailText,
        message: String(event.message || '').slice(0, 1000),
        status,
        query: String(event.query || (event.args && event.args.query) || '').slice(0, 500),
        skill: String(event.skill || (event.args && event.args.name) || '').slice(0, 200),
        file_name: String(event.file_name || '').slice(0, 240),
        url: String(event.url || '').slice(0, 500),
        download_url: String(event.download_url || event.downloadPath || '').slice(0, 1000),
        ts: Date.now()
      });
    }
    item.dataset.status = status;
    item.classList.toggle('tool-trace-current', isCurrent);
    if (item.dataset.userToggled !== '1') {
      item.classList.toggle('tool-trace-expanded', isCurrent);
      item.classList.toggle('tool-trace-collapsed', !isCurrent);
      if (summary) summary.setAttribute('aria-expanded', isCurrent ? 'true' : 'false');
    }
    if (activeToolTraceId && activeToolTraceId !== id) {
      const previous = toolTraceItems.get(activeToolTraceId);
      if (previous) {
        previous.classList.remove('tool-trace-current', 'tool-trace-expanded');
        previous.classList.add('tool-trace-collapsed');
      }
    }
    if (isCurrent) activeToolTraceId = id;
    if (toolTraceCount) toolTraceCount.textContent = String(toolTraceItems.size);
    if (isCurrent) toolTraceList.scrollTop = toolTraceList.scrollHeight;
  }

  function setReasoningDisplayMode(mode = 'collapsed') {
    const allowed = new Set(['collapsed', 'live', 'expanded']);
    const next = allowed.has(mode) ? mode : 'collapsed';
    appState.thinkingUIMode = next;
    if (!raiReasoningBlock) return;
    raiReasoningBlock.dataset.reasoningMode = next;
    raiReasoningBlock.classList.toggle('mode-live', next === 'live');
    raiReasoningBlock.classList.toggle('mode-expanded', next === 'expanded');
    raiReasoningBlock.classList.toggle('expanded', next !== 'collapsed');
    raiReasoningToggle?.setAttribute('aria-expanded', String(next !== 'collapsed'));
    if (raiReasoningContent) {
      raiReasoningContent.inert = next === 'collapsed';
      if (next === 'live') raiReasoningContent.scrollTop = raiReasoningContent.scrollHeight;
    }
    aiMsgDiv.querySelectorAll('.rai-reasoning-mode').forEach((button) => {
      const selected = button.dataset.reasoningMode === next;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
  }

  const agentRunState = {
    tasks: new Map(),
    drafts: new Map(),
    metrics: null,
    interjections: []
  };
  appState.activeResearch = {
    state: agentRunState,
    list: agentDraftList,
    isResearch: isResearchModeActive,
    render: () => renderAgentDrafts()
  };

  function mapNodeStatus(status = '') {
    const normalized = String(status || '').toLowerCase();
    if (normalized === 'thinking') return 'thinking';
    if (normalized === 'running' || normalized === 'start' || normalized === 'active') return 'running';
    if (normalized === 'done' || normalized === 'completed') return 'done';
    if (normalized === 'failed' || normalized === 'error') return 'failed';
    return 'pending';
  }

  function formatDuration(durationMs) {
    const ms = Number(durationMs || 0);
    if (!ms || ms < 1) return '';
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
  }

  function updateImageGenerationStatus(event = {}) {
    if (thinkingTimeline) thinkingTimeline.style.display = 'block';
    const rawMessage = String(event.message || '').trim();
    const prefix = isChineseLanguage(appState.language) ? '正在生成图片中' : 'Generating image';
    let text = rawMessage || prefix;
    if (event.status === 'running') {
      text = rawMessage && rawMessage !== prefix ? `${prefix} · ${rawMessage}` : prefix;
      updateStepStatus(getGeneratingStep(), 'active', text);
    } else if (event.status === 'complete') {
      text = isChineseLanguage(appState.language) ? '图片生成完成' : 'Image ready';
      updateStepStatus(getGeneratingStep(), 'active', text);
    } else if (event.status === 'failed') {
      text = isChineseLanguage(appState.language) ? '图片生成失败，已记录报错' : 'Image generation failed and was logged';
      updateStepStatus(getGeneratingStep(), 'failed', text);
    }

    if (toolStatusBar && toolStatusText) {
      toolStatusBar.classList.add('tool-status', 'image-generation-status');
      toolStatusBar.dataset.status = event.status || 'running';
      toolStatusBar.style.display = 'inline-flex';
      toolStatusText.textContent = text;
    }
    addProcessTraceItem('image', text);
    scrollToBottom();
  }

  function ensureAgentPanelVisible() {
    if (agentTraceToolbar) {
      agentTraceToolbar.style.display = 'flex';
    }
  }

  function renderAgentTaskList() {
    if (!agentTaskList) return;
    const ordered = Array.from(agentRunState.tasks.values()).sort((a, b) => {
      const aId = Number(a.taskId || 0);
      const bId = Number(b.taskId || 0);
      if (aId && bId) return aId - bId;
      return String(a.stepId || '').localeCompare(String(b.stepId || ''));
    });

    if (ordered.length === 0) {
      agentTaskList.innerHTML = '';
      return;
    }

    agentTaskList.innerHTML = '';
    for (const task of ordered) {
      const item = document.createElement('div');
      item.className = 'agent-task-item';
      item.dataset.stepId = task.stepId;

      const dot = document.createElement('span');
      dot.className = 'agent-task-dot';
      dot.setAttribute('data-status', task.status || 'pending');

      const textWrap = document.createElement('div');
      textWrap.className = 'agent-task-text';

      const title = document.createElement('div');
      title.className = 'agent-task-title';
      title.textContent = task.detail
        ? `${task.roleLabel || task.role || 'agent'}`
        : `${task.roleLabel || task.role || 'agent'} · ${task.stepId}`;

      const detail = document.createElement('div');
      detail.className = 'agent-task-detail';
      detail.textContent = `${task.detail || ''}${task.durationLabel ? ` · ${task.durationLabel}` : ''}`;

      textWrap.appendChild(title);
      textWrap.appendChild(detail);
      item.appendChild(dot);
      item.appendChild(textWrap);
      agentTaskList.appendChild(item);
    }
  }

  function setTaskState(payload = {}) {
    const stepId = payload.stepId || `task-${payload.taskId || 0}`;
    if (!stepId) return;
    const prev = agentRunState.tasks.get(stepId) || {};
    const roleName = payload.role || prev.role || 'custom';
    const roleLabel = formatAgentRole(roleName);
    const status = mapNodeStatus(payload.status || prev.status);
    const detail = payload.detail || prev.detail || '';
    const durationLabel = payload.durationMs != null ? formatDuration(payload.durationMs) : (prev.durationLabel || '');
    agentRunState.tasks.set(stepId, {
      ...prev,
      stepId,
      taskId: payload.taskId || prev.taskId || null,
      role: roleName,
      roleLabel,
      status,
      detail,
      durationLabel
    });
    ensureAgentPanelVisible();
    renderAgentTaskList();
  }

  function cleanResearchSpeechText(text = '') {
    const lines = String(text || '')
      .replace(/```[\s\S]*?```/g, '')
      .replace(/<\/?think>/gi, '')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .filter(line => !/^(结论状态|状态|status)\s*[：:]/i.test(line))
      .map(line => line.replace(/^(发言|观点|结论|speech)\s*[：:]\s*/i, '').trim())
      .filter(Boolean);
    const compact = (lines.join(' ') || String(text || '')).replace(/\s+/g, ' ').trim();
    return compact || (isChineseLanguage(appState.language) ? '正在输入...' : 'Typing...');
  }

  function renderAgentDrafts() {
    if (!agentDraftList) return;
    const ordered = Array.from(agentRunState.drafts.values()).sort((a, b) => Number(a.taskId || 0) - Number(b.taskId || 0));
    if (ordered.length === 0) {
      agentDraftList.innerHTML = '';
      return;
    }

    agentDraftList.innerHTML = '';
    agentDraftList.classList.toggle('research-chat-list', !!isResearchModeActive);
    for (const draft of ordered) {
      if (isResearchModeActive) {
        const bubble = document.createElement('div');
        bubble.className = `research-agent-bubble role-${String(draft.role || 'agent').replace(/[^a-z0-9_-]/gi, '')}`;
        bubble.dataset.status = draft.voteOk === true ? 'ok' : (draft.voteOk === false ? 'issue' : 'talking');

        const avatar = document.createElement('span');
        avatar.className = 'research-agent-avatar';
        avatar.textContent = formatResearchAgentLabel(draft.role).slice(0, 1).toUpperCase();

        const card = document.createElement('div');
        card.className = 'research-agent-card';

        const head = document.createElement('div');
        head.className = 'research-agent-head';

        const meta = document.createElement('div');
        meta.className = 'research-agent-meta';

        const name = document.createElement('div');
        name.className = 'research-agent-name';
        name.textContent = formatResearchAgentLabel(draft.role);

        const sub = document.createElement('div');
        sub.className = 'research-agent-round';
        sub.textContent = draft.round
          ? (isChineseLanguage(appState.language) ? `第 ${draft.round} 轮` : `Round ${draft.round}`)
          : (draft.task || '');

        meta.appendChild(name);
        meta.appendChild(sub);
        head.appendChild(meta);

        const text = document.createElement('div');
        text.className = 'research-agent-text';
        text.textContent = cleanResearchSpeechText(draft.content || draft.summary || (isChineseLanguage(appState.language) ? '正在输入...' : 'Typing...'));

        card.appendChild(head);
        card.appendChild(text);

        const reasoning = getResearchReasoningText(draft);
        if (reasoning) {
          const thinkingId = `live-research-thinking-${draft.taskId || Math.random().toString(36).slice(2)}`;
          const wrapper = document.createElement('div');
          wrapper.innerHTML = createResearchThinkingHtml(reasoning, thinkingId).trim();
          const thinkingNode = wrapper.firstElementChild;
          if (thinkingNode) {
            card.appendChild(thinkingNode);
          }
        }

        bubble.appendChild(avatar);
        bubble.appendChild(card);
        agentDraftList.appendChild(bubble);
        bindResearchThinkingToggles(bubble);
        continue;
      }

      const item = document.createElement('div');
      item.className = 'agent-draft-item';
      item.dataset.taskId = String(draft.taskId || '');

      const header = document.createElement('button');
      header.className = `agent-draft-header ${draft.expanded ? 'expanded' : ''}`;
      header.type = 'button';
      header.setAttribute('aria-expanded', String(Boolean(draft.expanded)));

      const left = document.createElement('span');
      left.className = 'agent-draft-title';
      left.textContent = `${formatAgentRole(draft.role)} · task-${draft.taskId}`;

      const right = document.createElement('span');
      right.className = 'agent-draft-meta';
      const totalTokens = Number(draft.usage?.total_tokens || 0);
      const contentLength = String(draft.content || '').length;
      right.textContent = totalTokens > 0
        ? `tokens ${totalTokens}`
        : (isChineseLanguage(appState.language) ? `${contentLength} 字` : `${contentLength} chars`);

      const icon = document.createElement('span');
      icon.className = 'agent-draft-toggle disclosure-chevron';
      icon.setAttribute('aria-hidden', 'true');

      header.appendChild(left);
      header.appendChild(right);
      header.appendChild(icon);

      const summary = document.createElement('div');
      summary.className = 'agent-draft-summary';
      summary.textContent = draft.summary || '';

      const body = document.createElement('pre');
      body.className = `agent-draft-content ${draft.expanded ? 'expanded' : ''}`;
      body.textContent = draft.content || (isChineseLanguage(appState.language) ? '（草稿生成中或暂无正文）' : '(Draft is streaming or empty)');

      header.addEventListener('click', () => {
        const prev = agentRunState.drafts.get(draft.taskId);
        if (!prev) return;
        prev.expanded = !prev.expanded;
        header.classList.toggle('expanded', prev.expanded);
        header.setAttribute('aria-expanded', String(prev.expanded));
        body.classList.toggle('expanded', prev.expanded);
      });

      item.appendChild(header);
      item.appendChild(summary);
      item.appendChild(body);
      agentDraftList.appendChild(item);
    }

    if (isResearchModeActive && agentRunState.interjections && agentRunState.interjections.length) {
      for (const inj of agentRunState.interjections) {
        const bubble = document.createElement('div');
        bubble.className = 'research-agent-bubble role-user research-interjection-bubble';
        const avatar = document.createElement('span');
        avatar.className = 'research-agent-avatar';
        avatar.textContent = isChineseLanguage(appState.language) ? '你' : 'U';
        const card = document.createElement('div');
        card.className = 'research-agent-card';
        const head = document.createElement('div');
        head.className = 'research-agent-head';
        const meta = document.createElement('div');
        meta.className = 'research-agent-meta';
        const name = document.createElement('div');
        name.className = 'research-agent-name';
        name.textContent = isChineseLanguage(appState.language) ? '你的插话' : 'Your interjection';
        const sub = document.createElement('div');
        sub.className = 'research-agent-round';
        sub.textContent = inj.createdAt ? new Date(inj.createdAt).toLocaleTimeString() : '';
        meta.appendChild(name);
        meta.appendChild(sub);
        head.appendChild(meta);
        const text = document.createElement('div');
        text.className = 'research-agent-text';
        text.textContent = String(inj.content || '');
        card.appendChild(head);
        card.appendChild(text);
        bubble.appendChild(avatar);
        bubble.appendChild(card);
        agentDraftList.appendChild(bubble);
      }
    }
  }

  function appendDraftDelta(parsed = {}) {
    const taskId = Number(parsed.taskId || 0);
    const keyTaskId = Number.isFinite(taskId) ? taskId : 0;
    const prev = agentRunState.drafts.get(keyTaskId) || {
      taskId: keyTaskId,
      role: parsed.role || 'custom',
      task: parsed.task || '',
      summary: '',
      content: '',
      usage: {},
      searchCount: 0,
      round: parsed.round || null,
      voteOk: null,
      statusLine: '',
      speech: parsed.speech === true,
      rawContent: '',
      reasoningContent: '',
      expanded: true
    };

    if (parsed.reset) {
      prev.content = '';
      prev.reasoningContent = '';
    }
    const delta = String(parsed.delta || '');
    if (delta) {
      prev.content = `${prev.content || ''}${delta}`;
      const compact = prev.content.replace(/\s+/g, ' ').trim();
      prev.summary = compact.length > 80 ? `${compact.slice(0, 80)}...` : compact;
    }
    const reasoningDelta = String(parsed.reasoningDelta || parsed.reasoning_delta || '');
    if (reasoningDelta) {
      prev.reasoningContent = `${prev.reasoningContent || ''}${reasoningDelta}`;
    }
    if (parsed.reasoningContent || parsed.reasoning_content) {
      prev.reasoningContent = parsed.reasoningContent || parsed.reasoning_content || prev.reasoningContent || '';
    }
    prev.role = parsed.role || prev.role;
    prev.task = parsed.task || prev.task;
    prev.round = parsed.round || prev.round || null;
    if (parsed.voteOk !== undefined) prev.voteOk = parsed.voteOk === true;
    prev.statusLine = parsed.statusLine || prev.statusLine || '';
    prev.speech = parsed.speech === true || prev.speech === true;
    prev.rawContent = parsed.rawContent || prev.rawContent || '';
    if (prev.expanded !== false) {
      prev.expanded = true;
    }
    agentRunState.drafts.set(keyTaskId, prev);
    ensureAgentPanelVisible();
    renderAgentDrafts();
  }

  function updateAgentMetrics(metricsPayload = {}) {
    if (!agentMetrics) return;
    const stageDurations = metricsPayload.stageDurations || {};
    const tokenUsageTotal = metricsPayload.tokenUsageTotal || {};
    const plannerMs = Number(stageDurations.planner || 0);
    const subMs = Number(stageDurations.sub_agents || 0);
    const synthMs = Number(stageDurations.synthesis || 0);
    const qualityMs = Number(stageDurations.quality || 0);
    const total = plannerMs + subMs + synthMs + qualityMs;

    const parts = [
      `planner ${formatDuration(plannerMs)}`,
      `parallel ${formatDuration(subMs)}`,
      `synthesis ${formatDuration(synthMs)}`,
      `quality ${formatDuration(qualityMs)}`,
      `total ${formatDuration(total)}`,
      `tokens ${Number(tokenUsageTotal.total_tokens || 0)}`
    ];
    agentMetrics.textContent = parts.join(' · ');
    agentMetrics.style.display = 'block';
    ensureAgentPanelVisible();
  }

  // 更新步骤状态的辅助函数
  function updateStepStatus(element, status, detail = '') {
    if (!element) return;
    const mappedStatus = status === 'active' ? 'running' : mapNodeStatus(status);
    element.setAttribute('data-status', mappedStatus);
    const detailEl = element.querySelector('.thinking-step-detail');
    if (detailEl && detail) {
      detailEl.textContent = detail;
    }
  }

  // 动态时间轴：搜索 / 生成步骤按 SSE 事件真实顺序追加，
  // 避免正文输出到一半时固定时间轴重新出现搜索步骤造成割裂。
  function appendTimelineStep({ kind, title, detail = '', status = 'pending' }) {
    if (!timelineDynamicSteps) return null;
    const el = document.createElement('div');
    el.className = 'thinking-step';
    el.dataset.kind = kind;
    el.dataset.status = status;
    el.innerHTML = '<div class="thinking-step-node"></div>'
      + '<div class="thinking-step-content">'
      + '<div class="thinking-step-title"></div>'
      + '<div class="thinking-step-detail"></div>'
      + '</div>';
    el.querySelector('.thinking-step-title').textContent = title;
    if (detail) el.querySelector('.thinking-step-detail').textContent = detail;
    timelineDynamicSteps.appendChild(el);
    timelineSequence.push({ kind, title, detail, status });
    return el;
  }

  function getGeneratingStep() {
    if (!generatingStepEl || ['done', 'failed'].includes(generatingStepEl.dataset.status)) {
      generatingStepEl = appendTimelineStep({
        kind: 'generating',
        title: isChineseLanguage(appState.language) ? '生成回答' : 'Generating Response',
        status: 'pending'
      });
    }
    return generatingStepEl;
  }

  function finalizeGeneratingStep() {
    // 新一轮搜索开始时，把当前生成阶段标记为已完成的一段输出；
    // 下一次正文到达会追加新的生成步骤，时间轴保持真实顺序。
    if (generatingStepEl && generatingStepEl.dataset.status !== 'done') {
      updateStepStatus(generatingStepEl, 'done', isChineseLanguage(appState.language)
        ? '已输出，继续检索'
        : 'Output sent, continuing search');
    }
    generatingStepEl = null;
  }

  function ensureSearchStep(query = '') {
    if (!timelineDynamicSteps) return null;
    const steps = timelineDynamicSteps.querySelectorAll('.thinking-step[data-kind="search"]');
    const last = steps.length > 0 ? steps[steps.length - 1] : null;
    if (last && (last.dataset.status === 'running' || last.dataset.status === 'pending')) {
      return last;
    }
    finalizeGeneratingStep();
    const el = appendTimelineStep({
      kind: 'search',
      title: isChineseLanguage(appState.language) ? '联网搜索' : 'Web search',
      detail: query ? `"${query}"` : '',
      status: 'running'
    });
    return el;
  }

  if (processTraceToggle && processTraceList) {
    processTraceToggle.addEventListener('click', function () {
      const expanded = processTraceList.classList.toggle('expanded');
      processTraceList.inert = !expanded;
      processTraceToggle.setAttribute('aria-expanded', String(expanded));
    });
  }

  if (agentExpandAllBtn) {
    agentExpandAllBtn.addEventListener('click', () => {
      for (const [taskId, draft] of agentRunState.drafts.entries()) {
        draft.expanded = true;
        agentRunState.drafts.set(taskId, draft);
      }
      renderAgentDrafts();
    });
  }

  if (agentCollapseAllBtn) {
    agentCollapseAllBtn.addEventListener('click', () => {
      for (const [taskId, draft] of agentRunState.drafts.entries()) {
        draft.expanded = false;
        agentRunState.drafts.set(taskId, draft);
      }
      renderAgentDrafts();
    });
  }

  let traceReasoningChars = 0;
  let traceItems = 0;
  const processTraceEvents = [];
  const timelineSequence = [];

  function recordTimelineStep(kind, title, detail = '', status = 'done') {
    const last = timelineSequence[timelineSequence.length - 1];
    if (last && last.kind === kind && last.title === title) {
      if (detail) {
        last.detail = status === 'done' && last.status === 'done'
          ? `${last.detail || ''}${detail}`
          : detail;
      }
      last.status = status === 'done' ? 'done' : status;
      return;
    }
    timelineSequence.push({ kind, title, detail, status });
  }

  function addProcessTraceItem(kind, text) {
    if (!enableProcessTrace) return;
    if (!processTraceList || !text) return;
    processTraceEvents.push({
      ts: Date.now(),
      kind,
      text: String(text)
    });
    if (processTraceEvents.length > 500) {
      processTraceEvents.splice(0, processTraceEvents.length - 500);
    }

    const item = document.createElement('div');
    item.className = `process-dot-item ${kind}`;

    const meta = document.createElement('span');
    meta.className = 'process-dot-meta';
    const labelMap = isChineseLanguage(appState.language)
      ? {
        framework: '框架',
        agent: 'Agent',
        search: '搜索',
        token: 'Token',
        reasoning: '推理',
        info: '信息'
      }
      : {
        framework: 'Framework',
        agent: 'Agent',
        search: 'Search',
        token: 'Token',
        reasoning: 'Reasoning',
        info: 'Info'
      };
    meta.textContent = `[${new Date().toLocaleTimeString()}] ${labelMap[kind] || 'Info'}`;

    const body = document.createElement('span');
    body.className = 'process-dot-text';
    body.textContent = text;

    item.appendChild(meta);
    item.appendChild(body);
    processTraceList.appendChild(item);
    traceItems += 1;
    processTraceList.scrollTop = processTraceList.scrollHeight;
  }

  let agentSelectedRoles = [];
  let agentRetryCount = 0;
  const formatAgentRole = (role) => {
    const roleMap = isChineseLanguage(appState.language)
      ? { master: '主控', judge: '主控质量复核', planner: '规划', researcher: '检索', synthesizer: '生成', verifier: '启发式质量复核', gemma: 'Gemma', qwen: 'Qwen 3.6', kimi: 'Kimi K2.6', gpt55: 'ChatGPT', chatgpt: 'ChatGPT', deepseek: 'DeepSeek Pro', deepseek_flash: 'DeepSeek V4.1 Flash', nemotron: 'Nemotron 3 Ultra' }
      : { master: 'Master', judge: 'Master Quality Review', planner: 'Planner', researcher: 'Researcher', synthesizer: 'Synthesizer', verifier: 'Heuristic Quality Review', gemma: 'Gemma', qwen: 'Qwen 3.6', kimi: 'Kimi K2.6', gpt55: 'ChatGPT', chatgpt: 'ChatGPT', deepseek: 'DeepSeek Pro', deepseek_flash: 'DeepSeek V4.1 Flash', nemotron: 'Nemotron 3 Ultra' };
    return roleMap[role] || role;
  };

  let fullContent = '';
  let reasoningContent = '';
  let thinkingSentences = [];
  let isThinkingPhase = false;
  let currentSources = [];  // 存储联网搜索来源
  let currentSearchQuery = '';  // 存储搜索词供时间轴显示和保存
  let toolMarkerCarry = '';
  let inToolCallSection = false;
  const TOOL_CALL_SECTION_START = '<|tool_calls_section_begin|>';
  const TOOL_CALL_SECTION_END = '<|tool_calls_section_end|>';

  function sanitizeToolCallArtifacts(chunk = '') {
    if (!chunk) return '';

    let text = toolMarkerCarry + chunk;
    toolMarkerCarry = '';
    let visible = '';

    while (text.length > 0) {
      if (inToolCallSection) {
        const endIdx = text.indexOf(TOOL_CALL_SECTION_END);
        if (endIdx === -1) {
          const carryLen = Math.min(text.length, TOOL_CALL_SECTION_END.length - 1);
          toolMarkerCarry = text.slice(-carryLen);
          return visible;
        }
        text = text.slice(endIdx + TOOL_CALL_SECTION_END.length);
        inToolCallSection = false;
        continue;
      }

      const startIdx = text.indexOf(TOOL_CALL_SECTION_START);
      if (startIdx === -1) {
        visible += text;
        text = '';
      } else {
        visible += text.slice(0, startIdx);
        text = text.slice(startIdx + TOOL_CALL_SECTION_START.length);
        inToolCallSection = true;
      }
    }

    const incompleteMarkerIdx = visible.lastIndexOf('<|');
    if (incompleteMarkerIdx !== -1 && visible.indexOf('|>', incompleteMarkerIdx) === -1) {
      toolMarkerCarry = visible.slice(incompleteMarkerIdx);
      visible = visible.slice(0, incompleteMarkerIdx);
    }

    visible = visible.replace(/<\|[^|]+\|>/g, '');
    visible = visible.replace(/functions\.web_search:\d+/g, '');

    if (/^\s*\{[\s\S]*"query"[\s\S]*\}\s*$/.test(visible)) {
      return '';
    }

    return visible;
  }

  try {
    await ensureCurrentSessionPromptIdentity();
    if (selectedSkillDraft && !window.RaiWebSkills.isSendContextCurrent(selectedSkillDraft)) {
      throw new Error(isChineseLanguage(appState.language) ? '对话已切换，本条消息未发送。' : 'The conversation changed. This message was not sent.');
    }
    const selectedDomainMode = options.preferenceSource ? null : appState.pendingDomainMode || null;
    if (!options.preferenceSource) appState.pendingDomainMode = null;
    if (!isActiveStreamSession()) throw new Error('Conversation changed');
    const chatRequestPayload = {
      interactiveVisuals: true,
      interactiveVisualSummary: await decisionWorkbenchController?.takeChoiceSummary() || '',
      interactiveVisualState: decisionWorkbenchController?.getMindMapState(),
      selected_skill_names: selectedSkillNames,
      sessionId: appState.currentSession?.id || null,
      flowId: canvasFlowId,
      messages,
      model: requestConfig.model,
      thinkingMode: requestConfig.thinkingMode,
      thinkingBudget: appState.thinkingBudget,
      reasoningProfile: requestConfig.reasoningProfile,
      internetMode: appState.internetMode,
      researchMode: currentResearchMode,
      researchAgentModels: requestConfig.researchAgentModels,
      researchMasterModel: requestConfig.researchMasterModel,
      researchMaxRounds: requestConfig.researchMaxRounds,
      agentMode: 'off',
      agentPolicy: appState.agentPolicy,
      qualityProfile: appState.qualityProfile,
      temperature: appState.temperature,
      top_p: appState.topP,
      max_tokens: appState.maxTokens,
      frequency_penalty: appState.frequencyPenalty,
      presence_penalty: appState.presencePenalty,
      domainMode: selectedDomainMode,
      uiLanguage: appState.language,
      promptTimeContext: getUserTimeContext(),
      memoryMode: shouldUseMemoryPrompt() ? 'normal' : 'off',
      canvasContext: chatFlowState.isOpen ? buildChatFlowCanvasContext() : null,
      canvasApplyMode: chatFlowState.isOpen ? chatFlowState.patchApplyMode : null,
      applyMode: chatFlowState.isOpen ? chatFlowState.patchApplyMode : null,
      uiSurface: chatFlowState.isOpen
        ? (isChatFlowMobileViewport() ? 'chatflow-mobile' : 'chatflow-desktop')
        : 'chat',
      spaceId: appState.currentSpaceId,
      useRag: appState.useRag,
      ragTopK: appState.ragTopK
    };
    const canvasBaseline = canvasFlowId && canvasGraphKey();
    // Let the local-agent bridge reject/resolve remote routing before we decide the
    // capability. This runs inside the existing try/catch, so a rejection (offline or
    // pending-authorization remote) surfaces through the normal chat error path instead
    // of silently falling back to a server-side file operation.
    await window.RaiLocalAgent?.prepareChat?.();
    if (!isActiveStreamSession()) throw new Error('Conversation changed');
    if (selectedSkillDraft && !window.RaiWebSkills.isSendContextCurrent(selectedSkillDraft)) {
      throw new Error(isChineseLanguage(appState.language) ? '对话已切换，本条消息未发送。' : 'The conversation changed. This message was not sent.');
    }
    const localAgentCapability = window.RaiLocalAgent?.getChatCapability?.();
    // Prompt identity and choice persistence can yield to new input or action controls.
    if (options.preferenceSource && (localAgentCapability || !chatRequestPayload.interactiveVisualSummary
        || !canContinuePreferences(options.preferenceSource, userMsg))) {
      aiMsgDiv.remove();
      const optimisticIndex = appState.messages.indexOf(userMsg);
      if (optimisticIndex >= 0 && !userMsg.id) appState.messages.splice(optimisticIndex, 1);
      renderMessages({ preserveScroll: true });
      return;
    }
    if (localAgentCapability) chatRequestPayload.local_agent = localAgentCapability;
    const response = await fetch(`${API_BASE}/chat/stream`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${appState.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(chatRequestPayload)
    });

    const modelUsed = response.headers.get('X-Model-Used');
    const routingReason = response.headers.get('X-Model-Reason');

    if (!response.ok) {
      throw new Error(await getApiErrorMessage(response, `HTTP ${response.status}`));
    }

    if (modelUsed && isActiveStreamSession()) {
      actualRequestModel = modelUsed;
      appState.lastModelUsed = modelUsed;
      appState.lastRoutingReason = routingReason || '';
      console.log(` 实际使用模型: ${modelUsed}`);
      console.log(`   选择原因: ${appState.lastRoutingReason}`);

      if (appState.selectedModel === 'auto') {
        showModelRoutingInfo(modelUsed, appState.lastRoutingReason);
      }
    }

    streamRequestId = String(response.headers.get('X-Request-ID') || '').trim();
    bindForegroundRequest(stream, streamRequestId);
    if (streamRequestId) {
      aiMsgDiv.dataset.raiMessageKey = `request:${streamRequestId}:assistant`;
    }

    if (!response.ok) {
      let errorMessage = `HTTP ${response.status}`;
      try {
        const errorText = await response.text();
        if (errorText) {
          try {
            const parsedError = JSON.parse(errorText);
            errorMessage = parsedError.error || parsedError.message || errorMessage;
          } catch (parseError) {
            errorMessage = errorText;
          }
        }
      } catch (readError) {
        console.warn('Failed to read stream error body:', readError);
      }
      throw new Error(errorMessage);
    }

    if (!response.body) {
      throw new Error('响应体为空');
    }

    const reader = window.RaiDiagnostics ? window.RaiDiagnostics.reader(response) : response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    // 显示时间轴并初始化状态
    if (thinkingTimeline) {
      thinkingTimeline.style.display = 'block';
      updateStepStatus(stepToolDecision, 'active', isResearchModeActive
        ? (isChineseLanguage(appState.language) ? '等待多模型编排...' : 'Waiting for model plan...')
        : (isChineseLanguage(appState.language) ? '正在判断...' : 'Deciding...'));
      if (enableProcessTrace) {
        updateStepStatus(stepProcessTrace, 'pending', isChineseLanguage(appState.language) ? '等待模型输出...' : 'Waiting for model output...');
      }
    }

    if (enableProcessTrace) {
      addProcessTraceItem('info', isChineseLanguage(appState.language) ? '开始流式请求' : 'Streaming request started');
      addProcessTraceItem('info', isChineseLanguage(appState.language)
        ? `模型: ${modelUsed || requestConfig.model}`
        : `Model: ${modelUsed || requestConfig.model}`);
    }

    // 隐藏加载状态
    aiMsgDiv.querySelector('.loading-status')?.remove();

    const streamingEl = document.getElementById('streamingContent');
    const aiAvatar = aiMsgDiv.querySelector('.ai-avatar');
    if (thinkingTimeline) thinkingTimeline.style.display = 'none';

    //  多图防抖动缓存（状态外置 + 缓存注入）
    const lastValidMermaids = {}; // 格式: { "0": "code...", "1": "code..." }
    const renderedSvgs = {};      // 格式: { "0": "<svg>...</svg>", "1": "<svg>...</svg>" }
    const renderingMermaids = new Set();
    const streamFlowSegments = [];
    let finalAnswerOffset = -1;
    let streamComplete = false;

    let pendingFlow = 0;
    let pendingReasoning = false;
    function flushReasoning() {
      if (!pendingReasoning) return;
      pendingReasoning = false;
      // 实时更新思考内容（正文位置）
      if (raiReasoningContent) {
        let currentTyping = raiReasoningContent.querySelector('.thinking-current-typing');
        if (!currentTyping) {
          currentTyping = document.createElement('span');
          currentTyping.className = 'thinking-sentence thinking-current-typing';
          raiReasoningContent.appendChild(currentTyping);
        }
        const formattedText = sanitizeReasoningText(reasoningContent);
        currentTyping.innerHTML = formattedText;

        if (raiReasoningBlock && raiReasoningBlock.classList.contains('expanded')) {
          raiReasoningContent.scrollTop = raiReasoningContent.scrollHeight;
        }
      }
    }
    function scheduleFlowRender() {
      if (pendingFlow) return;
      const interval = document.hidden ? 800 : fullContent.length > 6000 ? 96 : 40;
      pendingFlow = setTimeout(() => {
        pendingFlow = 0;
        if (isActiveStreamSession() && streamingEl?.isConnected) renderInterleavedFlow();
      }, interval);
    }

    function appendInterleavedContent(text) {
      const chunk = String(text || '');
      if (!chunk) return;
      appendExecutionContent(streamFlowSegments, chunk, fullContent.length - chunk.length);
      scheduleFlowRender();
    }

    function appendInterleavedEvent(kind, title, detail = '', status = 'done', trace = null) {
      appendExecutionEvent(streamFlowSegments, { kind, title, detail, status, trace, toolCallId: trace?.tool_call_id || trace?.call_id });
      scheduleFlowRender();
    }

    function appendInterleavedReasoning(detail = '') {
      const last = streamFlowSegments[streamFlowSegments.length - 1];
      if (last && last.kind === 'reasoning') {
        last.detail = `${last.detail || ''}${detail}`;
        scheduleFlowRender();
        return;
      }
      appendInterleavedEvent('reasoning', isChineseLanguage(appState.language) ? '思考过程' : 'Thinking', detail, 'done');
    }

    function renderInterleavedFlow(live = true, failure = '') {
      clearTimeout(pendingFlow);
      pendingFlow = 0;
      flushReasoning();
      if (!streamingEl) return;
      if (timelineDynamicSteps) timelineDynamicSteps.hidden = true;
      if (!isResearchModeActive && stepToolDecision && streamFlowSegments.some(isExecutionTool)) {
        stepToolDecision.hidden = true;
      }
      renderAssistantExecutionFlow(streamingEl, streamFlowSegments, {
        finalOffset: finalAnswerOffset, complete: streamComplete, live, failure,
        hideReasoning: !!document.getElementById('raiReasoningBlock'), sources: currentSources
      });
      scrollToBottom();
    }

    // ==================== AI Smooth Fusion 渲染队列 ====================
    let charRenderQueue = [];  // 字符渲染队列
    let charRenderTimer = null;  // 渲染定时器
    let isCharRendering = false;  // 渲染状态
    let displayedContent = '';  // 已显示的内容
    let lastStreamingRenderSignature = '';
    let lastMarkdownRender = 0;  // 上次 Markdown 渲染时间
    let lastMermaidRender = 0;  // 上次 Mermaid 渲染时间
    const CHAR_RENDER_INTERVAL = 16;  // 每帧批量排空，避免完成时积压大量字符
    const MARKDOWN_RENDER_INTERVAL = 80;  // 让最后一帧在完成事件前稳定为最终 Markdown
    const MERMAID_RENDER_INTERVAL = 500;  //  Mermaid 渲染间隔 (ms) - 更快以实现实时效果
    const MAX_ANIMATED_CHARS = 5;  // 最多同时动画的字符数

    // 对最后 N 个字符添加动画效果
    function applyCharAnimations(container) {
      return;
    }

    // 执行 Markdown 渲染 + 动画 + Citations +  内联 Mermaid 替换
    function renderStreamingContent() {
      if (!streamingEl || !displayedContent) return;

      const streamingAskUserResult = extractAskUserBlocks(sanitizeAssistantDisplayText(stripTrailingTitleMarker(displayedContent)));
      const visualText = window.RAIInteractiveVisuals?.stripBlocks(streamingAskUserResult.text, true) ?? streamingAskUserResult.text;
      const contentToDisplay = stripIncompleteAskUserFence(visualText).trim();
      let html = renderMarkdownWithMath(contentToDisplay, true);

      // 处理 citations（如果有 sources）
      if (currentSources && currentSources.length > 0) {
        html = renderCitations(html, currentSources);
      }

      //  核心逻辑：将 Mermaid 代码块就地替换为图表容器（缓存注入）
      let diagramCount = 0;
      html = html.replace(
        /<pre><code class="language-mermaid">([\s\S]*?)<\/code><\/pre>/gi,
        (match, codeContent) => {
          if (!MERMAID_RENDERING_ENABLED) return match;
          const currentId = diagramCount++;

          // 解码 HTML 实体
          const decodedCode = codeContent
            .replace(/&(?:lt|gt|amp|quot|#39);/g, entity => ({
              '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&#39;': "'"
            })[entity])
            .trim();
          const sanitizedCode = sanitizeMermaidCode(decodedCode);

          // 从缓存获取 SVG（如果没有，显示加载动画）
          const cachedSVG = lastValidMermaids[currentId] === sanitizedCode && renderedSvgs[currentId]
            ? renderedSvgs[currentId]
            : `
                <div class="mermaid-loading"><span>图表 ${currentId + 1} 渲染中...</span></div>
              `;

          // 返回内联图表容器（隐藏代码，只显示图表）
          return `
                <div class="mermaid-inline-wrapper" data-mermaid-index="${currentId}" data-mermaid-code="${encodeURIComponent(sanitizedCode)}">
                  <div class="mermaid-preview-container">
                    ${cachedSVG}
                  </div>
                </div>
              `;
        }
      );

      html = sanitizeRenderedHtml(html);
      const renderSignature = `${html}\u0000${JSON.stringify(streamingAskUserResult.prompts)}`;
      const contentChanged = renderSignature !== lastStreamingRenderSignature;
      if (contentChanged) {
        streamingEl.innerHTML = html;
        hydrateRenderedImages(streamingEl);
        if (streamingAskUserResult.prompts.length > 0) {
          streamingAskUserResult.prompts.forEach((prompt) => {
            streamingEl.appendChild(createAskUserCard(prompt));
          });
        }
        lastStreamingRenderSignature = renderSignature;
      }
      hydrateStreamingMermaidCache();
      applyCharAnimations(streamingEl);

      //  异步渲染所有图表
      const now = Date.now();
      if (now - lastMermaidRender >= MERMAID_RENDER_INTERVAL) {
        tryRenderMermaidLive();
        lastMermaidRender = now;
      }

      //  实时处理代码块：添加语言标签、复制按钮、语法高亮
      processCodeBlocksStreaming(streamingEl);

      scrollToBottom();
      return contentChanged;
    }

    function hydrateStreamingMermaidCache() {
      if (!streamingEl) return;
      streamingEl.querySelectorAll('.mermaid-inline-wrapper').forEach((wrapper) => {
        const index = parseInt(wrapper.getAttribute('data-mermaid-index'), 10);
        const code = sanitizeMermaidCode(decodeURIComponent(wrapper.getAttribute('data-mermaid-code') || ''));
        if (!code || isNaN(index)) return;

        wrapper.setAttribute('data-mermaid-code', encodeURIComponent(code));
        if (lastValidMermaids[index] !== code || !renderedSvgs[index]) return;

        const previewContainer = wrapper.querySelector('.mermaid-preview-container');
        if (previewContainer) {
          previewContainer.innerHTML = DOMPurify.sanitize(renderedSvgs[index]);
          wrapper.classList.add('rendered');
        }
      });
    }

    //  多图防抖动：查找内联 Mermaid 容器并异步渲染
    async function tryRenderMermaidLive() {
      if (!MERMAID_RENDERING_ENABLED || typeof mermaid === 'undefined' || !streamingEl) return;

      // 查找所有内联的 Mermaid 包装容器
      const wrappers = streamingEl.querySelectorAll('.mermaid-inline-wrapper');
      if (wrappers.length === 0) return;

      // 遍历每个内联容器
      wrappers.forEach((wrapper) => {
        const index = parseInt(wrapper.getAttribute('data-mermaid-index'), 10);
        const code = sanitizeMermaidCode(decodeURIComponent(wrapper.getAttribute('data-mermaid-code') || ''));

        if (!code || isNaN(index)) return;

        if (code === lastValidMermaids[index] && renderedSvgs[index]) {
          const previewContainer = wrapper.querySelector('.mermaid-preview-container');
          if (previewContainer && !wrapper.classList.contains('rendered')) {
            previewContainer.innerHTML = DOMPurify.sanitize(renderedSvgs[index]);
            wrapper.classList.add('rendered');
          }
          return;
        }

        const renderKey = `${index}:${code}`;
        if (renderingMermaids.has(renderKey)) return;
        renderingMermaids.add(renderKey);

        // 异步渲染（不阻塞主流程）
        (async () => {
          try {
            const svgId = `mermaid-inline-svg-${index}-${Date.now()}`;
            const { svg, code: renderedCode } = await renderMermaidSvg(code, svgId);

            // 3. 缓存结果
            renderedSvgs[index] = DOMPurify.sanitize(svg);
            lastValidMermaids[index] = renderedCode;

            // 4. 直接更新内联容器的 DOM（如果它还存在）
            const currentWrapper = streamingEl.querySelector(`.mermaid-inline-wrapper[data-mermaid-index="${index}"]`);
            const currentCode = currentWrapper
              ? sanitizeMermaidCode(decodeURIComponent(currentWrapper.getAttribute('data-mermaid-code') || ''))
              : '';
            if (currentWrapper && currentCode === renderedCode) {
              const previewContainer = currentWrapper.querySelector('.mermaid-preview-container');
              if (previewContainer) {
                previewContainer.innerHTML = DOMPurify.sanitize(svg);
                currentWrapper.classList.add('rendered');
              }
            }
            // console.log(` Mermaid 图表 #${index + 1} 实时渲染成功`);
          } catch (err) {
            // 渲染失败：保持上一帧（缓存中的 SVG 会在下次 renderStreamingContent 时自动注入）
            // console.debug(` Mermaid 图表 #${index + 1} 语法不完整，保持上一帧`);
          } finally {
            renderingMermaids.delete(renderKey);
          }
        })();
      });
    }

    // 字符级渲染消费者
    function processCharQueue() {
      if (!isActiveStreamSession()) return;
      if (charRenderQueue.length > 0) {
        // 每帧至少排空一半积压，网络流结束时不会突然补齐大段正文。
        const batchSize = Math.max(1, Math.ceil(charRenderQueue.length / 2));
        displayedContent += charRenderQueue.splice(0, batchSize).join('');

        // 节流 Markdown 渲染：每 100ms 渲染一次
        const now = Date.now();
        if (now - lastMarkdownRender >= MARKDOWN_RENDER_INTERVAL) {
          renderStreamingContent();
          lastMarkdownRender = now;
        }

        charRenderTimer = setTimeout(processCharQueue, CHAR_RENDER_INTERVAL);
      } else {
        // 队列空，执行最终渲染确保内容完整
        if (displayedContent) {
          renderStreamingContent();
        }
        charRenderTimer = setTimeout(processCharQueue, 20);
      }
    }

    // 停止字符渲染
    function stopCharRender() {
      clearTimeout(pendingFlow);
      pendingFlow = 0;
      flushReasoning();
      if (charRenderTimer) {
        clearTimeout(charRenderTimer);
        charRenderTimer = null;
      }
      isCharRendering = false;
      if (charRenderQueue.length > 0) {
        displayedContent += charRenderQueue.join('');
        charRenderQueue = [];
      }
      // 最终渲染确保 Markdown 完整（包含 citations 和 Mermaid）
      if (displayedContent && streamingEl) {
        //  修复：使用 renderStreamingContent 保持 Mermaid 内联渲染逻辑一致
        renderStreamingContent();

        // 移除所有动画类（流结束）
        streamingEl.querySelectorAll('.streaming-char').forEach(el => {
          el.classList.remove('streaming-char');
        });

        //  修复：最终 Mermaid 渲染（同时支持两种容器格式）
        setTimeout(() => {
          tryRenderMermaidLive();  // 处理 .mermaid-inline-wrapper
          renderMermaidCharts();   // 处理 .mermaid-container (兼容历史消息)
        }, 100);

        //  处理代码块：添加语言标签、复制按钮、语法高亮
        setTimeout(() => processCodeBlocks(streamingEl?.closest('.message')), 50);
      }
    }
    // ==================== 渲染队列结束 ====================

    function appendThinkingSentence(sentence) {
      if (!thinkingEl || !sentence.trim()) return;

      const sentenceSpan = document.createElement('span');
      sentenceSpan.className = 'thinking-sentence';
      // 识别**文本**格式并转换为<strong>标签
      const formattedText = sanitizeReasoningText(sentence);
      sentenceSpan.innerHTML = formattedText;
      thinkingEl.appendChild(sentenceSpan);
      scrollToBottom();
    }

    let receivedDoneEvent = false;
    let receivedCancelled = false;
    let receivedExplicitError = false;
    let receivedStreamWarning = false;
    let streamFailureMessage = '';
    let streamReadError = null;

    try {
      while (true) {
      const { done, value } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: !done });
      if (done) buffer += decoder.decode();
      const lines = buffer.split('\n');
      buffer = done ? '' : (lines.pop() || '');

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data: ')) continue;

        const data = trimmed.slice(6);
        if (data === '[DONE]') continue;

        try {
          const parsed = JSON.parse(data);

          // Keep the existing authorized tool bridge alive when the user switches chats.
          if (parsed.type === 'local_agent_tool_call') {
            if (streamOwner !== appState.user?.id) continue;
            if (isActiveStreamSession()) {
              appendExecutionEvent(streamFlowSegments, executionToolSegment(parsed));
              renderInterleavedFlow();
            }
            if (!window.RaiLocalAgent?.handleToolCall) {
              throw new Error(isChineseLanguage(appState.language)
                ? 'RAI Connect 未加载，无法执行本地操作'
                : 'RAI Connect is unavailable for this local action');
            }
            await window.RaiLocalAgent.handleToolCall(parsed.envelope);
            if (!isActiveStreamSession()) continue;
            addProcessTraceItem('info', isChineseLanguage(appState.language)
              ? `本地操作完成: ${parsed.envelope?.tool || ''}`
              : `Local action completed: ${parsed.envelope?.tool || ''}`);
          }
          else if (!isActiveStreamSession()) continue;
          else if (parsed.type === 'tool_pending_client') {
            appendExecutionEvent(streamFlowSegments, executionToolSegment(parsed));
            renderInterleavedFlow();
          }
          else if (parsed.type === 'reasoning') {
            // 进入深度思考阶段
            if (!isThinkingPhase) {
              isThinkingPhase = true;

              // 显示时间轴（搜索 / Agent 进度）
              if (thinkingTimeline) thinkingTimeline.style.display = 'block';

              // 更新步骤状态：工具决策完成
              updateStepStatus(stepToolDecision, 'done', isChineseLanguage(appState.language) ? '已完成判断' : 'Completed');

              // 显示并展开思考内容块（正文位置，比正文浅、字号小）
              if (raiReasoningBlock) {
                raiReasoningBlock.style.display = '';
                setReasoningDisplayMode('live');
              }

              // 添加AI头像闪烁效果
              if (aiAvatar) {
                aiAvatar.classList.add('thinking');
                aiAvatar.classList.remove('processing');
              }
            }

            reasoningContent += parsed.content;
            appendInterleavedReasoning(parsed.content || '');
            recordTimelineStep('reasoning', isChineseLanguage(appState.language) ? '思考' : 'Thinking', parsed.content || '', 'done');
            traceReasoningChars += (parsed.content || '').length;
            addProcessTraceItem('reasoning', parsed.content || '');
            if (processTraceDetail) {
              processTraceDetail.textContent = isChineseLanguage(appState.language)
                ? `已记录 ${traceItems} 条 · 推理 ${traceReasoningChars} 字符`
                : `${traceItems} trace items · reasoning ${traceReasoningChars} chars`;
            }

            pendingReasoning = true;
            scheduleFlowRender();
          }
          else if (parsed.type === 'answer_start') {
            if (finalAnswerOffset < 0 && Number.isInteger(parsed.content_offset) && parsed.content_offset >= 0) {
              finalAnswerOffset = parsed.content_offset;
            }
          }
          else if (parsed.type === 'content') {
            // 首次收到正文时停止等待动画。
            if (!isThinkingPhase) {
              if (aiAvatar) aiAvatar.classList.remove('processing');

              // 非思考模式：直接更新步骤状态
              if (stepToolDecision.getAttribute('data-status') !== 'done') {
                updateStepStatus(stepToolDecision, 'done', isChineseLanguage(appState.language) ? '已完成判断' : 'Completed');
                // 隐藏深度思考步骤（非思考模式）
                if (stepDeepThinking && !appState.thinkingMode) {
                  stepDeepThinking.style.display = 'none';
                }
                updateStepStatus(getGeneratingStep(), 'active', isChineseLanguage(appState.language) ? '正在生成...' : 'Generating...');
              }
            }

            // 思考阶段结束，开始生成正文：自动折叠思考内容为圆角矩形按钮
            if (isThinkingPhase) {
              isThinkingPhase = false;

              flushReasoning();
              // 将临时输入内容转为正式内容，并自动折叠
              if (raiReasoningContent) {
                const currentTyping = raiReasoningContent.querySelector('.thinking-current-typing');
                if (currentTyping) {
                  currentTyping.classList.remove('thinking-current-typing');
                }
              }
              if (raiReasoningBlock) {
                setReasoningDisplayMode('collapsed');
              }

              // 更新步骤状态：生成回答进行中
              updateStepStatus(getGeneratingStep(), 'active', isChineseLanguage(appState.language) ? '正在组织语言...' : 'Organizing response...');

              // 停止AI头像闪烁
              if (aiAvatar) aiAvatar.classList.remove('thinking');
            }

            // 正文按到达顺序写入交错流，工具/搜索事件会插入其后。
            const rawChunk = parsed.content || '';
            const cleanChunk = rawChunk; // The server filters the cumulative buffer; delta whitespace is significant.
            if (!cleanChunk) {
              continue;
            }
            fullContent += cleanChunk;
            appendInterleavedContent(cleanChunk);
            if (!timelineSequence.some((row) => row.kind === 'generating' && row.status === 'running')) {
              recordTimelineStep('generating', isChineseLanguage(appState.language) ? '生成回答' : 'Generating Response', '', 'running');
            }
          }
          else if (parsed.type === 'title') {
            // 处理标题更新
            if (parsed.title && isActiveStreamSession()) {
              appState.currentSession.title = parsed.title;
              console.log(` 会话标题已更新: length=${String(parsed.title || '').length}`);
              // 立即更新侧边栏（不等待服务器往返）
              updateSessionInList(streamSessionId, { title: parsed.title });
              updateChatFlowHeaderMeta();

              // 新增：如果处于 ChatFlow iframe 模式，同步标题给父窗口
              if (isChatFlowIframeMode) {
                console.log(` 同步标题给 ChatFlow: length=${String(parsed.title || '').length}`);
                window.parent.postMessage({
                  action: 'update-flow-title',
                  title: parsed.title
                }, getChatFlowParentTargetOrigin());
              }
            }
          }
          else if (parsed.type === 'canvas_patch') {
            if (chatFlowState.isOpen && isActiveStreamSession()) {
              if (canvasFlowId && chatFlowState.currentFlowId === canvasFlowId) canvasPatch = { parsed, canvasBaseline };
            }
          }
          // 新增：处理模型信息（显示实际使用的模型）
          else if (parsed.type === 'model_info') {
            actualRequestModel = parsed.actualModel || parsed.model || actualRequestModel;
            appState.lastModelUsed = actualRequestModel;
            appState.lastRoutingReason = parsed.reason || '';
            console.log(` 实际使用模型: ${parsed.model} (${parsed.actualModel})`);
            console.log(`   路由原因: ${parsed.reason || '用户选择'}`);
            addProcessTraceItem('info', isChineseLanguage(appState.language)
              ? `模型路由: ${parsed.model} (${parsed.actualModel})`
              : `Model route: ${parsed.model} (${parsed.actualModel})`);

            // 如果模型与用户选择的不同，显示通知
            if (parsed.model !== appState.selectedModel && appState.selectedModel !== 'auto') {
              showModelRoutingInfo(parsed.model, parsed.reason);
            }
          }
	          else if (parsed.type === 'points_info') {
	            handlePointsInfoEvent(parsed, { requestId: streamRequestId });
	          }
              else if (parsed.type === 'routing_notice') {
                handleRoutingNoticeEvent(parsed, { requestId: streamRequestId });
              }
          // 新增：处理搜索来源
          else if (parsed.type === 'sources') {
            if (parsed.sources && Array.isArray(parsed.sources)) {
              currentSources = mergeAndReindexSources(currentSources, parsed.sources);
              aiMsg.sources = currentSources;
              console.log(` 收到 ${currentSources.length} 个搜索来源`);
              addProcessTraceItem('search', isChineseLanguage(appState.language)
                ? `来源更新: ${currentSources.length} 条`
                : `Sources updated: ${currentSources.length}`);
            }
          }
          else if (parsed.type === 'agent_plan') {
            agentSelectedRoles = Array.isArray(parsed.selectedAgents) ? parsed.selectedAgents : [];
            if (thinkingTimeline) thinkingTimeline.style.display = 'block';
            ensureAgentPanelVisible();
            const rolesText = agentSelectedRoles.map(formatAgentRole).join('、');
            updateStepStatus(stepToolDecision, 'running', isChineseLanguage(appState.language)
              ? `研究编排: ${rolesText || '已启用'}`
              : `Research plan: ${rolesText || 'enabled'}`);
            addProcessTraceItem('agent', isChineseLanguage(appState.language)
              ? `编排完成: ${rolesText || '已启用'}`
              : `Plan ready: ${rolesText || 'enabled'}`);

            if (Array.isArray(parsed.tasks)) {
              parsed.tasks.forEach((task, idx) => {
                const taskId = Number(task.agent_id || idx + 1);
                const stepId = task.stepId || `task-${taskId}`;
                setTaskState({
                  taskId,
                  stepId,
                  role: task.role || 'custom',
                  status: 'pending',
                  detail: task.task || ''
                });
              });
            }
          }
          else if (parsed.type === 'agent_status') {
            if (thinkingTimeline) thinkingTimeline.style.display = 'block';
            const roleName = formatAgentRole(parsed.role);
            const detail = parsed.detail || '';
            addProcessTraceItem('agent', `${roleName} -> ${parsed.status}${detail ? ` (${detail})` : ''}`);

            const mappedStatus = mapNodeStatus(parsed.status);
            const isMasterStage = parsed.role === 'master'
              || String(parsed.stepId || '').includes('master')
              || Number(parsed.taskId || 0) === 999;
            const isTaskScope = !isMasterStage
              && (parsed.scope === 'task' || parsed.taskId != null || String(parsed.stepId || '').startsWith('task-') || String(parsed.stepId || '').startsWith('research-'));

            if (isMasterStage) {
              ensureAgentPanelVisible();
              setTaskState({
                taskId: parsed.taskId,
                stepId: parsed.stepId || 'research-master',
                role: parsed.role || 'master',
                status: mappedStatus,
                detail,
                durationMs: parsed.durationMs
              });
              updateStepStatus(stepToolDecision, 'done', isChineseLanguage(appState.language) ? '讨论完成' : 'Discussion completed');
              updateStepStatus(stepProcessTrace, 'done', isChineseLanguage(appState.language)
                ? `讨论记录完成 · ${traceItems}条`
                : `Discussion logged · ${traceItems} items`);
              updateStepStatus(getGeneratingStep(), mappedStatus, detail || (mappedStatus === 'done'
                ? (isChineseLanguage(appState.language) ? '生成完成' : 'Completed')
                : (isChineseLanguage(appState.language) ? '最终回答生成中...' : 'Final answer streaming...')));
            } else if (isTaskScope) {
              ensureAgentPanelVisible();
              setTaskState({
                taskId: parsed.taskId,
                stepId: parsed.stepId || `task-${parsed.taskId || 0}`,
                role: parsed.role || 'custom',
                status: mappedStatus,
                detail,
                durationMs: parsed.durationMs
              });
              if (mappedStatus === 'running') {
                updateStepStatus(stepToolDecision, 'running', isChineseLanguage(appState.language) ? '子AI正在讨论...' : 'Models are discussing...');
                updateStepStatus(stepProcessTrace, 'running', isChineseLanguage(appState.language) ? '实时展示模型输出...' : 'Showing model output live...');
              }
            } else {
              const stageStepId = String(parsed.stepId || '');
              const targetStep = (stageStepId === 'synthesis' || stageStepId === 'quality')
                ? getGeneratingStep()
                : (stageStepId === 'master' ? stepProcessTrace : stepToolDecision);
              const fallbackText = detail || (isChineseLanguage(appState.language) ? `${roleName}处理中` : `${roleName} running`);
              updateStepStatus(targetStep, mappedStatus, fallbackText);
            }
          }
          else if (parsed.type === 'agent_draft') {
            const parsedTaskId = Number(parsed.taskId);
            const taskId = Number.isFinite(parsedTaskId)
              ? parsedTaskId
              : (agentRunState.drafts.size + 1);
            const prevDraft = agentRunState.drafts.get(taskId) || null;
            const draft = {
              taskId,
              role: parsed.role || prevDraft?.role || 'custom',
              task: parsed.task || prevDraft?.task || '',
              summary: parsed.summary || prevDraft?.summary || '',
              content: parsed.content || prevDraft?.content || '',
              usage: parsed.usage || prevDraft?.usage || {},
              searchCount: Number(parsed.searchCount || prevDraft?.searchCount || 0),
              round: parsed.round || parsed.debateRound || prevDraft?.round || null,
              voteOk: parsed.voteOk !== undefined ? parsed.voteOk === true : (prevDraft?.voteOk ?? null),
              statusLine: parsed.statusLine || prevDraft?.statusLine || '',
              speech: parsed.speech === true || prevDraft?.speech === true,
              rawContent: parsed.rawContent || prevDraft?.rawContent || '',
              reasoningContent: parsed.reasoningContent || parsed.reasoning_content || prevDraft?.reasoningContent || prevDraft?.reasoning_content || '',
              expanded: prevDraft?.expanded ?? true
            };
            agentRunState.drafts.set(taskId, draft);
            ensureAgentPanelVisible();
            renderAgentDrafts();
            setTaskState({
              taskId,
              stepId: parsed.stepId || `task-${taskId}`,
              role: draft.role,
              status: 'done',
              detail: draft.summary || draft.task
            });
            addProcessTraceItem('agent', isChineseLanguage(appState.language)
              ? `收到草稿 task-${taskId} (${formatAgentRole(draft.role)})`
              : `Draft received task-${taskId} (${formatAgentRole(draft.role)})`);
          }
          else if (parsed.type === 'agent_draft_delta') {
            appendDraftDelta(parsed);
            if (parsed.taskId != null) {
              const taskId = Number(parsed.taskId || 0);
              const isMasterDelta = parsed.role === 'master'
                || String(parsed.stepId || '').includes('master')
                || taskId === 999;
              setTaskState({
                taskId,
                stepId: parsed.stepId || `task-${taskId}`,
                role: parsed.role || 'custom',
                status: 'running',
                detail: parsed.task || (isChineseLanguage(appState.language) ? '草稿实时生成中...' : 'Draft streaming...')
              });
              if (isMasterDelta) {
                updateStepStatus(stepToolDecision, 'done', isChineseLanguage(appState.language) ? '讨论完成' : 'Discussion completed');
                updateStepStatus(stepProcessTrace, 'done', isChineseLanguage(appState.language)
                  ? `讨论记录完成 · ${traceItems}条`
                  : `Discussion logged · ${traceItems} items`);
                updateStepStatus(getGeneratingStep(), 'running', isChineseLanguage(appState.language) ? '最终回答实时生成中...' : 'Final answer streaming...');
              } else {
                updateStepStatus(stepToolDecision, 'running', isChineseLanguage(appState.language) ? '子AI正在讨论...' : 'Models are discussing...');
                updateStepStatus(stepProcessTrace, 'running', isChineseLanguage(appState.language) ? '实时展示模型输出...' : 'Showing model output live...');
              }
            }
          }
          else if (parsed.type === 'user_interjection') {
            appendVisibleInterjection({ content: parsed.content, createdAt: parsed.createdAt });
            addProcessTraceItem('agent', isChineseLanguage(appState.language) ? '你的新消息已交给模型继续处理' : 'Your new message was passed to the model');
          }
          else if (parsed.type === 'agent_interjection') {
            addProcessTraceItem('agent', parsed.detail || (isChineseLanguage(appState.language) ? '用户插话已进入讨论上下文' : 'User message added to discussion context'));
            if (stepProcessTrace) {
              updateStepStatus(stepProcessTrace, 'running', isChineseLanguage(appState.language)
                ? '用户新消息已给下一个模型'
                : 'User message will be seen by the next model');
            }
          }
          else if (parsed.type === 'agent_metrics') {
            agentRunState.metrics = parsed;
            updateAgentMetrics(parsed);
            addProcessTraceItem('agent', isChineseLanguage(appState.language)
              ? `阶段耗时已汇总，tokens=${Number(parsed?.tokenUsageTotal?.total_tokens || 0)}`
              : `Metrics ready, tokens=${Number(parsed?.tokenUsageTotal?.total_tokens || 0)}`);
          }
          else if (parsed.type === 'agent_quality') {
            const coverage = parsed.metrics?.claimCoverage ?? '-';
            const contradictions = parsed.metrics?.contradictionCount ?? '-';
            const stopRule = parsed.metrics?.stopRule || '';
            if (stopRule === 'master_decides') {
              const consensusDecision = parsed.detail || (isChineseLanguage(appState.language)
                ? (parsed.pass ? '主控判断无需继续讨论' : '主控判断继续讨论')
                : (parsed.pass ? 'Master decided to answer' : 'Master requested another round'));
              const consensusBoundary = isChineseLanguage(appState.language)
                ? '（模型共识复核，不构成独立事实验证）'
                : ' (model consensus review, not independent fact verification)';
              updateStepStatus(stepToolDecision, parsed.pass ? 'done' : 'running', `${consensusDecision}${consensusBoundary}`);
              updateStepStatus(stepProcessTrace, parsed.pass ? 'done' : 'running', isChineseLanguage(appState.language)
                ? `已完成 ${coverage} 个模型发言`
                : `${coverage} model turns completed`);
              addProcessTraceItem('agent', `${consensusDecision}${consensusBoundary}`);
              continue;
            }
            updateStepStatus(stepToolDecision, parsed.pass ? 'done' : 'running', isChineseLanguage(appState.language)
              ? (parsed.pass ? '启发式质量复核通过（不代表事实已被独立证实）' : '启发式复核要求继续讨论')
              : (parsed.pass ? 'Heuristic quality review passed (not independent fact verification)' : 'Heuristic review requested more discussion'));
            updateStepStatus(stepProcessTrace, parsed.pass ? 'done' : 'running', isChineseLanguage(appState.language)
              ? `覆盖 ${coverage}，冲突 ${contradictions}`
              : `Coverage ${coverage}, contradictions ${contradictions}`);
            addProcessTraceItem('agent', isChineseLanguage(appState.language)
              ? `启发式质量复核: ${parsed.pass ? '通过' : '待改进'} (coverage=${coverage}, contradictions=${contradictions})`
              : `Heuristic quality review: ${parsed.pass ? 'pass' : 'pending'} (coverage=${coverage}, contradictions=${contradictions})`);
          }
          else if (parsed.type === 'agent_retry') {
            agentRetryCount = parsed.round || (agentRetryCount + 1);
            updateStepStatus(getGeneratingStep(), 'running', isChineseLanguage(appState.language)
              ? `返工第${agentRetryCount}轮: ${parsed.reason || '继续优化'}`
              : `Retry #${agentRetryCount}: ${parsed.reason || 'refining'}`);
            addProcessTraceItem('agent', isChineseLanguage(appState.language)
              ? `返工#${agentRetryCount}: ${parsed.reason || '继续优化'}`
              : `Retry #${agentRetryCount}: ${parsed.reason || 'refining'}`);
          }
          else if (parsed.type === 'tool_status') {
            if (parsed.attachment) appendGeneratedArtifact(parsed.attachment);
            upsertToolTraceItem(parsed);
            if (parsed.tool === 'generate_image') updateImageGenerationStatus(parsed);
            recordTimelineStep('tool', formatToolTraceLabel(parsed.tool), summarizeToolTrace(parsed), parsed.status === 'failed' ? 'failed' : 'done');
            appendInterleavedEvent('tool', formatToolTraceLabel(parsed.tool), parsed.detail || parsed.message || summarizeToolTrace(parsed), executionEventStatus(parsed.status), parsed);
            addProcessTraceItem('tool', summarizeToolTrace(parsed));
            scrollToBottom();
          }
          else if (parsed.type === 'memory_update') {
            applyMemoryUpdateEvent(parsed);
            addProcessTraceItem('info', isChineseLanguage(appState.language) ? '记忆列表已更新' : 'Memory list updated');
          }
          //  处理搜索状态 - 更新到时间轴第一步
          else if (parsed.type === 'search_status') {
            upsertToolTraceItem({
              ...parsed,
              tool: 'web_search',
              status: executionEventStatus(parsed.status),
              detail: parsed.message || parsed.query || ''
            });
            if (parsed.status === 'analyzing') {
              // 正在分析是否需要搜索
              updateStepStatus(stepToolDecision, 'active', isChineseLanguage(appState.language) ? '正在分析问题...' : 'Analyzing...');
            } else if (parsed.status === 'searching') {
              // 保存搜索词供后续使用
              currentSearchQuery = parsed.query || '';
              // 动态追加"联网搜索"步骤（顺序时间轴：分析 → 搜索 → 生成 → 搜索 → 生成）
              const searchStep = ensureSearchStep(currentSearchQuery);
              recordTimelineStep('search', isChineseLanguage(appState.language) ? '联网搜索' : 'Web search', currentSearchQuery, 'running');
              appendInterleavedEvent('search', isChineseLanguage(appState.language) ? '联网搜索' : 'Web search', currentSearchQuery, 'running', parsed);
              updateStepStatus(searchStep, 'running', isChineseLanguage(appState.language)
                ? `"${currentSearchQuery}"`
                : `"${currentSearchQuery}"`);
              updateStepStatus(stepToolDecision, 'done', isChineseLanguage(appState.language)
                ? '已完成分析'
                : 'Analysis completed');
              addProcessTraceItem('search', isChineseLanguage(appState.language)
                ? `开始搜索: ${currentSearchQuery}`
                : `Search start: ${currentSearchQuery}`);
            } else if (parsed.status === 'complete') {
              const resultCount = parsed.resultCount || 0;
              currentSearchQuery = parsed.query || currentSearchQuery || '';
              // 收尾当前搜索步骤
              const steps = timelineDynamicSteps?.querySelectorAll('.thinking-step[data-kind="search"]') || [];
              const lastSearch = steps.length > 0 ? steps[steps.length - 1] : null;
              if (lastSearch) {
                updateStepStatus(lastSearch, 'done', isChineseLanguage(appState.language)
                  ? `找到 ${resultCount} 条结果`
                  : `${resultCount} results`);
              }
              updateStepStatus(stepToolDecision, 'done', isChineseLanguage(appState.language)
                ? `搜索完成 → ${resultCount}条结果`
                : `Search done → ${resultCount} results`);
              appendInterleavedEvent('search', isChineseLanguage(appState.language) ? '联网搜索' : 'Web search', `${resultCount} ${isChineseLanguage(appState.language) ? '条结果' : 'results'}`, 'done', parsed);
              // 开始生成回答（本轮正文输出）
              updateStepStatus(getGeneratingStep(), 'active', isChineseLanguage(appState.language) ? '正在生成...' : 'Generating...');
              addProcessTraceItem('search', isChineseLanguage(appState.language)
                ? `搜索完成: ${resultCount} 条`
                : `Search complete: ${resultCount}`);
            } else if (parsed.status === 'no_search') {
              // 不需要搜索
              updateStepStatus(stepToolDecision, 'done', isChineseLanguage(appState.language) ? '不需要联网' : 'No search needed');
              addProcessTraceItem('search', isChineseLanguage(appState.language) ? '无需联网搜索' : 'No web search needed');
            } else if (parsed.status === 'no_results') {
              currentSearchQuery = parsed.query || currentSearchQuery || '';
              appendInterleavedEvent('search', isChineseLanguage(appState.language) ? '联网搜索' : 'Web search', parsed.message || currentSearchQuery, 'done', parsed);
              // 搜索无结果
              const steps = timelineDynamicSteps?.querySelectorAll('.thinking-step[data-kind="search"]') || [];
              const lastSearch = steps.length > 0 ? steps[steps.length - 1] : null;
              if (lastSearch) {
                updateStepStatus(lastSearch, 'done', isChineseLanguage(appState.language) ? '无结果' : 'No results');
              }
              updateStepStatus(stepToolDecision, 'done', isChineseLanguage(appState.language)
                ? `搜索完成 → 无结果`
                : `Search done → No results`);
              updateStepStatus(getGeneratingStep(), 'active', isChineseLanguage(appState.language) ? '正在生成...' : 'Generating...');
              addProcessTraceItem('search', isChineseLanguage(appState.language) ? '搜索无结果' : 'No search results');
            } else if (executionEventStatus(parsed.status) === 'failed') {
              appendInterleavedEvent('search', isChineseLanguage(appState.language) ? '联网搜索' : 'Web search', parsed.message || parsed.query, 'failed', parsed);
            }
            scrollToBottom();
          }
          else if (parsed.type === 'stream_retry') {
            updateStepStatus(getGeneratingStep(), 'running', parsed.message || '正在自动重试');
          }
          else if (parsed.type === 'context_compressed') {
            showContextCompressionNotice(parsed, stream);
          }
          else if (parsed.type === 'stream_warning') {
            receivedStreamWarning = true;
            streamFailureMessage = String(parsed.message || '');
            showToast(streamFailureMessage || (isChineseLanguage(appState.language) ? '回答未完成' : 'Answer incomplete'));
          }
          else if (parsed.type === 'done') {
            if (parsed.actualModel) { actualRequestModel = parsed.actualModel; appState.lastModelUsed = actualRequestModel; }
            receivedDoneEvent = true;
            const incomplete = parsed.degraded === true || receivedStreamWarning || receivedExplicitError || receivedCancelled || stream.stopped;
            streamComplete = !incomplete;
            // An upstream stop is terminal, not a successful answer. Do not
            // automatically repeat tools or obscure the interruption in the timeline.
            stopCharRender();
            updateStepStatus(getGeneratingStep(), incomplete ? 'failed' : 'done',
              incomplete ? (isChineseLanguage(appState.language) ? '回答未完成' : 'Answer incomplete')
                : (isChineseLanguage(appState.language) ? '生成完成' : 'Completed'));
            timelineSequence.forEach((row) => {
              if (row.kind === 'generating' && row.status === 'running') {
                row.status = incomplete ? 'failed' : 'done';
                row.detail = incomplete
                  ? (isChineseLanguage(appState.language) ? '未完成' : 'Incomplete')
                  : (isChineseLanguage(appState.language) ? '已完成' : 'Completed');
              }
            });
            updateStepStatus(stepProcessTrace, incomplete ? 'failed' : 'done', incomplete
              ? (isChineseLanguage(appState.language) ? '过程中断' : 'Trace interrupted')
              : (isChineseLanguage(appState.language) ? `过程完成 · ${traceItems}条记录` : `Done · ${traceItems} trace items`));
            addProcessTraceItem('info', incomplete
              ? (isChineseLanguage(appState.language) ? '流式回答中断' : 'Stream ended before the answer completed')
              : (isChineseLanguage(appState.language) ? '流式响应完成' : 'Streaming completed'));
            if (aiAvatar) aiAvatar.classList.remove('thinking');
          }
          else if (parsed.type === 'cancelled') {
            receivedCancelled = true;
            streamFailureMessage = parsed.message || '';
            console.log(' 响应已取消');
            stopCharRender();  // 停止字符渲染
            updateStepStatus(stepProcessTrace, 'failed', isChineseLanguage(appState.language) ? '过程已取消' : 'Trace cancelled');
            addProcessTraceItem('info', isChineseLanguage(appState.language) ? '请求已取消' : 'Request cancelled');
            // 停止AI头像闪烁
            if (aiAvatar) aiAvatar.classList.remove('thinking');
            break;
          }
          else if (parsed.type === 'error') {
            receivedExplicitError = true;
            streamFailureMessage = String(parsed.message || parsed.error || '未知错误');
            stopCharRender();  // 停止字符渲染
            updateStepStatus(getGeneratingStep(), 'failed', isChineseLanguage(appState.language) ? '工具调用或生成失败' : 'Tool call or generation failed');
            updateStepStatus(stepProcessTrace, 'failed', isChineseLanguage(appState.language) ? '过程异常中断' : 'Trace interrupted by error');
            addProcessTraceItem('info', `${isChineseLanguage(appState.language) ? '错误' : 'Error'}: ${streamFailureMessage}`);
            // 停止AI头像闪烁
            if (aiAvatar) aiAvatar.classList.remove('thinking');
            break;
          }
        } catch (e) {
          console.error(' 解析响应错误:', e);
        }
      }
      if (done) break;
    }
    } catch (error) {
      streamReadError = error;
      console.warn('聊天流读取中断，准备自动续传:', error?.message || error);
    }

    if (!isActiveStreamSession()) return;
    receivedCancelled ||= stream.stopped;
    if (receivedCancelled || receivedExplicitError || receivedStreamWarning) streamComplete = false;
    let hasToolFlow = streamFlowSegments.some(isExecutionTool);
    if (!receivedDoneEvent && !receivedCancelled && !receivedExplicitError && !hasToolFlow) {
      updateStepStatus(getGeneratingStep(), 'running', isChineseLanguage(appState.language) ? '连接中断，正在自动续传...' : 'Connection interrupted, continuing automatically...');
      addProcessTraceItem('info', isChineseLanguage(appState.language) ? '未收到完成事件，开始自动续传' : 'Completion event missing; starting continuation');
      const recovered = await recoverIncompleteChatStream({
        basePayload: chatRequestPayload,
        messages,
        flowSegments: streamFlowSegments,
        partialContent: fullContent,
        partialReasoning: reasoningContent,
        continuationOfRequestId: streamRequestId,
        stream
      });
      if (!isActiveStreamSession()) return;
      receivedCancelled ||= stream.stopped;
      hasToolFlow = streamFlowSegments.some(isExecutionTool);
      if (finalAnswerOffset < 0 && recovered.finalOffset >= 0) finalAnswerOffset = recovered.finalOffset;
      fullContent = recovered.content;
      reasoningContent = recovered.reasoning;
      if (recovered.sources.length > 0) {
        currentSources = mergeAndReindexSources(currentSources, recovered.sources);
      }
      if (recovered.model) { actualRequestModel = recovered.model; appState.lastModelUsed = recovered.model; }
      if (recovered.requestId) {
        streamRequestId = recovered.requestId;
        aiMsgDiv.dataset.raiMessageKey = `request:${streamRequestId}:assistant`;
      }
      receivedDoneEvent = recovered.completed;
      streamComplete = recovered.completed;
      if (fullContent) {
        displayedContent = sanitizeAssistantDisplayText(stripTrailingTitleMarker(fullContent));
        charRenderQueue = [];
        if (streamFlowSegments.length > 0) renderInterleavedFlow();
        else renderStreamingContent();
      }
      if (receivedDoneEvent) {
        stopCharRender();
        updateStepStatus(getGeneratingStep(), 'done', isChineseLanguage(appState.language) ? '续传完成' : 'Continuation completed');
        updateStepStatus(stepProcessTrace, 'done', isChineseLanguage(appState.language)
          ? `过程完成 · 自动续传 ${recovered.attempts} 次`
          : `Done · ${recovered.attempts} automatic continuation attempt(s)`);
        addProcessTraceItem('info', isChineseLanguage(appState.language) ? '自动续传完成' : 'Automatic continuation completed');
      } else {
        streamFailureMessage = recovered.error || streamFailureMessage || streamReadError?.message || 'missing_done_event';
      }
    }

    if (receivedExplicitError) {
      if (!hasToolFlow && !fullContent.trim() && !generatedArtifactAttachments.length) throw new Error(streamFailureMessage || (isChineseLanguage(appState.language)
        ? '工具调用或生成失败'
        : 'Tool call or generation failed'));
      showToast(streamFailureMessage);
    }
    if (!receivedDoneEvent && !receivedCancelled && !hasToolFlow && !generatedArtifactAttachments.length && !String(fullContent || '').trim()) {
      throw new Error(streamFailureMessage || streamReadError?.message || (isChineseLanguage(appState.language)
        ? '模型输出未完成'
        : 'Model output did not complete'));
    }
    if (!receivedDoneEvent && !receivedCancelled && !receivedExplicitError) {
      showToast(isChineseLanguage(appState.language)
        ? '未收到完成信号，已保留当前内容和执行记录'
        : 'Completion signal missing. The current content and execution history were kept.');
    }

    // 确保停止AI头像闪烁
    if (aiAvatar) aiAvatar.classList.remove('thinking', 'processing');

    // 合并所有思考句子
    const finalReasoningContent = thinkingSentences.join('') + reasoningContent.trim();

    // 移除标题标记后再保存到appState
    const cleanContent = sanitizeAssistantDisplayText(stripTrailingTitleMarker(fullContent))
      .replace(/<\|[^|]+\|>/g, '')
      .replace(/functions\.\w+:\d+/g, '')
      .trim();
    if (streamingEl && (cleanContent || hasToolFlow)) {
      displayedContent = cleanContent;
      charRenderQueue = [];
      if (streamFlowSegments.length > 0) renderInterleavedFlow(false, streamComplete ? '' : streamFailureMessage);
      else renderStreamingContent();
    }
    if (selectedSkillDraft && !cleanContent && !generatedArtifactAttachments.length && !receivedCancelled && !hasToolFlow) {
      throw new Error(isChineseLanguage(appState.language) ? '模型未返回内容，请重试。' : 'The model returned no answer. Please try again.');
    }

    const taskSnapshot = Array.from(agentRunState.tasks.values()).map(t => ({
      stepId: t.stepId,
      taskId: t.taskId,
      role: t.role,
      status: t.status,
      detail: t.detail || '',
      durationLabel: t.durationLabel || ''
    }));
    const draftSnapshot = Array.from(agentRunState.drafts.values()).map(d => ({
      taskId: d.taskId,
      role: d.role,
      task: d.task || '',
      summary: d.summary || '',
      content: d.content || '',
      usage: d.usage || {},
      searchCount: Number(d.searchCount || 0),
      round: d.round || null,
      voteOk: d.voteOk,
      statusLine: d.statusLine || '',
      speech: d.speech === true,
      rawContent: d.rawContent || '',
      reasoningContent: d.reasoningContent || d.reasoning_content || ''
    }));
    const toolSnapshot = Array.from(toolTraceSnapshots.values()).slice(-200);
    let serializedProcessTrace = null;
    if (!streamComplete || enableProcessTrace || toolSnapshot.length > 0 || streamFlowSegments.some((row) => row.kind !== 'content')) {
      const processTraceSnapshot = {
        version: 2,
        mode: (currentResearchMode === 'deep' || currentResearchMode === 'fast')
          ? 'research_debate'
          : (appState.agentMode ? 'agent' : 'single'),
        researchMode: currentResearchMode,
        tasks: taskSnapshot,
        drafts: draftSnapshot,
        metrics: agentRunState.metrics || null,
        trace: processTraceEvents,
        timeline: timelineSequence.slice(-200),
        flowSegments: streamFlowSegments.slice(-200),
        finalAnswerOffset,
        interrupted: !streamComplete,
        cancelled: receivedCancelled,
        tools: toolSnapshot
      };
      if (!streamComplete && streamFailureMessage) processTraceSnapshot.failure = { message: streamFailureMessage };
      if (appState.agentMode && processTraceSnapshot.drafts.length > 0) {
        processTraceSnapshot.forceSubAgents = 4;
      }
      serializedProcessTrace = JSON.stringify(processTraceSnapshot);
    }

    const aiMsg = {
      role: 'assistant',
      content: cleanContent,
      request_id: streamRequestId || null,
      reasoning_content: finalReasoningContent || null,
      reasoning_profile: requestConfig.reasoningProfile,
      model: actualRequestModel,
      enable_search: appState.internetMode,
      internet_mode: appState.internetMode,
      process_trace: serializedProcessTrace,
      sources: currentSources.length > 0 ? currentSources : null,
      attachments: generatedArtifactAttachments.length > 0 ? generatedArtifactAttachments : null,
      created_at: new Date().toISOString()
    };
    if (
      streamOwner === appState.user?.id &&
      String(appState.currentSession?.id || '') === streamSessionId &&
      streamNavigationGeneration === appState.sessionNavigationGeneration
    ) {
      if (streamComplete && canvasPatch && chatFlowState.isOpen && isActiveStreamSession()) {
        handleIncomingCanvasPatchEvent(canvasPatch.parsed, canvasPatch.canvasBaseline);
      }
      appState.messages.push(aiMsg);
      chatFlowState.messages = appState.messages;
      reconcileChatFlowNodeMessageRefs();
      const finalizedNode = finishMessageNodeInPlace(aiMsgDiv, aiMsg, {
        sessionId: streamSessionId,
        generation: streamNavigationGeneration
      });
      if (!finalizedNode && aiMsgDiv.isConnected) {
        updateMessageNodeInPlace(aiMsgDiv, aiMsg);
      }
    }

    await loadSessions();

    if (options.preferenceSource && streamComplete) return 'continued';
  } catch (error) {
    if (!isActiveStreamSession()) return;
    console.error(' 发送消息错误:', error);
    if (aiMsgDiv?.isConnected) aiMsgDiv.remove();
    if (!String(fullContent || '').trim() && !generatedArtifactAttachments.length
      && window.RaiWebSkills?.restore?.(selectedSkillDraft)) {
      // Roll back only this unsaved optimistic echo, never a reconciled/server-persisted row.
      const optimisticIndex = appState.messages.indexOf(userMsg);
      if (optimisticIndex >= 0 && !userMsg.id) appState.messages.splice(optimisticIndex, 1);
      chatFlowState.messages = appState.messages;
      renderMessages({ preserveScroll: true });
    }
    const message = error?.message || (isChineseLanguage(appState.language)
      ? '发送失败,请检查网络连接'
      : 'Send failed, check network');
    alert(message);
    // 确保停止AI头像闪烁
    const aiAvatar = document.querySelector('.message.assistant:last-child .ai-avatar');
    if (aiAvatar) aiAvatar.classList.remove('thinking');
  } finally {
    if (releaseForegroundStream(stream)) {
      clearChatFlowActivityNotice();
      if (typeof signalReplyReady === 'function') signalReplyReady();
      restoreInternetSearchDefault();
    }
  }
}

// 流式AI回复（优化版：增量更新DOM，不重新渲染整个消息列表）
async function streamAIResponse(messages, aiMsg, options = {}) {
  let streamSucceeded = false;
  let savedAssistantMessage = null;

  const sessionId = appState.currentSession?.id;
  const stream = beginForegroundStream(sessionId);
  const generation = appState.sessionNavigationGeneration;
  let requestId = String(options.requestId || aiMsg.request_id || `req_${Date.now()}`);
  aiMsg.request_id = requestId;
  aiMsg.is_live_stream = true;
  const streamOwner = appState.user?.id;
  let canvasPatch = null;

  // 找到AI消息在列表中的位置并获取对应的DOM元素
  const msgIndex = appState.messages.indexOf(aiMsg);
  const container = document.getElementById('messagesList');
  const messageElements = container?.querySelectorAll('.message');
  const aiMsgElement = messageElements ? messageElements[msgIndex] : null;
  let textDiv = aiMsgElement?.querySelector('.message-text');
  if (!textDiv && aiMsgElement) {
    textDiv = document.createElement('div');
    textDiv.className = 'message-text';
    aiMsgElement.querySelector('.message-content')?.prepend(textDiv);
  }
  const flowSegments = [];
  let finalOffset = -1;
  let hasToolFlow = false;
  let failureMessage = '';

  function appendGeneratedArtifact(attachment) {
    if (!attachment || !attachment.type || !aiMsgElement) return;
    const existing = Array.isArray(aiMsg.attachments) ? aiMsg.attachments : [];
    const identity = String(attachment.filePath || attachment.downloadPath || '');
    if (existing.some((item) => String(item.filePath || item.downloadPath || '') === identity)) return;
    aiMsg.attachments = [...existing, attachment];
    let attachmentsDiv = aiMsgElement.querySelector('.message-attachments');
    if (!attachmentsDiv) {
      attachmentsDiv = document.createElement('div');
      attachmentsDiv.className = 'message-attachments';
      const messageContent = aiMsgElement.querySelector('.message-content');
      if (messageContent) messageContent.appendChild(attachmentsDiv);
    }
    attachmentsDiv?.appendChild(createAttachmentListItem(attachment));
  }

  function updateInlineImageGenerationStatus(event = {}) {
    if (!aiMsgElement || !textDiv) return;
    let statusEl = aiMsgElement.querySelector('.image-generation-status');
    if (!statusEl) {
      statusEl = document.createElement('div');
      statusEl.className = 'search-status tool-status image-generation-status';
      statusEl.innerHTML = `<span class="search-label"><span class="image-status-dot"></span><span class="image-status-text"></span></span>`;
      textDiv.parentElement?.insertBefore(statusEl, textDiv);
    }
    const statusText = statusEl.querySelector('.image-status-text');
    const rawMessage = String(event.message || '').trim();
    let text = rawMessage || (isChineseLanguage(appState.language) ? '正在生成图片中' : 'Generating image');
    if (event.status === 'running') {
      const prefix = isChineseLanguage(appState.language) ? '正在生成图片中' : 'Generating image';
      text = rawMessage && rawMessage !== prefix ? `${prefix} · ${rawMessage}` : prefix;
    } else if (event.status === 'complete') {
      text = isChineseLanguage(appState.language) ? '图片生成完成' : 'Image ready';
    } else if (event.status === 'failed') {
      text = isChineseLanguage(appState.language) ? '图片生成失败，已记录报错' : 'Image generation failed and was logged';
    }
    statusEl.dataset.status = event.status || 'running';
    statusEl.style.display = 'inline-flex';
    if (statusText) statusText.textContent = text;
  }

  // 用于节流更新的变量
  let pendingUpdate = false;
  let lastUpdateTime = 0;
  const UPDATE_INTERVAL = 50; // 50ms更新间隔

  // 跟踪已加载的图片：URL -> DOM容器映射
  const loadedImageContainers = new Map();

  // 使用骨架中预先创建的 Mermaid 预览容器
  let mermaidPreviewContainer = aiMsgElement?.querySelector('#mermaidLivePreview');
  let lastValidMermaidCode = ''; // 上次成功渲染的代码

  // 从原始文本中提取 Mermaid 代码并尝试实时渲染
  async function tryRenderMermaidFromText(fullText) {
    if (!MERMAID_RENDERING_ENABLED || typeof mermaid === 'undefined' || !mermaidPreviewContainer) return;

    // 提取 mermaid 代码块（支持未闭合和少一个反引号的情况）
    const mermaidBlocks = extractMermaidBlocks(fullText).blocks;

    if (!mermaidBlocks.length) {
      // 没有 mermaid 代码块，隐藏预览
      mermaidPreviewContainer.style.display = 'none';
      return;
    }

    const code = sanitizeMermaidCode(mermaidBlocks[mermaidBlocks.length - 1]);
    if (!code || code === lastValidMermaidCode) return; // 代码没变化，跳过

    // 显示容器
    mermaidPreviewContainer.style.display = 'block';

    try {
      // 1. 先用 parse() 检查语法是否正确
      await mermaid.parse(code);

      // 2. 语法正确，渲染图表
      const id = `mermaid-live-${Date.now()}`;
      const { svg } = await mermaid.render(id, code);

      mermaidPreviewContainer.innerHTML = DOMPurify.sanitize(svg);
      mermaidPreviewContainer.classList.add('rendered');
      lastValidMermaidCode = code;

      console.log(' Mermaid 实时渲染成功');
    } catch (err) {
      // 语法错误，保持上一次的渲染结果
      console.debug(' Mermaid 语法不完整，保持上一帧');
    }
  }

  // 节流更新函数（保留已加载图片状态）
  function throttledUpdate(content) {
    if (!textDiv) return;

    const now = Date.now();
    if (now - lastUpdateTime >= UPDATE_INTERVAL) {
      updateContent(content);
      lastUpdateTime = now;
      scrollToBottom();
    } else if (!pendingUpdate) {
      pendingUpdate = true;
      setTimeout(() => {
        if (stream !== appState.foregroundStream || !textDiv.isConnected) return;
        updateContent(aiMsg.content);
        lastUpdateTime = Date.now();
        pendingUpdate = false;
        scrollToBottom();
      }, UPDATE_INTERVAL);
    }
  }

  // 实际更新内容的函数，保留已加载图片的DOM元素
  function updateContent(content) {
    if (hasToolFlow) {
      if (!textDiv.classList.contains('stream-flow')) {
        textDiv.replaceChildren();
        textDiv.classList.add('stream-flow');
      }
      renderAssistantExecutionFlow(textDiv, flowSegments, {
        finalOffset, live: appState.isStreaming, complete: streamSucceeded, failure: failureMessage, sources: aiMsg.sources
      });
      return;
    }
    // 1. 保存已加载图片的DOM容器
    const existingContainers = textDiv.querySelectorAll('.streaming-image-container.loaded');
    existingContainers.forEach(container => {
      const src = container.getAttribute('data-src');
      if (src && !resolvePrivateGeneratedImageUrl(src)) {
        // 克隆容器以保留完整状态
        loadedImageContainers.set(src, container.cloneNode(true));
      }
    });

    // 2. 渲染新内容（流式模式）
    const visible = window.RAIInteractiveVisuals?.stripBlocks(content, true) ?? content;
    textDiv.innerHTML = sanitizeRenderedHtml(renderMarkdownWithMath(sanitizeAssistantDisplayText(visible), true));
    hydrateRenderedImages(textDiv);

    // 3. 用保存的容器替换新创建的容器（图片）
    const newContainers = textDiv.querySelectorAll('.streaming-image-container');
    newContainers.forEach(container => {
      const src = container.getAttribute('data-src');
      const isPrivateGeneratedImage = !!resolvePrivateGeneratedImageUrl(src);
      if (src && !isPrivateGeneratedImage && loadedImageContainers.has(src)) {
        // 直接用已加载的容器替换
        container.replaceWith(loadedImageContainers.get(src).cloneNode(true));
      } else {
        // 新图片，添加加载监听
        const img = container.querySelector('img');
        if (img) {
          const markImageLoaded = function () {
            if (!img.isConnected && !container.isConnected) return;
            container.classList.add('loaded');
            if (!isPrivateGeneratedImage) {
              loadedImageContainers.set(src, container.cloneNode(true));
            }
          };
          const markImageFailed = function () {
            if (!img.isConnected && !container.isConnected) return;
            container.classList.add('error');
            container.innerHTML = `<span class="image-error">${isChineseLanguage(appState.language) ? '图片有版权等原因不能加载，见谅 ＞﹏＜' : 'This image could not be loaded, possibly because of copyright restrictions.'}</span>`;
          };
          const verifyImageState = function () {
            if (!img.isConnected && !container.isConnected) return;
            if (!img.complete) return;
            if (img.naturalWidth > 0) {
              markImageLoaded();
            } else {
              markImageFailed();
            }
          };
          img.addEventListener('load', markImageLoaded, { once: true });
          img.addEventListener('error', markImageFailed, { once: true });
          verifyImageState();
          setTimeout(verifyImageState, 0);
          setTimeout(verifyImageState, 250);
          if (typeof img.decode === 'function') {
            img.decode().then(markImageLoaded).catch(verifyImageState);
          }
        }
      }
    });

    // 4.从原始文本中提取 Mermaid 代码并实时渲染到持久容器
    tryRenderMermaidFromText(content);
  }

  try {
    await ensureCurrentSessionPromptIdentity();
    const canvasFlowId = chatFlowState.isOpen ? await ensureCanvasFlowForSend() : null;
    if (streamOwner !== appState.user?.id || generation !== appState.sessionNavigationGeneration) throw new Error('Conversation changed');
    const streamPayload = {
      interactiveVisuals: true,
      interactiveVisualSummary: await decisionWorkbenchController?.takeChoiceSummary() || '',
      interactiveVisualState: decisionWorkbenchController?.getMindMapState(),
      messages,
      model: getRequestModelIdForCurrentMode(),
      sessionId,
      flowId: canvasFlowId,
      requestId,
      internetMode: appState.internetMode,
      researchMode: getEffectiveResearchMode(),
      researchAgentModels: normalizeResearchAgentModels(appState.researchAgentModels),
      researchMasterModel: normalizeResearchMasterModel(appState.researchMasterModel),
      thinkingMode: appState.thinkingMode,
      reasoningProfile: getRequestReasoningProfileForCurrentMode(),
      agentMode: 'off',
      agentPolicy: appState.agentPolicy,
      qualityProfile: appState.qualityProfile,
      temperature: appState.temperature,
      top_p: appState.topP,
      max_tokens: appState.maxTokens,
      frequency_penalty: appState.frequencyPenalty,
      presence_penalty: appState.presencePenalty,
      promptTimeContext: getUserTimeContext(),
      memoryMode: shouldUseMemoryPrompt() ? 'normal' : 'off',
      canvasContext: chatFlowState.isOpen ? buildChatFlowCanvasContext() : null,
      canvasApplyMode: chatFlowState.isOpen ? chatFlowState.patchApplyMode : null,
      applyMode: chatFlowState.isOpen ? chatFlowState.patchApplyMode : null,
      uiSurface: chatFlowState.isOpen
        ? (isChatFlowMobileViewport() ? 'chatflow-mobile' : 'chatflow-desktop')
        : 'chat',
      skipUserSave: options.skipUserSave === true
    };
    if (streamOwner !== appState.user?.id || generation !== appState.sessionNavigationGeneration) throw new Error('Conversation changed');
    const canvasBaseline = canvasFlowId && canvasGraphKey();
    const response = await fetch(`${API_BASE}/chat/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${appState.token}`
      },
      body: JSON.stringify(streamPayload)
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const responseRequestId = bindAssistantStreamRequestId(response, aiMsg, aiMsgElement, {
      sessionId,
      generation
    });
    if (responseRequestId) requestId = responseRequestId;
    bindForegroundRequest(stream, requestId);

    const reader = window.RaiDiagnostics ? window.RaiDiagnostics.reader(response) : response.body.getReader();
    const decoder = new TextDecoder();
    let fullContent = '';
    let reasoningContent = '';
    let sources = null;
    let finalModel = null;
    let sseBuffer = '';
    let receivedDoneEvent = false;
    let receivedTerminalFailure = false;
    let receivedCancelled = false;
    let receivedExplicitError = false;

    while (true) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (error) {
        receivedTerminalFailure = true;
        console.warn('流式读取中断，准备自动续传:', error?.message || error);
        break;
      }
      const { done, value } = chunk;
      if (value) sseBuffer += decoder.decode(value, { stream: !done });
      if (done) sseBuffer += decoder.decode();
      const lines = sseBuffer.split('\n');
      sseBuffer = done ? '' : (lines.pop() || '');

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6);
        if (data === '[DONE]') continue;

        try {
          const parsed = JSON.parse(data);

          if (stream !== appState.foregroundStream) continue;
          if (parsed.type === 'context_compressed') {
            showContextCompressionNotice(parsed, stream);
            continue;
          }
          if (parsed.type === 'done') {
            if (parsed.actualModel) { finalModel = parsed.actualModel; aiMsg.model = finalModel; }
            receivedDoneEvent = true;
            receivedTerminalFailure ||= parsed.degraded === true;
            continue;
          }

          if (parsed.type === 'cancelled') {
            receivedCancelled = true;
            stream.stopped = true;
            receivedTerminalFailure = true;
            failureMessage = parsed.message || '';
            continue;
          }

          if (parsed.type === 'error') {
            receivedExplicitError = true;
            receivedTerminalFailure = true;
            failureMessage = parsed.message || parsed.error || '';
            continue;
          }
          if (parsed.type === 'stream_warning') {
            receivedTerminalFailure = true;
            failureMessage = parsed.message || '';
            continue;
          }

	          if (parsed.type === 'points_info') {
	            handlePointsInfoEvent(parsed, { requestId });
	            continue;
	          }

              if (parsed.type === 'routing_notice') {
                handleRoutingNoticeEvent(parsed, { requestId });
                continue;
              }

          if (parsed.type === 'model_info') {
            if (parsed.model) {
              finalModel = parsed.actualModel || parsed.model;
              aiMsg.model = finalModel;
            }
            continue;
          }

          if (parsed.type === 'answer_start') {
            if (Number.isInteger(parsed.content_offset) && parsed.content_offset >= 0 && finalOffset < 0) finalOffset = parsed.content_offset;
            continue;
          }
          if (isToolStatusEvent(parsed) || parsed.type === 'local_agent_tool_call' || parsed.type === 'tool_pending_client') {
            if (parsed.attachment) appendGeneratedArtifact(parsed.attachment);
            if (parsed.tool === 'generate_image') updateInlineImageGenerationStatus(parsed);
            hasToolFlow = true;
            appendExecutionEvent(flowSegments, executionToolSegment(parsed));
            throttledUpdate(fullContent);
            continue;
          }

          if (parsed.type === 'canvas_patch') {
            if (
              chatFlowState.isOpen &&
              generation === appState.sessionNavigationGeneration &&
              String(sessionId || '') === String(appState.currentSession?.id || '')
            ) {
              if (canvasFlowId && chatFlowState.currentFlowId === canvasFlowId) canvasPatch = { parsed, canvasBaseline };
            }
            continue;
          }

          if (parsed.type === 'memory_update') {
            applyMemoryUpdateEvent(parsed);
            continue;
          }

          if (parsed.type === 'sources' && Array.isArray(parsed.sources)) {
            sources = parsed.sources;
            aiMsg.sources = sources;
            continue;
          }

          if (parsed.type === 'reasoning' && parsed.content) {
            reasoningContent += parsed.content;
            aiMsg.reasoning_content = reasoningContent;
            continue;
          }

          if (parsed.type === 'content' && parsed.content) {
            appendExecutionContent(flowSegments, parsed.content, fullContent.length);
            fullContent += parsed.content;
            aiMsg.content = fullContent;
            throttledUpdate(fullContent);
            continue;
          }

          if (parsed.sources) {
            sources = parsed.sources;
            aiMsg.sources = sources;
          }

          if (parsed.model) {
            finalModel = parsed.model;
            aiMsg.model = finalModel;
          }

          if (parsed.choices?.[0]?.delta) {
            const delta = parsed.choices[0].delta;
            if (delta.content) {
              appendExecutionContent(flowSegments, delta.content, fullContent.length);
              fullContent += delta.content;
              aiMsg.content = fullContent;
              // 使用节流更新而不是每次都更新
              throttledUpdate(fullContent);
            }
            if (delta.reasoning_content) {
              reasoningContent += delta.reasoning_content;
              aiMsg.reasoning_content = reasoningContent;
            }
          }
        } catch (e) {
          // 忽略解析错误
        }
      }
      if (done) break;
    }

    if (stream !== appState.foregroundStream) return { success: false, message: null };
    receivedCancelled ||= stream.stopped;
    receivedTerminalFailure ||= receivedCancelled;
    if (!receivedDoneEvent && !receivedCancelled && !receivedExplicitError && !hasToolFlow) {
      const recovered = await recoverIncompleteChatStream({
        basePayload: streamPayload,
        messages,
        flowSegments,
        partialContent: fullContent,
        partialReasoning: reasoningContent,
        continuationOfRequestId: requestId,
        stream
      });
      if (stream !== appState.foregroundStream) return { success: false, message: null };
      fullContent = recovered.content;
      hasToolFlow = flowSegments.some(isExecutionTool);
      if (finalOffset < 0 && recovered.finalOffset >= 0) finalOffset = recovered.finalOffset;
      reasoningContent = recovered.reasoning;
      if (recovered.sources.length > 0) sources = mergeAndReindexSources(sources || [], recovered.sources);
      if (recovered.model) finalModel = recovered.model;
      if (recovered.requestId) requestId = recovered.requestId;
      aiMsg.content = fullContent;
      aiMsg.reasoning_content = reasoningContent || null;
      aiMsg.sources = sources;
      aiMsg.model = finalModel;
      throttledUpdate(fullContent);
      receivedDoneEvent = recovered.completed;
      receivedTerminalFailure = !recovered.completed;
      if (!recovered.completed) failureMessage = recovered.error || failureMessage;
    }

    if (!receivedDoneEvent || receivedTerminalFailure) {
      throw new Error(receivedTerminalFailure ? 'chat_stream_failed' : 'chat_stream_missing_done');
    }

    // 只有服务端明确发送 done 才算完整完成。
    console.log(' 流式响应完成');
    streamSucceeded = true;

  } catch (error) {
    if (stream !== appState.foregroundStream) return { success: false, message: null };
    console.error(' 流式请求失败:', error);
    if (!hasToolFlow && !String(aiMsg.content || '').trim()) {
      aiMsg.content = isChineseLanguage(appState.language) ? '生成失败，请重试' : 'Generation failed, please retry';
    } else {
      showToast(isChineseLanguage(appState.language)
        ? '回答续传仍未完成，已保留现有内容'
        : 'The continuation was still incomplete; existing content was kept');
    }
  } finally {
    const foreground = releaseForegroundStream(stream);
    aiMsg.is_live_stream = false;
    aiMsg.content = stripInternalAssistantFooterLabels(aiMsg.content);
    if (!streamSucceeded || hasToolFlow) {
      aiMsg.process_trace = { interrupted: !streamSucceeded, cancelled: stream.stopped };
      if (failureMessage) aiMsg.process_trace.failure = { message: failureMessage };
    }
    if (hasToolFlow) {
      aiMsg.process_trace.flowSegments = flowSegments.slice(-200);
      aiMsg.process_trace.finalAnswerOffset = finalOffset;
      if (textDiv) renderAssistantExecutionFlow(textDiv, flowSegments, {
        finalOffset, complete: streamSucceeded, failure: failureMessage, sources: aiMsg.sources
      });
    }
    if (foreground) {
      clearChatFlowActivityNotice();
      restoreInternetSearchDefault();
    }

    //  清理持久的 Mermaid 预览容器（最终渲染会创建正式的容器）
    if (mermaidPreviewContainer) {
      mermaidPreviewContainer.remove();
      mermaidPreviewContainer = null;
    }

    // 只将正在流式更新的节点原位转为最终消息。
    if (
      String(appState.currentSession?.id || '') === String(sessionId || '') &&
      generation === appState.sessionNavigationGeneration
    ) {
      if (streamSucceeded && canvasPatch && chatFlowState.isOpen && streamOwner === appState.user?.id) {
        handleIncomingCanvasPatchEvent(canvasPatch.parsed, canvasPatch.canvasBaseline);
      }
      const finalizedNode = finishMessageNodeInPlace(aiMsgElement, aiMsg, { sessionId, generation });
      if (!finalizedNode && aiMsgElement.isConnected) {
        updateMessageNodeInPlace(aiMsgElement, aiMsg);
      }
    }
    // 获取数据库 ID 时仍只协调有变化的节点。
    if (foreground && sessionId && streamSucceeded) {
      try {
        const refreshed = await fetchSessionMessagesWithCache(sessionId);
        const refreshedMessages = Array.isArray(refreshed.messages)
          ? refreshed.messages
          : (Array.isArray(refreshed.cached?.messages) ? refreshed.cached.messages : null);
        if (refreshedMessages) {
          savedAssistantMessage = [...refreshedMessages].reverse().find((item) =>
            item.role === 'assistant' &&
            String(item.request_id || '') === requestId
          ) || null;
          if (!savedAssistantMessage && aiMsg.content) {
            savedAssistantMessage = [...refreshedMessages].reverse().find((item) =>
              item.role === 'assistant' && item.content === aiMsg.content
            ) || null;
          }
          if (
            String(appState.currentSession?.id || '') === String(sessionId) &&
            generation === appState.sessionNavigationGeneration
          ) {
            const shouldFollow = appState.scrollFollowMode === 'following' && isNearBottom();
            patchMessagesById(refreshedMessages, { preserveScroll: !shouldFollow });
            if (shouldFollow) scrollToBottom(true);
          }
        }
      } catch (e) {
        console.warn(' 重新加载消息失败:', e);
      }
    }
  }
  return { success: streamSucceeded, message: savedAssistantMessage, content: aiMsg.content };
}
