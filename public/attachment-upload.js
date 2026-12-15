// HEIC/HEIF 在多数模型网关与浏览器里都无法直接识别：在浏览器能解码时先转成 JPEG。
const UI_HEIC_IMAGE_EXTENSIONS = new Set(['heic', 'heif']);
const UI_IMAGE_MAX_DIMENSION = 2048;
const UI_IMAGE_JPEG_QUALITY = 0.9;
const UI_IMAGE_RECOMPRESS_MIN_BYTES = 3 * 1024 * 1024;
const UPLOAD_STALL_TIMEOUT_MS = 45 * 1000;
const UPLOAD_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const UPLOAD_MAX_ATTEMPTS = 3;

function replaceUploadFileExtension(fileName, extension) {
  const name = String(fileName || '').trim() || 'image';
  const base = name.replace(/\.[^./\\]+$/, '') || 'image';
  return `${base}.${extension}`;
}

function loadDecodableImage(blob) {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(blob);
    const image = new Image();
    const cleanup = () => URL.revokeObjectURL(objectUrl);
    image.addEventListener('load', () => {
      cleanup();
      resolve(image);
    }, { once: true });
    image.addEventListener('error', () => {
      cleanup();
      reject(new Error('image_decode_failed'));
    }, { once: true });
    image.src = objectUrl;
  });
}

function canvasToBlobAsync(canvas, mimeType, quality) {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== 'function') {
      resolve(null);
      return;
    }
    canvas.toBlob((blob) => resolve(blob || null), mimeType, quality);
  });
}

/**
 * 把 HEIC/HEIF（以及过大的图片）在本地转成 JPEG，避免：
 * 1. 模型网关不支持 HEIC 导致回答报错；
 * 2. 几十 MB 的原图在移动网络上传时卡在 99% 后被服务器/网关拒绝。
 * 浏览器无法解码时保持原文件，交给服务端与用户自行处理。
 */
async function prepareImageFileForUpload(file) {
  const extension = getUiUploadExtension(file);
  const isHeic = UI_HEIC_IMAGE_EXTENSIONS.has(extension);
  const oversized = Number(file.size || 0) > UI_IMAGE_RECOMPRESS_MIN_BYTES;
  if (!isHeic && !oversized) return { file, converted: false, decodeFailed: false };

  let image = null;
  try {
    image = await loadDecodableImage(file);
  } catch (error) {
    return { file, converted: false, decodeFailed: true };
  }

  const sourceWidth = Number(image.naturalWidth || image.width || 0);
  const sourceHeight = Number(image.naturalHeight || image.height || 0);
  if (sourceWidth <= 0 || sourceHeight <= 0) {
    return { file, converted: false, decodeFailed: true };
  }

  const longestSide = Math.max(sourceWidth, sourceHeight);
  const needsResize = longestSide > UI_IMAGE_MAX_DIMENSION;
  if (!isHeic && !needsResize) return { file, converted: false, decodeFailed: false };

  const scale = needsResize ? UI_IMAGE_MAX_DIMENSION / longestSide : 1;
  const targetWidth = Math.max(1, Math.round(sourceWidth * scale));
  const targetHeight = Math.max(1, Math.round(sourceHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const context = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
  if (!context) return { file, converted: false, decodeFailed: false };

  context.drawImage(image, 0, 0, targetWidth, targetHeight);
  const blob = await canvasToBlobAsync(canvas, 'image/jpeg', UI_IMAGE_JPEG_QUALITY);
  if (!blob || !blob.size) return { file, converted: false, decodeFailed: false };
  // 转码后反而更大时保留原图；HEIC/HEIF 例外，必须换成 JPEG 才能被模型识别。
  if (!isHeic && blob.size >= Number(file.size || 0)) {
    return { file, converted: false, decodeFailed: false };
  }

  const convertedFile = new File(
    [blob],
    replaceUploadFileExtension(file.name, 'jpg'),
    { type: 'image/jpeg', lastModified: Date.now() }
  );
  return { file: convertedFile, converted: true, decodeFailed: false };
}

let uploadProgressGeneration = 0;
let uploadProgressHideTimer = null;

function ensureUploadProgressElement({ attachToComposer = true } = {}) {
  let progress = document.getElementById('uploadProgress');
  if (!progress) {
    progress = document.createElement('div');
    progress.id = 'uploadProgress';
    progress.className = 'upload-progress';
    progress.setAttribute('role', 'status');
    progress.setAttribute('aria-live', 'polite');
    progress.innerHTML = `
      <div class="upload-progress-copy">
        <strong class="upload-progress-name"></strong>
        <span class="upload-progress-detail"></span>
      </div>
      <div class="upload-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
        <span class="upload-progress-bar"></span>
      </div>
    `;
  }

  const fileLibraryStatus = document.getElementById('fileLibraryStatus');
  const inputContainer = document.getElementById('inputContainer');
  const inputRow = inputContainer?.querySelector('.input-row');
  if (!attachToComposer && fileLibraryStatus?.parentNode) {
    fileLibraryStatus.parentNode.insertBefore(progress, fileLibraryStatus);
  } else if (inputContainer && inputRow) {
    inputContainer.insertBefore(progress, inputRow);
  }
  return progress;
}

function uploadProgressStateLabel(state) {
  const isZh = isChineseLanguage(appState.language);
  const labels = {
    preparing: isZh ? '准备上传' : 'Preparing',
    uploading: isZh ? '正在上传' : 'Uploading',
    processing: isZh ? '服务器处理中' : 'Processing',
    completed: isZh ? '上传完成' : 'Upload complete',
    failed: isZh ? '上传失败' : 'Upload failed'
  };
  return labels[state] || labels.uploading;
}

function renderUploadProgress({ generation, fileName, state, loaded = 0, total = 0, attachToComposer = true }) {
  if (generation !== uploadProgressGeneration) return;
  const progress = ensureUploadProgressElement({ attachToComposer });
  const safeTotal = Math.max(0, Number(total || 0));
  const safeLoaded = Math.min(safeTotal || Number.MAX_SAFE_INTEGER, Math.max(0, Number(loaded || 0)));
  const percent = state === 'completed'
    ? 100
    : (safeTotal > 0 ? Math.min(99, Math.round((safeLoaded / safeTotal) * 100)) : 0);
  const name = progress.querySelector('.upload-progress-name');
  const detail = progress.querySelector('.upload-progress-detail');
  const track = progress.querySelector('.upload-progress-track');
  const bar = progress.querySelector('.upload-progress-bar');
  if (name) {
    name.textContent = String(fileName || '');
    name.title = String(fileName || '');
  }
  if (detail) {
    const byteText = safeTotal > 0 ? `${formatFileSize(safeLoaded)} / ${formatFileSize(safeTotal)}` : formatFileSize(safeLoaded);
    detail.textContent = `${uploadProgressStateLabel(state)} · ${percent}% · ${byteText}`;
  }
  if (track) {
    track.setAttribute('aria-valuenow', String(percent));
    track.setAttribute('aria-label', `${uploadProgressStateLabel(state)} ${percent}%`);
  }
  if (bar) bar.style.width = `${percent}%`;
  progress.dataset.state = state;
  progress.hidden = false;
}

function scheduleUploadProgressHide(generation, delay = 2600) {
  if (uploadProgressHideTimer) clearTimeout(uploadProgressHideTimer);
  uploadProgressHideTimer = window.setTimeout(() => {
    if (generation !== uploadProgressGeneration) return;
    const progress = document.getElementById('uploadProgress');
    if (progress) progress.hidden = true;
    uploadProgressHideTimer = null;
  }, delay);
}

async function createUploadSession(file, context) {
  const response = await fetch(`${API_BASE}/uploads/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${context.token}`,
      'Content-Type': 'application/json'
    },
    cache: 'no-store',
    body: JSON.stringify({
      fileName: file.name,
      size: Number(file.size || 0),
      mimeType: file.type || 'application/octet-stream'
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.success || !/^upl_[a-f0-9]{32}$/.test(String(data.uploadId || ''))) {
    const error = new Error(data.error || (isChineseLanguage(appState.language) ? '无法创建上传任务' : 'Could not create upload'));
    error.code = data.code;
    throw error;
  }
  return data;
}

async function uploadFileWithProgress(file, session, context, onProgress, onProcessing) {
  if (requiresFip() && !await fipReady()) throw new Error('FIP verification required');
  if (!isUserAuthContextCurrent(context)) throw new DOMException('Upload account context changed', 'AbortError');
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const formData = new FormData();
    let settled = false;
    let bodyCompleted = false;
    let stalled = false;
    let lastProgressAt = Date.now();
    const stallTimer = window.setInterval(() => {
      if (settled || bodyCompleted) return;
      if (Date.now() - lastProgressAt <= UPLOAD_STALL_TIMEOUT_MS) return;
      stalled = true;
      try {
        xhr.abort();
      } catch (error) {
        /* ignore */
      }
    }, 5000);
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      window.clearInterval(stallTimer);
      callback(value);
    };

    formData.append('file', file);
    xhr.open('POST', `${API_BASE}/upload`);
    xhr.timeout = UPLOAD_REQUEST_TIMEOUT_MS;
    xhr.setRequestHeader('Authorization', `Bearer ${context.token}`);
    xhr.setRequestHeader('X-RAI-Upload-ID', session.uploadId);
    xhr.upload.addEventListener('progress', (event) => {
      if (!event.lengthComputable) return;
      lastProgressAt = Date.now();
      const uploadedFileBytes = file.size > 0
        ? Math.round(file.size * Math.min(1, event.loaded / event.total))
        : 0;
      onProgress(uploadedFileBytes, Number(file.size || 0));
    });
    xhr.upload.addEventListener('load', () => {
      bodyCompleted = true;
      onProcessing(Number(file.size || 0));
    });
    xhr.addEventListener('load', () => {
      let data = null;
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch (error) {
        data = null;
      }
      if (xhr.status < 200 || xhr.status >= 300 || !data?.success || data.status !== 'completed') {
        const uploadError = new Error(data?.error || data?.message || (isChineseLanguage(appState.language) ? '文件上传失败' : 'File upload failed'));
        uploadError.status = xhr.status;
        uploadError.code = data?.code;
        finish(reject, uploadError);
        return;
      }
      finish(resolve, data);
    });
    xhr.addEventListener('error', () => {
      const networkError = new Error(isChineseLanguage(appState.language) ? '上传连接中断' : 'Upload connection interrupted');
      networkError.retryable = true;
      finish(reject, networkError);
    });
    xhr.addEventListener('timeout', () => {
      const timeoutError = new Error(isChineseLanguage(appState.language) ? '上传超时' : 'Upload timed out');
      timeoutError.retryable = true;
      finish(reject, timeoutError);
    });
    xhr.addEventListener('abort', () => {
      if (stalled) {
        const stallError = new Error(isChineseLanguage(appState.language) ? '上传长时间无进度，已自动重试' : 'Upload stalled, retrying automatically');
        stallError.name = 'UploadStallError';
        stallError.retryable = true;
        finish(reject, stallError);
        return;
      }
      const abortError = new Error('Upload aborted');
      abortError.name = 'AbortError';
      finish(reject, abortError);
    });
    xhr.send(formData);
  });
}

function isRetryableUploadError(error) {
  if (!error) return false;
  if (error.name === 'AbortError') return false;
  if (error.retryable === true) return true;
  const status = Number(error.status || 0);
  return !status || status >= 500;
}

// 独立的文件处理函数（供拖拽上传复用）
async function uploadAttachment(file, options = {}) {
  if (Array.from(String(file?.name || '')).length > 255) {
    alert(isChineseLanguage(appState.language)
      ? '文件名过长，无法上传。请先将文件重命名为 255 个字符以内的简短名称，再重新上传。'
      : 'The filename is too long to upload. Rename the file to a shorter name (up to 255 characters), then upload it again.');
    return false;
  }
  const attachToComposer = options.attachToComposer !== false;
  const composerGeneration = options.composerGeneration ?? attachmentComposerGeneration;
  const context = captureUserAuthContext();
  if (!isUiAllowedUploadFile(file)) {
    showUiUploadRejected(file);
    return false;
  }

  const maxSize = 50 * 1024 * 1024; // 50MB
  const maxOfficeSize = 20 * 1024 * 1024;
  const maxAudioUnderstandingSize = 20 * 1024 * 1024;
  if (UI_OFFICE_UPLOAD_EXTENSIONS.has(getUiUploadExtension(file)) && file.size > maxOfficeSize) {
    showToast(isChineseLanguage(appState.language) ? 'Office 文档不能超过20MB' : 'Office documents cannot exceed 20MB');
    return false;
  }
  if ((UI_AUDIO_UPLOAD_EXTENSIONS.has(getUiUploadExtension(file)) || file.type?.startsWith('audio/'))
      && (!file.size || file.size > maxAudioUnderstandingSize)) {
    showToast(i18nText('audio-size'));
    return false;
  }

  const fileType = file.type;
  const fileName = file.name.toLowerCase();
  let attachmentType = 'document';

  // 更精确的类型检测
  if (fileType.startsWith('image/') || /\.(jpg|jpeg|png|gif|webp|bmp|ico|tiff|heic|heif)$/i.test(fileName)) {
    attachmentType = 'image';
  } else if (fileType.startsWith('video/') || /\.(mp4|webm|mkv|flv|wmv|avi|mov|m4v)$/i.test(fileName)) {
    attachmentType = 'video';
  } else if (fileType.startsWith('audio/') || /\.(mp3|wav|m4a|ogg|flac|aac|wma|opus)$/i.test(fileName)) {
    attachmentType = 'audio';
  } else if (/\.(txt|md|json|xml|csv|log|yaml|yml|ini|conf)$/i.test(fileName) || fileType === 'text/plain' || fileType === 'application/json') {
    attachmentType = 'text';
  } else if (/\.(js|ts|jsx|tsx|py|java|c|cpp|h|hpp|css|scss|less|html|vue|svelte|swift|kt|go|rs|rb|php|sh|bash|zsh|sql)$/i.test(fileName)) {
    attachmentType = 'code';
  } else if (/\.csv$/i.test(fileName) || fileType === 'text/csv') {
    attachmentType = 'document';
  }

  // HEIC/HEIF 与超大图片先本地转码，避免上传卡死与模型网关拒绝。
  let uploadFile = file;
  if (attachmentType === 'image') {
    const needsImagePrep = UI_HEIC_IMAGE_EXTENSIONS.has(getUiUploadExtension(file))
      || Number(file.size || 0) > UI_IMAGE_RECOMPRESS_MIN_BYTES;
    if (needsImagePrep) {
      showToast(isChineseLanguage(appState.language) ? '正在压缩图片…' : 'Compressing image…');
    }
    try {
      const prepared = await prepareImageFileForUpload(file);
      uploadFile = prepared.file;
      if (prepared.decodeFailed && UI_HEIC_IMAGE_EXTENSIONS.has(getUiUploadExtension(file))) {
        showToast(isChineseLanguage(appState.language)
          ? '当前浏览器无法转换 HEIC，已按原格式上传，部分模型可能无法识别'
          : 'This browser cannot convert HEIC; uploading the original file, some models may not read it');
      }
    } catch (prepareError) {
      uploadFile = file;
    }
  }

  if (uploadFile.size > maxSize) {
    alert(isChineseLanguage(appState.language) ? '文件大小不能超过50MB' : 'File size cannot exceed 50MB');
    return false;
  }

  // 图片/视频/音频：保留本地缩略图用于预览，但聊天请求不再塞大 Base64
  // 所有附件统一走 /api/upload，用元数据模式传给后端解析
  let localThumbnail = null;
  if (attachmentType === 'image' && attachToComposer) {
    localThumbnail = URL.createObjectURL(uploadFile);
  }

  if (!isUserAuthContextCurrent(context)) {
    if (localThumbnail) URL.revokeObjectURL(localThumbnail);
    showToast(isChineseLanguage(appState.language) ? '登录状态已变化，请重试' : 'Your session changed; please try again');
    return false;
  }
  const generation = ++uploadProgressGeneration;
  if (uploadProgressHideTimer) {
    clearTimeout(uploadProgressHideTimer);
    uploadProgressHideTimer = null;
  }
  renderUploadProgress({
    generation,
    fileName: uploadFile.name,
    state: 'preparing',
    loaded: 0,
    total: uploadFile.size,
    attachToComposer
  });

  const runUploadWithRetry = async () => {
    let lastError = null;
    for (let attempt = 1; attempt <= UPLOAD_MAX_ATTEMPTS; attempt += 1) {
      if (!isUserAuthContextCurrent(context)) {
        const contextError = new Error('Upload account context changed');
        contextError.name = 'AbortError';
        throw contextError;
      }
      try {
        const session = await createUploadSession(uploadFile, context);
        renderUploadProgress({ generation, fileName: uploadFile.name, state: 'uploading', loaded: 0, total: uploadFile.size, attachToComposer });
        return await uploadFileWithProgress(
          uploadFile,
          session,
          context,
          (loaded, total) => renderUploadProgress({ generation, fileName: uploadFile.name, state: 'uploading', loaded, total, attachToComposer }),
          (total) => renderUploadProgress({ generation, fileName: uploadFile.name, state: 'processing', loaded: total, total, attachToComposer })
        );
      } catch (error) {
        lastError = error;
        if (error?.name === 'AbortError') throw error;
        if (attempt >= UPLOAD_MAX_ATTEMPTS || !isRetryableUploadError(error)) throw error;
        console.warn(' 上传中断，自动重试:', {
          attempt,
          errorName: String(error?.name || 'Error').slice(0, 80)
        });
        renderUploadProgress({ generation, fileName: uploadFile.name, state: 'uploading', loaded: 0, total: uploadFile.size, attachToComposer });
        await new Promise((resolve) => window.setTimeout(resolve, 700 * attempt));
      }
    }
    throw lastError || new Error('Upload failed');
  };

  const uploadTask = runUploadWithRetry();

  try {
    const data = await uploadTask;
    if (!isUserAuthContextCurrent(context)) {
      const contextError = new Error('Upload account context changed');
      contextError.name = 'AbortError';
      throw contextError;
    }
    if (attachToComposer && (composerGeneration !== attachmentComposerGeneration || currentAttachments.length >= UI_MAX_CHAT_ATTACHMENTS)) {
      if (localThumbnail) URL.revokeObjectURL(localThumbnail);
      if (composerGeneration === attachmentComposerGeneration) showAttachmentLimit();
      return false;
    }
    if (attachmentType === 'audio' && !data.file?.filename && !data.file?.filePath) {
      throw new Error(i18nText('audio-unsent'));
    }
    const uploadedAttachment = {
      type: attachmentType,
      fileName: uploadFile.name,
      originalName: uploadFile.name,
      mimeType: uploadFile.type,
      size: uploadFile.size,
      fileId: data.file?.filename || null,
      filePath: data.file?.filePath || null,
      // 图片保留本地缩略图用于预览（不发送到服务器）
      localThumbnail: localThumbnail
    };
    console.log(' 文件已上传', {
      attachmentType,
      filenameLength: String(uploadFile.name || '').length,
      bytes: Number(uploadFile.size) || 0
    });
    if (attachToComposer) {
      if (composerGeneration === attachmentComposerGeneration) {
        window.RaiWebSkills?.noteDraftChange?.();
        currentAttachments.push(uploadedAttachment);
        updateAttachmentUI();
        updateNewChatModeSettingsUI();
      } else if (localThumbnail) {
        // 更新的上传已经开始，旧任务不要覆盖最新的附件预览。
        URL.revokeObjectURL(localThumbnail);
      }
    } else if (localThumbnail) {
      URL.revokeObjectURL(localThumbnail);
    }
    renderUploadProgress({ generation, fileName: uploadFile.name, state: 'completed', loaded: uploadFile.size, total: uploadFile.size, attachToComposer });
    scheduleUploadProgressHide(generation);
    return true;
  } catch (error) {
    renderUploadProgress({ generation, fileName: uploadFile.name, state: 'failed', loaded: 0, total: uploadFile.size, attachToComposer });
    scheduleUploadProgressHide(generation, 4800);
    if (error?.name === 'AbortError') {
      if (localThumbnail) URL.revokeObjectURL(localThumbnail);
      return false;
    }
    console.error(' 文件上传失败:', {
      errorName: String(error?.name || 'Error').slice(0, 80),
      status: Number(error?.status || 0) || undefined,
      messageLength: String(error?.message || '').length
    });
    if (localThumbnail) URL.revokeObjectURL(localThumbnail);
    const fallback = isChineseLanguage(appState.language) ? '文件上传失败' : 'File upload failed';
    const filenameProblem = error?.code === 'FILE_NAME_TOO_LONG'
      || /ENAMETOOLONG|file.?name.{0,15}too long|文件名.{0,10}过长/i.test(String(error?.message || ''));
    alert(filenameProblem
      ? (isChineseLanguage(appState.language) ? '文件名过长，无法上传。请先给文件改一个简短名称，再重新上传。'
        : 'The filename is too long to upload. Rename the file to a shorter name and try again.')
      : (error?.message || fallback));
    return false;
  }
}
