// ==================== Mermaid 全屏模态框系统 ====================
let mermaidFullscreenState = {
  isOpen: false,
  scale: 1,
  translateX: 0,
  translateY: 0,
  isDragging: false,
  startX: 0,
  startY: 0,
  lastScale: 1,
  lastTranslateX: 0,
  lastTranslateY: 0,
  showCode: false,
  currentCode: '',
  containerId: null
};

// 创建全屏模态框 DOM
function createMermaidFullscreenModal() {
  if (document.getElementById('mermaidFullscreenModal')) return;

  const modal = document.createElement('div');
  modal.id = 'mermaidFullscreenModal';
  modal.className = 'mermaid-fullscreen-modal';
  modal.innerHTML = `
        <div class="mermaid-fullscreen-toolbar">
          <div class="mermaid-fullscreen-toolbar-left">
            <button class="mermaid-fullscreen-btn" id="mermaidViewCodeBtn" data-i18n-title="mermaid-view-code" title="${i18nText('mermaid-view-code', 'View code')}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M16 18l6-6-6-6M8 6l-6 6 6 6"/>
              </svg>
            </button>
            <button class="mermaid-fullscreen-btn" id="mermaidCopyBtn" data-i18n-title="mermaid-copy-code" title="${i18nText('mermaid-copy-code', 'Copy code')}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="9" y="9" width="13" height="13" rx="2"/>
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
              </svg>
            </button>
            <button class="mermaid-fullscreen-btn" id="mermaidDownloadBtn" data-i18n-title="mermaid-download-svg" title="${i18nText('mermaid-download-svg', 'Download SVG')}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                <polyline points="7 10 12 15 17 10"/>
                <line x1="12" y1="15" x2="12" y2="3"/>
              </svg>
            </button>
          </div>
          <div class="mermaid-fullscreen-toolbar-center">
            <button class="mermaid-fullscreen-btn" id="mermaidZoomOutBtn" data-i18n-title="canvas-zoom-out" title="${i18nText('canvas-zoom-out', 'Zoom out')}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3">
                <line x1="5" y1="12" x2="19" y2="12"/>
              </svg>
            </button>
            <span class="mermaid-fullscreen-zoom-level" id="mermaidZoomLevel">100%</span>
            <button class="mermaid-fullscreen-btn" id="mermaidZoomInBtn" data-i18n-title="canvas-zoom-in" title="${i18nText('canvas-zoom-in', 'Zoom in')}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3">
                <line x1="12" y1="5" x2="12" y2="19"/>
                <line x1="5" y1="12" x2="19" y2="12"/>
              </svg>
            </button>
            <button class="mermaid-fullscreen-btn" id="mermaidResetBtn" data-i18n-title="canvas-reset-view" title="${i18nText('canvas-reset-view', 'Reset view')}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>
              </svg>
            </button>
          </div>
          <div class="mermaid-fullscreen-toolbar-right">
            <button class="mermaid-fullscreen-btn" id="mermaidCloseBtn" data-i18n-title="mermaid-close" title="${i18nText('mermaid-close', 'Close (Esc)')}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18"/>
                <line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
            </button>
          </div>
        </div>
        <div class="mermaid-fullscreen-content" id="mermaidFullscreenContent">
          <div class="mermaid-fullscreen-wrapper" id="mermaidFullscreenWrapper"></div>
          <div class="mermaid-fullscreen-code" id="mermaidFullscreenCode">
            <pre id="mermaidCodeContent"></pre>
          </div>
        </div>
      `;
  document.body.appendChild(modal);

  // 绑定事件
  bindMermaidFullscreenEvents();
}

// 绑定全屏模态框事件
function bindMermaidFullscreenEvents() {
  const modal = document.getElementById('mermaidFullscreenModal');
  const content = document.getElementById('mermaidFullscreenContent');
  const wrapper = document.getElementById('mermaidFullscreenWrapper');

  // 关闭按钮
  document.getElementById('mermaidCloseBtn').addEventListener('click', closeMermaidFullscreen);

  // 查看代码
  document.getElementById('mermaidViewCodeBtn').addEventListener('click', toggleMermaidCodeView);

  // 复制代码
  document.getElementById('mermaidCopyBtn').addEventListener('click', () => {
    navigator.clipboard.writeText('```mermaid\n' + mermaidFullscreenState.currentCode + '\n```');
    console.log(' Mermaid 代码已复制');
  });

  // 下载
  document.getElementById('mermaidDownloadBtn').addEventListener('click', () => {
    const svg = wrapper.querySelector('svg');
    if (!svg) return;
    const svgData = new XMLSerializer().serializeToString(svg);
    const blob = new Blob([svgData], { type: 'image/svg+xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'mermaid-chart.svg';
    a.click();
    URL.revokeObjectURL(url);
  });

  // 缩放按钮
  document.getElementById('mermaidZoomInBtn').addEventListener('click', () => zoomMermaid(0.2));
  document.getElementById('mermaidZoomOutBtn').addEventListener('click', () => zoomMermaid(-0.2));
  document.getElementById('mermaidResetBtn').addEventListener('click', resetMermaidView);

  // 鼠标拖拽
  wrapper.addEventListener('mousedown', startDrag);
  document.addEventListener('mousemove', onDrag);
  document.addEventListener('mouseup', endDrag);

  // 鼠标滚轮缩放（全屏模式下直接滚轮缩放，无需Ctrl）
  // 触摸板双指滑动拖拽（通过 wheel 事件的 deltaX/deltaY 实现）
  content.addEventListener('wheel', (e) => {
    e.preventDefault();

    // 判断是否为缩放操作：Ctrl+滚轮 或 触摸板双指捶合（ctrlKey会自动为true）
    if (e.ctrlKey || e.metaKey) {
      // 缩放
      const delta = e.deltaY > 0 ? -0.1 : 0.1;
      zoomMermaid(delta, e.clientX, e.clientY);
    } else {
      // 触摸板双指滑动 或 鼠标滚轮滚动 -> 平移图表
      mermaidFullscreenState.translateX -= e.deltaX;
      mermaidFullscreenState.translateY -= e.deltaY;
      updateMermaidTransform();
    }
  }, { passive: false });

  // 触摸事件
  let touchStartDistance = 0;
  let touchStartScale = 1;
  let touchStartX = 0;
  let touchStartY = 0;

  wrapper.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) {
      // 双指缩放
      touchStartDistance = getTouchDistance(e.touches);
      touchStartScale = mermaidFullscreenState.scale;
    } else if (e.touches.length === 1) {
      // 单指拖拽
      touchStartX = e.touches[0].clientX - mermaidFullscreenState.translateX;
      touchStartY = e.touches[0].clientY - mermaidFullscreenState.translateY;
      wrapper.classList.add('dragging');
    }
  });

  wrapper.addEventListener('touchmove', (e) => {
    if (e.touches.length === 2) {
      // 双指缩放
      e.preventDefault();
      const currentDistance = getTouchDistance(e.touches);
      const scaleDelta = currentDistance / touchStartDistance;
      mermaidFullscreenState.scale = Math.min(5, Math.max(0.2, touchStartScale * scaleDelta));
      updateMermaidTransform();
    } else if (e.touches.length === 1 && wrapper.classList.contains('dragging')) {
      // 单指拖拽
      e.preventDefault();
      mermaidFullscreenState.translateX = e.touches[0].clientX - touchStartX;
      mermaidFullscreenState.translateY = e.touches[0].clientY - touchStartY;
      updateMermaidTransform();
    }
  }, { passive: false });

  wrapper.addEventListener('touchend', () => {
    wrapper.classList.remove('dragging');
  });

  // ESC 关闭
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && mermaidFullscreenState.isOpen) {
      closeMermaidFullscreen();
    }
  });
}

// 开始拖拽 (鼠标)
function startDrag(e) {
  if (e.button !== 0) return;
  mermaidFullscreenState.isDragging = true;
  mermaidFullscreenState.startX = e.clientX - mermaidFullscreenState.translateX;
  mermaidFullscreenState.startY = e.clientY - mermaidFullscreenState.translateY;
  document.getElementById('mermaidFullscreenWrapper').classList.add('dragging');
}

// 拖拽中
function onDrag(e) {
  if (!mermaidFullscreenState.isDragging) return;
  mermaidFullscreenState.translateX = e.clientX - mermaidFullscreenState.startX;
  mermaidFullscreenState.translateY = e.clientY - mermaidFullscreenState.startY;
  updateMermaidTransform();
}

// 结束拖拽
function endDrag() {
  mermaidFullscreenState.isDragging = false;
  const wrapper = document.getElementById('mermaidFullscreenWrapper');
  if (wrapper) wrapper.classList.remove('dragging');
}

// 计算触摸距离
function getTouchDistance(touches) {
  const dx = touches[0].clientX - touches[1].clientX;
  const dy = touches[0].clientY - touches[1].clientY;
  return Math.sqrt(dx * dx + dy * dy);
}

// 缩放
function zoomMermaid(delta, centerX, centerY) {
  const oldScale = mermaidFullscreenState.scale;
  mermaidFullscreenState.scale = Math.min(5, Math.max(0.2, oldScale + delta));

  // 如果提供了中心点，调整位移以围绕中心点缩放
  if (centerX !== undefined && centerY !== undefined) {
    const content = document.getElementById('mermaidFullscreenContent');
    const rect = content.getBoundingClientRect();
    const x = centerX - rect.left - rect.width / 2;
    const y = centerY - rect.top - rect.height / 2;
    const scaleDelta = mermaidFullscreenState.scale - oldScale;
    mermaidFullscreenState.translateX -= x * scaleDelta / oldScale;
    mermaidFullscreenState.translateY -= y * scaleDelta / oldScale;
  }

  updateMermaidTransform();
}

// 重置视图
function resetMermaidView() {
  mermaidFullscreenState.scale = 1;
  mermaidFullscreenState.translateX = 0;
  mermaidFullscreenState.translateY = 0;
  updateMermaidTransform();
}

// 更新变换
function updateMermaidTransform() {
  const wrapper = document.getElementById('mermaidFullscreenWrapper');
  if (!wrapper) return;
  wrapper.style.transform = `translate(${mermaidFullscreenState.translateX}px, ${mermaidFullscreenState.translateY}px) scale(${mermaidFullscreenState.scale})`;
  document.getElementById('mermaidZoomLevel').textContent = Math.round(mermaidFullscreenState.scale * 100) + '%';
}

// 切换代码视图
function toggleMermaidCodeView() {
  mermaidFullscreenState.showCode = !mermaidFullscreenState.showCode;
  const codePanel = document.getElementById('mermaidFullscreenCode');
  const wrapper = document.getElementById('mermaidFullscreenWrapper');
  const btn = document.getElementById('mermaidViewCodeBtn');

  if (mermaidFullscreenState.showCode) {
    codePanel.classList.add('active');
    wrapper.style.display = 'none';
    btn.style.background = 'rgba(255, 255, 255, 0.3)';
  } else {
    codePanel.classList.remove('active');
    wrapper.style.display = '';
    btn.style.background = '';
  }
}

// 打开全屏模态框
function openDiagramViewer(containerId) {
  createMermaidFullscreenModal();

  const container = document.getElementById(containerId);
  if (!container) return;

  const svg = container.querySelector('svg');
  const code = decodeURIComponent(container.dataset.mermaidCode || '');

  if (!svg) return;

  // 重置状态
  mermaidFullscreenState.scale = 1;
  mermaidFullscreenState.translateX = 0;
  mermaidFullscreenState.translateY = 0;
  mermaidFullscreenState.showCode = false;
  mermaidFullscreenState.currentCode = code;
  mermaidFullscreenState.containerId = containerId;
  mermaidFullscreenState.isOpen = true;

  // 复制 SVG 到全屏模态框
  const wrapper = document.getElementById('mermaidFullscreenWrapper');
  wrapper.innerHTML = svg.outerHTML;
  wrapper.style.display = '';
  wrapper.style.transform = '';

  // 设置代码
  document.getElementById('mermaidCodeContent').textContent = code;
  document.getElementById('mermaidFullscreenCode').classList.remove('active');
  document.getElementById('mermaidViewCodeBtn').style.background = '';
  document.getElementById('mermaidZoomLevel').textContent = '100%';

  // 显示模态框
  const modal = document.getElementById('mermaidFullscreenModal');
  modal.classList.add('active');
  document.body.style.overflow = 'hidden';
}

// 关闭全屏模态框
function closeMermaidFullscreen() {
  const modal = document.getElementById('mermaidFullscreenModal');
  if (modal) {
    modal.classList.remove('active');
    mermaidFullscreenState.isOpen = false;
    document.body.style.overflow = '';
  }
}
