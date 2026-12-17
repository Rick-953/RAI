(() => {
  'use strict';

  const HINT_KEY_PREFIX = 'rai_message_details_hint_v1:';
  const SWIPE_LOCK_DISTANCE = 20;
  const SWIPE_COMMIT_DISTANCE = 64;
  const SWIPE_DOMINANCE = 1.45;
  const LONG_PRESS_MS = 350;
  const EXCLUDED_TARGET = [
    'button', 'a', 'input', 'textarea', 'select', 'summary', '[role="button"]', '[role="link"]',
    '[role="slider"]', '[contenteditable]:not([contenteditable="false"])', '[data-no-message-swipe]',
    'pre', 'code', 'table', '.table-wrapper', '.katex', 'canvas', 'img', 'video', 'audio',
    '.mermaid-container', '.rai-visual', '.message-interactive-visual', '.rai-interactive-controls',
    '.chart-container', '[data-chart]', '.rai-reasoning-block', '.rai-reasoning-content',
    '.thinking-timeline', '.process-trace-detail', '.message-attachments', '.message-details-hint'
  ].join(',');
  const messages = new WeakMap();
  let currentUserId = '';
  let activeSwipe = null;
  let openView = null;
  let dialog;
  let surface;
  let scrollPanel;
  let closeButton;
  let backgroundScroll;
  let suppressClick;


  function text(key, fallback) {
    return typeof window.i18nText === 'function' ? window.i18nText(key, fallback) : fallback;
  }

  function isChinese() {
    return !/^en\b/i.test(document.documentElement?.lang || '');
  }

  function parseJson(value) {
    if (value && typeof value === 'object') return value;
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function messageDate(message) {
    const raw = message?.created_at || message?.createdAt || message?.timestamp;
    if (!raw) return null;
    const normalized = typeof raw === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
      ? `${raw.replace(' ', 'T')}Z`
      : raw;
    const date = new Date(normalized);
    return Number.isFinite(date.getTime()) ? date : null;
  }

  function modelName(message) {
    const value = String(message?.actual_model || message?.actualModel || message?.model || '').trim();
    return value || text('message-detail-model-unknown', isChinese() ? '未记录' : 'Not recorded');
  }

  function reasoningLabel(message) {
    const trace = parseJson(message?.process_trace);
    const profile = String(message?.reasoning_profile || message?.reasoningProfile || trace?.reasoning_profile || '').trim().toLowerCase();
    const researchMode = String(trace?.researchMode || '').trim().toLowerCase();
    if (researchMode === 'deep' || trace?.mode === 'research_debate' || trace?.mode === 'research_chat_debate') {
      return text('message-detail-thinking-research', isChinese() ? '深度研究' : 'Deep research');
    }
    if (message?.thinking_mode === true || Number(message?.thinking_mode) === 1 || String(message?.reasoning_content || '').trim()) {
      const labels = {
        auto: text('reasoning-auto', isChinese() ? '自动' : 'Auto'),
        low: text('reasoning-low', isChinese() ? '低' : 'Low'),
        medium: text('reasoning-medium', isChinese() ? '中' : 'Medium'),
        high: text('reasoning-high', isChinese() ? '高' : 'High'),
        xhigh: text('reasoning-xhigh', isChinese() ? '极高' : 'Extra high'),
        max: text('reasoning-max', isChinese() ? '最大' : 'Max')
      };
      return labels[profile] || text('message-detail-thinking-on', isChinese() ? '已开启' : 'On');
    }
    return text('message-detail-thinking-off', isChinese() ? '关闭' : 'Off');
  }

  function networkLabel(message) {
    const trace = parseJson(message?.process_trace);
    const sources = parseJson(message?.sources);
    const hasSources = Array.isArray(sources)
      ? sources.length > 0
      : Boolean(String(message?.sources || '').trim() && String(message.sources).trim() !== 'null');
    const enabled = message?.internet_mode === true
      || Number(message?.internet_mode) === 1
      || message?.enable_search === true
      || Number(message?.enable_search) === 1
      || hasSources
      || Array.isArray(trace?.tools) && trace.tools.some((item) => /search|web/i.test(String(item?.tool || item?.summary || '')));
    return enabled
      ? text('message-detail-network-on', isChinese() ? '已联网' : 'Used web')
      : text('message-detail-network-off', isChinese() ? '未联网' : 'Off');
  }

  function roleLabel(message) {
    return message?.role === 'user'
      ? text('message-detail-user', isChinese() ? '用户' : 'You')
      : text('message-detail-assistant', isChinese() ? 'RAI' : 'RAI');
  }

  function createRow(label, value) {
    const row = document.createElement('div');
    row.className = 'message-details-row';
    const name = document.createElement('span');
    name.className = 'message-details-label';
    name.textContent = label;
    const content = document.createElement('strong');
    content.className = 'message-details-value';
    content.textContent = value;
    row.append(name, content);
    return row;
  }

  function formatDate(message) {
    const date = messageDate(message);
    if (!date) return text('message-detail-time-unknown', isChinese() ? '未记录' : 'Not recorded');
    return date.toLocaleString(isChinese() ? 'zh-CN' : 'en-US', {
      year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
    });
  }

  function renderPanel(panel, message) {
    panel.replaceChildren();
    const heading = document.createElement('h2');
    heading.className = 'message-details-heading';
    heading.id = panel.id + '-title';
    heading.tabIndex = -1;
    heading.textContent = text('message-detail-title', isChinese() ? '消息详情' : 'Message details');
    panel.appendChild(heading);
    panel.append(
      createRow(text('message-detail-time', isChinese() ? '时间' : 'Time'), formatDate(message)),
      createRow(text('message-detail-model', isChinese() ? '模型' : 'Model'), modelName(message)),
      createRow(text('message-detail-thinking', isChinese() ? '思考等级' : 'Thinking'), reasoningLabel(message)),
      createRow(text('message-detail-network', isChinese() ? '联网' : 'Web'), networkLabel(message)),
      createRow(text('message-detail-role', isChinese() ? '消息类型' : 'Message'), roleLabel(message))
    );
  }

  function markHintSeen() {
    if (!currentUserId) return;
    try { localStorage.setItem(`${HINT_KEY_PREFIX}${currentUserId}`, '1'); } catch (_) { /* Optional hint state. */ }
  }

  function hintSeen() {
    if (!currentUserId) return true;
    try { return localStorage.getItem(`${HINT_KEY_PREFIX}${currentUserId}`) === '1'; } catch (_) { return false; }
  }

  function closeHint() {
    document.querySelectorAll('.message-details-hint').forEach((node) => node.remove());
    markHintSeen();
  }

  function hasSelectedText() {
    const selection = window.getSelection?.();
    return Boolean(selection && !selection.isCollapsed);
  }

  function updateViewport() {
    if (!dialog || dialog.hidden) return;
    const viewport = window.visualViewport;
    dialog.style.setProperty('--details-viewport-top', (viewport?.offsetTop || 0) + 'px');
    dialog.style.setProperty('--details-viewport-left', (viewport?.offsetLeft || 0) + 'px');
    dialog.style.setProperty('--details-viewport-width', (viewport?.width || window.innerWidth) + 'px');
    dialog.style.setProperty('--details-viewport-height', (viewport?.height || window.innerHeight) + 'px');
  }

  function lockBackgroundScroll() {
    if (backgroundScroll) return;
    const chat = document.getElementById('chatContainer');
    backgroundScroll = { chat, top: chat?.scrollTop, left: chat?.scrollLeft, x: window.scrollX, y: window.scrollY };
    document.documentElement.classList.add('message-details-scroll-locked');
    chat?.classList.add('message-details-scroll-locked');
  }

  function unlockBackgroundScroll() {
    if (!backgroundScroll) return;
    const { chat, top, left, x, y } = backgroundScroll;
    backgroundScroll = null;
    document.documentElement.classList.remove('message-details-scroll-locked');
    chat?.classList.remove('message-details-scroll-locked');
    if (chat?.isConnected) chat.scrollTo({ top, left, behavior: 'instant' });
    window.scrollTo({ top: y, left: x, behavior: 'instant' });
  }

  function createDialog() {
    dialog = document.createElement('dialog');
    dialog.id = 'messageDetailsDialog';
    dialog.className = 'message-details-dialog';
    dialog.hidden = true;
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'message-details-content-title');
    surface = document.createElement('section');
    surface.className = 'message-details-surface';
    closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'message-details-close';
    closeButton.autofocus = true;
    closeButton.textContent = '×';
    scrollPanel = document.createElement('div');
    scrollPanel.id = 'message-details-content';
    scrollPanel.className = 'message-details-scroll';
    scrollPanel.tabIndex = 0;
    surface.append(closeButton, scrollPanel);
    dialog.append(surface);
    document.body.append(dialog);

    closeButton.addEventListener('click', () => closeDetails());
    let startedOnBackdrop = false;
    dialog.addEventListener('pointerdown', event => { startedOnBackdrop = event.target === dialog; });
    dialog.addEventListener('click', event => {
      if (startedOnBackdrop && event.target === dialog) closeDetails();
    });
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      closeDetails();
    });
    dialog.addEventListener('close', () => {
      if (!dialog.open && openView) finishClose(openView);
    });
    dialog.addEventListener('keydown', event => {
      if (event.key !== 'Tab') return;
      if (event.shiftKey && document.activeElement === closeButton) {
        event.preventDefault();
        scrollPanel.focus({ preventScroll: true });
      } else if (!event.shiftKey && document.activeElement === scrollPanel) {
        event.preventDefault();
        closeButton.focus({ preventScroll: true });
      }
    });
    window.visualViewport?.addEventListener('resize', updateViewport, { passive: true });
    window.visualViewport?.addEventListener('scroll', updateViewport, { passive: true });
    window.addEventListener('resize', updateViewport, { passive: true });
    window.addEventListener('pagehide', () => {
      cancelSwipe();
      if (openView) finishClose(openView, false);
    });

    document.addEventListener('pointerdown', startSwipe, { capture: true, passive: true });
    document.addEventListener('pointermove', moveSwipe, { capture: true, passive: false });
    document.addEventListener('pointerup', endSwipe, { capture: true });
    document.addEventListener('pointercancel', cancelMatchingSwipe, { capture: true, passive: true });
    document.addEventListener('lostpointercapture', cancelMatchingSwipe, { capture: true, passive: true });
    document.addEventListener('contextmenu', cancelSwipe, { capture: true, passive: true });
    document.addEventListener('selectionchange', () => { if (hasSelectedText()) cancelSwipe(); });
    document.addEventListener('click', event => {
      if (!suppressClick || (event.pointerType !== 'touch' && !event.sourceCapabilities?.firesTouchEvents)) return;
      const { x, y, until } = suppressClick;
      if (performance.now() > until || Math.hypot(event.clientX - x, event.clientY - y) > 24) return;
      suppressClick = null;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, { capture: true });
  }

  function showDetails(row, toggle) {
    const message = messages.get(row);
    if (!message) return;
    if (openView) openView.toggle.setAttribute('aria-expanded', 'false');
    const previousFocus = document.activeElement;
    openView = {
      row, toggle,
      returnFocus: previousFocus instanceof HTMLElement && previousFocus !== document.body && !dialog.contains(previousFocus)
        ? previousFocus : toggle
    };
    if (!dialog.classList.contains('is-preview')) renderPanel(scrollPanel, message);
    scrollPanel.scrollTop = 0;
    closeButton.setAttribute('aria-label', text('message-detail-toggle-close', isChinese() ? '关闭消息详情' : 'Close message details'));
    dialog.hidden = false;
    dialog.inert = false;
    dialog.removeAttribute('aria-hidden');
    updateViewport();
    lockBackgroundScroll();
    if (!dialog.open) dialog.showModal();
    // Resolve the dragged or off-screen position before starting the transition.
    surface.getBoundingClientRect();
    dialog.classList.remove('is-preview', 'is-closing', 'is-dragging');
    dialog.classList.add('is-open');
    dialog.style.removeProperty('--details-drag');
    toggle.setAttribute('aria-expanded', 'true');
    closeButton.focus({ preventScroll: true });
    closeHint();
  }

  function finishClose(view, restoreFocus = true) {
    if (openView !== view) return;
    openView = null;
    view.toggle.setAttribute('aria-expanded', 'false');
    dialog.classList.remove('is-open', 'is-closing', 'is-dragging');
    dialog.style.removeProperty('--details-drag');
    if (dialog.open) dialog.close();
    dialog.hidden = true;
    unlockBackgroundScroll();
    if (restoreFocus) {
      const target = view.returnFocus.isConnected ? view.returnFocus : view.row.querySelector('.message-details-toggle');
      target?.focus({ preventScroll: true });
    }
  }

  function closeDetails() {
    const view = openView;
    if (!view || view.closing) return;
    cancelSwipe();
    view.closing = true;
    view.toggle.setAttribute('aria-expanded', 'false');
    dialog.classList.remove('is-open');
    dialog.classList.add('is-closing');
    getComputedStyle(surface).transform;
    const animations = surface.getAnimations();
    if (animations.length) Promise.allSettled(animations.map(animation => animation.finished)).then(() => finishClose(view));
    else finishClose(view);
  }

  function startSwipe(event) {
    suppressClick = null;
    if (event.pointerType !== 'touch' || !matchMedia('(max-width: 768px)').matches) return;
    if (!event.isPrimary) { cancelSwipe(); return; }
    if (activeSwipe || event.button !== 0 || hasSelectedText()) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest(EXCLUDED_TARGET)) return;
    const closing = Boolean(openView && !openView.closing && surface.contains(target));
    const messageText = target.closest('.message-text');
    const row = closing ? openView.row : messageText?.closest('.message-details-swipeable');
    if (!row || (openView && !closing) || (!closing && getComputedStyle(target).userSelect === 'none')) return;
    const touchTarget = closing ? surface : messageText;
    const swipe = { row, touchTarget, id: event.pointerId, x: event.clientX, y: event.clientY,
      start: event.timeStamp, closing, claimed: false, dx: 0, dy: 0 };
    activeSwipe = swipe;
    touchTarget.addEventListener('touchmove', preventOwnedTouchMove, { passive: false });
  }

  function preventOwnedTouchMove(event) {
    if (!activeSwipe) return;
    if (event.touches.length !== 1) { cancelSwipe(); return; }
    if (activeSwipe.claimed && event.cancelable) event.preventDefault();
  }

  function previewDetails(row) {
    renderPanel(scrollPanel, messages.get(row));
    dialog.classList.add('is-preview');
    dialog.setAttribute('aria-hidden', 'true');
    dialog.inert = true;
    dialog.hidden = false;
    updateViewport();
  }

  function moveSwipe(event) {
    const swipe = activeSwipe;
    if (!swipe || swipe.id !== event.pointerId) return;
    if (!swipe.row.isConnected || hasSelectedText()) { cancelSwipe(); return; }
    swipe.dx = event.clientX - swipe.x;
    swipe.dy = event.clientY - swipe.y;
    if (!swipe.claimed) {
      if (event.timeStamp - swipe.start >= LONG_PRESS_MS) { cancelSwipe(); return; }
      const x = Math.abs(swipe.dx);
      const y = Math.abs(swipe.dy);
      if (Math.max(x, y) < SWIPE_LOCK_DISTANCE) return;
      if (x < y * SWIPE_DOMINANCE || (swipe.closing ? swipe.dx >= 0 : swipe.dx <= 0)) { cancelSwipe(); return; }
      swipe.claimed = true;
      if (swipe.closing) dialog.classList.add('is-dragging');
      else {
        swipe.row.classList.add('message-details-dragging');
        previewDetails(swipe.row);
      }
    }
    if (event.cancelable) event.preventDefault();
    const offset = Math.max(0, swipe.closing ? -swipe.dx : swipe.dx);
    dialog.style.setProperty('--details-drag', offset + 'px');
    if (!swipe.closing) swipe.row.style.setProperty('--details-swipe-x', Math.min(120, offset) + 'px');
  }

  function clearSwipe(swipe) {
    activeSwipe = null;
    swipe.touchTarget.removeEventListener('touchmove', preventOwnedTouchMove);
    swipe.row.classList.remove('message-details-dragging');
    swipe.row.style.removeProperty('--details-swipe-x');
    dialog.classList.remove('is-dragging');
  }

  function cancelSwipe() {
    if (!activeSwipe) return;
    clearSwipe(activeSwipe);
    dialog.style.removeProperty('--details-drag');
    if (dialog.classList.contains('is-preview')) {
      dialog.classList.remove('is-preview');
      dialog.hidden = true;
    }
  }

  function cancelMatchingSwipe(event) {
    if (activeSwipe?.id === event.pointerId) cancelSwipe();
  }

  function endSwipe(event) {
    const swipe = activeSwipe;
    if (!swipe || swipe.id !== event.pointerId) return;
    const x = swipe.closing ? -swipe.dx : swipe.dx;
    if (!swipe.claimed || hasSelectedText() || x < SWIPE_COMMIT_DISTANCE || x < Math.abs(swipe.dy) * SWIPE_DOMINANCE) {
      cancelSwipe();
      return;
    }
    if (event.cancelable) event.preventDefault();
    suppressClick = { x: event.clientX, y: event.clientY, until: performance.now() + 400 };
    clearSwipe(swipe);
    if (swipe.closing) {
      // Preserve the last dragged position until the closing transition starts.
      closeDetails();
    } else {
      const toggle = swipe.row.querySelector('.message-details-toggle');
      if (toggle) showDetails(swipe.row, toggle);
    }
  }

  function decorate(messageElement, message) {
    if (!messageElement || !message || !['user', 'assistant'].includes(message.role)) return messageElement;
    const meta = messageElement.querySelector('.message-content :is(.message-meta, .user-message-meta)');
    if (!meta) return messageElement;
    if (!dialog) createDialog();
    messages.set(messageElement, message);
    messageElement.classList.add('message-details-swipeable');
    let toggle = meta.querySelector('.message-details-toggle');
    if (!toggle) {
      toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'action-btn message-details-toggle';
      toggle.setAttribute('aria-controls', dialog.id);
      toggle.setAttribute('aria-haspopup', 'dialog');
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('viewBox', '0 0 24 24');
      icon.setAttribute('width', '18');
      icon.setAttribute('height', '18');
      icon.setAttribute('aria-hidden', 'true');
      const outline = document.createElementNS(icon.namespaceURI, 'path');
      outline.setAttribute('d', 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 11v5m0-9v.4');
      outline.setAttribute('fill', 'none');
      outline.setAttribute('stroke', 'currentColor');
      outline.setAttribute('stroke-width', '1.8');
      outline.setAttribute('stroke-linecap', 'round');
      icon.appendChild(outline);
      toggle.appendChild(icon);
      toggle.addEventListener('click', event => {
        event.stopPropagation();
        if (openView?.row === messageElement && !openView.closing) closeDetails();
        else showDetails(messageElement, toggle);
      });
      meta.insertBefore(toggle, meta.querySelector('.message-more'));
    }
    toggle.title = text('message-detail-toggle', isChinese() ? '查看消息详情' : 'View message details');
    toggle.setAttribute('aria-label', toggle.title);
    const viewing = openView?.row === messageElement && !openView.closing;
    toggle.setAttribute('aria-expanded', String(viewing));
    if (viewing) {
      openView.toggle = toggle;
      renderPanel(scrollPanel, message);
    }
    return messageElement;
  }


  function syncHint({ container, userId } = {}) {
    currentUserId = String(userId || '').trim();
    container?.querySelectorAll('.message-details-hint').forEach((node) => node.remove());
    if (!container || !currentUserId || hintSeen() || !matchMedia('(pointer: coarse)').matches) return;
    const target = container.querySelector('.message.assistant') || container.querySelector('.message');
    const content = target?.querySelector('.message-content');
    if (!content) return;

    const hint = document.createElement('div');
    hint.className = 'message-details-hint';
    const copy = document.createElement('span');
    copy.textContent = text('message-detail-hint', isChinese()
      ? '右滑消息，查看模型和时间等详情'
      : 'Swipe right for model, time and more');
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'message-details-hint-dismiss';
    dismiss.textContent = text('message-detail-hint-dismiss', isChinese() ? '知道了' : 'Got it');
    dismiss.addEventListener('click', closeHint);
    hint.append(copy, dismiss);
    content.prepend(hint);
  }

  window.RAIMessageDetails = Object.freeze({ decorate, syncHint, refresh: decorate });
})();
