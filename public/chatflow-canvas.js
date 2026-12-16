

// 初始化 ChatFlow 画布
function initChatFlowCanvas() {
  const svg = document.getElementById('infiniteCanvas');
  if (!svg || window._chatFlowCanvasCoreInitialized) return;

  window._chatFlowCanvasCoreInitialized = true;
  let activePanPointerId = null;

  const stopPanning = (event = null) => {
    if (!chatFlowState.canvas.isPanning) return;
    if (event && activePanPointerId !== null && event.pointerId !== activePanPointerId) return;
    chatFlowState.canvas.isPanning = false;
    activePanPointerId = null;
    svg.style.cursor = chatFlowState.currentTool === 'connect' ? 'crosshair' : 'grab';
    scheduleCanvasViewportSave();
  };

  svg.addEventListener('pointerdown', (event) => {
    const isCanvasSurface = event.target === svg || event.target.classList.contains('canvas-bg');
    if (!isCanvasSurface) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;

    chatFlowState.canvas.isPanning = true;
    chatFlowState.canvas.startX = event.clientX - chatFlowState.canvas.translateX;
    chatFlowState.canvas.startY = event.clientY - chatFlowState.canvas.translateY;
    activePanPointerId = event.pointerId;
    svg.style.cursor = 'grabbing';
    svg.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  });

  svg.addEventListener('pointermove', (event) => {
    if (!chatFlowState.canvas.isPanning || event.pointerId !== activePanPointerId) return;
    chatFlowState.canvas.translateX = event.clientX - chatFlowState.canvas.startX;
    chatFlowState.canvas.translateY = event.clientY - chatFlowState.canvas.startY;
    updateCanvasTransform();
  });

  svg.addEventListener('pointerup', stopPanning);
  svg.addEventListener('pointercancel', stopPanning);
  svg.addEventListener('lostpointercapture', stopPanning);

  // Trackpads: two-finger scrolling pans; pinch (reported as ctrl+wheel) zooms continuously at the pointer.
  svg.addEventListener('wheel', (e) => {
    e.preventDefault();
    const container = document.getElementById('chatflowCanvasContainer');
    if (!container) return;
    const deltaUnit = e.deltaMode === WheelEvent.DOM_DELTA_LINE
      ? 16
      : (e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? container.clientHeight : 1);
    const deltaX = e.deltaX * deltaUnit;
    const deltaY = e.deltaY * deltaUnit;

    if (e.ctrlKey) {
      const zoomFactor = Math.min(1.2, Math.max(0.8, 1 - deltaY * 0.002));
      zoomCanvasAtClientPoint(chatFlowState.canvas.scale * zoomFactor, e.clientX, e.clientY, false);
    }
    const panX = e.shiftKey && Math.abs(deltaX) < 0.01 ? deltaY : deltaX;
    const panY = e.shiftKey && Math.abs(deltaX) < 0.01 ? 0 : deltaY;
    panCanvasBy(-panX, -panY, false);
    updateCanvasTransform();
    updateZoomDisplay();
    scheduleCanvasViewportSave();
  }, { passive: false });

  // Touchscreens use the same anchored two-finger transform as trackpads.
  let touchGesture = null;
  const readTouchGesture = (touches) => {
    if (touches.length !== 2) return null;
    const first = touches[0];
    const second = touches[1];
    return {
      centerX: (first.clientX + second.clientX) / 2,
      centerY: (first.clientY + second.clientY) / 2,
      distance: Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY)
    };
  };

  svg.addEventListener('touchstart', (event) => {
    const nextGesture = readTouchGesture(event.touches);
    if (!nextGesture) return;
    chatFlowState.canvas.isPanning = false;
    activePanPointerId = null;
    touchGesture = nextGesture;
    event.preventDefault();
  }, { passive: false });

  svg.addEventListener('touchmove', (event) => {
    const nextGesture = readTouchGesture(event.touches);
    if (!nextGesture || !touchGesture) return;
    event.preventDefault();
    const distanceRatio = touchGesture.distance > 0
      ? nextGesture.distance / touchGesture.distance
      : 1;
    zoomCanvasAtClientPoint(
      chatFlowState.canvas.scale * distanceRatio,
      touchGesture.centerX,
      touchGesture.centerY,
      false
    );
    panCanvasBy(
      nextGesture.centerX - touchGesture.centerX,
      nextGesture.centerY - touchGesture.centerY,
      false
    );
    updateCanvasTransform();
    updateZoomDisplay();
    touchGesture = nextGesture;
  }, { passive: false });

  const finishTouchGesture = (event) => {
    if (event.touches.length >= 2) return;
    if (touchGesture) scheduleCanvasViewportSave();
    touchGesture = null;
  };
  svg.addEventListener('touchend', finishTouchGesture, { passive: true });
  svg.addEventListener('touchcancel', finishTouchGesture, { passive: true });

  // ==================== 画布空白处右键菜单 ====================
  svg.addEventListener('contextmenu', (e) => {
    // 只在空白处触发（非节点、非边）
    if (e.target === svg || e.target.classList.contains('canvas-bg') || e.target.closest('.canvas-bg-pattern')) {
      e.preventDefault();
      showCanvasContextMenu(e);
    }
  });
}

// ==================== 画布空白处右键菜单 ====================
function showCanvasContextMenu(e) {
  // 移除已有菜单
  document.querySelectorAll('.canvas-context-menu').forEach(el => el.remove());

  const canvasContainer = document.getElementById('chatflowCanvasContainer');
  if (!canvasContainer) return;

  // 计算画布坐标（用于创建节点）
  const rect = canvasContainer.getBoundingClientRect();
  const canvasX = (e.clientX - rect.left - chatFlowState.canvas.translateX) / chatFlowState.canvas.scale;
  const canvasY = (e.clientY - rect.top - chatFlowState.canvas.translateY) / chatFlowState.canvas.scale;

  const menu = document.createElement('div');
  menu.className = 'canvas-context-menu';
  menu.style.cssText = `
        position: fixed;
        left: ${e.clientX}px;
        top: ${e.clientY}px;
        background: var(--bg-secondary);
        border: 1px solid var(--border-color);
        border-radius: 8px;
        padding: 4px 0;
        min-width: 160px;
        box-shadow: 0 4px 16px rgba(0,0,0,0.3);
        z-index: 1000;
        animation: menuFadeIn 0.15s ease-out;
      `;

  const menuItems = [
    {
      icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960" width="18" height="18" fill="currentColor"><path d="M200-120v-640q0-33 23.5-56.5T280-840h400q33 0 56.5 23.5T760-760v640L480-240 200-120Z"/></svg>',
      text: isChineseLanguage(appState.language) ? '新建便签' : 'New Sticky Note',
      action: () => addStickyNoteAt(canvasX, canvasY)
    },
    {
      icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960" width="18" height="18" fill="currentColor"><path d="M440-280h80v-160h160v-80H520v-160h-80v160H280v80h160v160ZM200-120q-33 0-56.5-23.5T120-200v-560q0-33 23.5-56.5T200-840h560q33 0 56.5 23.5T840-760v560q0 33-23.5 56.5T760-120H200Z"/></svg>',
      text: isChineseLanguage(appState.language) ? '新建文本节点' : 'New Text Node',
      action: () => addTextNodeAt(canvasX, canvasY)
    },
    { type: 'divider' },
    {
      icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960" width="18" height="18" fill="currentColor"><path d="M212-140v-80h136v-120H200q-33 0-56.5-23.5T120-420v-320q0-33 23.5-56.5T200-820h560q33 0 56.5 23.5T840-740v320q0 33-23.5 56.5T760-340H612v120h136v80H212Z"/></svg>',
      text: isChineseLanguage(appState.language) ? '粘贴剪贴板内容' : 'Paste from Clipboard',
      action: () => pasteClipboardAsNode(canvasX, canvasY)
    },
    { type: 'divider' },
    {
      icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960" width="18" height="18" fill="currentColor"><path d="M480-320q75 0 127.5-52.5T660-500q0-75-52.5-127.5T480-680q-75 0-127.5 52.5T300-500q0 75 52.5 127.5T480-320Zm0-72q-45 0-76.5-31.5T372-500q0-45 31.5-76.5T480-608q45 0 76.5 31.5T588-500q0 45-31.5 76.5T480-392Zm0 192q-146 0-266-81.5T40-500q54-137 174-218.5T480-800q146 0 266 81.5T920-500q-54 137-174 218.5T480-200Z"/></svg>',
      text: isChineseLanguage(appState.language) ? '重置视图' : 'Reset View',
      action: () => canvasResetView()
    },
  ];

  menuItems.forEach(item => {
    if (item.type === 'divider') {
      const divider = document.createElement('div');
      divider.style.cssText = 'height: 1px; background: var(--border-color); margin: 4px 0;';
      menu.appendChild(divider);
      return;
    }

    const menuItem = document.createElement('div');
    menuItem.className = 'context-menu-item';
    menuItem.style.cssText = `
          padding: 8px 16px;
          cursor: pointer;
          font-size: 13px;
          color: var(--text-secondary);
          display: flex;
          align-items: center;
          gap: 10px;
        `;
    menuItem.innerHTML = `${item.icon}<span>${item.text}</span>`;

    menuItem.addEventListener('mouseenter', () => {
      menuItem.style.background = 'var(--bg-hover)';
      menuItem.style.color = 'var(--text-primary)';
    });
    menuItem.addEventListener('mouseleave', () => {
      menuItem.style.background = 'transparent';
      menuItem.style.color = 'var(--text-secondary)';
    });
    menuItem.addEventListener('click', () => {
      item.action();
      menu.remove();
    });
    menu.appendChild(menuItem);
  });

  document.body.appendChild(menu);

  // 确保菜单不超出屏幕
  const menuRect = menu.getBoundingClientRect();
  if (menuRect.right > window.innerWidth) {
    menu.style.left = (window.innerWidth - menuRect.width - 10) + 'px';
  }
  if (menuRect.bottom > window.innerHeight) {
    menu.style.top = (window.innerHeight - menuRect.height - 10) + 'px';
  }

  // 点击其他地方关闭菜单
  setTimeout(() => {
    document.addEventListener('click', function closeMenu() {
      menu.remove();
      document.removeEventListener('click', closeMenu);
    }, { once: true });
  }, 100);
}

// 在指定位置添加便签
function addStickyNoteAt(x, y) {
  const nodeId = `sticky-${Date.now()}`;
  const node = {
    id: nodeId,
    type: 'sticky',
    content: isChineseLanguage(appState.language) ? '双击编辑便签...' : 'Double click to edit...',
    fullContent: '',
    x: x,
    y: y,
    width: 150,
    height: 100,
    color: '#f5d547'
  };

  chatFlowState.nodes.push(node);
  renderCanvasNodes();
  renderEdges();
  saveFlowState();
  console.log(' 在位置创建便签:', x, y);
}

// 在指定位置添加文本节点
function addTextNodeAt(x, y) {
  const nodeId = `text-${Date.now()}`;

  const node = {
    id: nodeId,
    type: 'text',
    content: '',
    fullContent: '',
    x: x,
    y: y,
    width: 200,
    height: 100
  };

  chatFlowState.nodes.push(node);
  renderCanvasNodes();
  renderEdges();
  saveFlowState();
  console.log(' 在位置创建文本节点:', x, y);

  // 创建后立即进入编辑模式
  setTimeout(() => {
    editNodeInline(nodeId);
  }, 100);
}

// 从剪贴板粘贴内容作为节点
async function pasteClipboardAsNode(x, y) {
  try {
    const text = await navigator.clipboard.readText();
    if (!text || !text.trim()) {
      showToast(isChineseLanguage(appState.language) ? '剪贴板为空' : 'Clipboard is empty');
      return;
    }

    const nodeId = `text-${Date.now()}`;
    const node = {
      id: nodeId,
      type: 'text',
      content: text.trim().slice(0, 200),
      fullContent: text.trim(),
      x: x,
      y: y,
      width: 200,
      height: 100
    };

    chatFlowState.nodes.push(node);
    renderCanvasNodes();
    renderEdges();
    saveFlowState();
    showToast(isChineseLanguage(appState.language) ? '已粘贴到画布' : 'Pasted to canvas');
    console.log(' 从剪贴板粘贴节点:', x, y);
  } catch (err) {
    console.error('读取剪贴板失败:', err);
    showToast(isChineseLanguage(appState.language) ? '无法读取剪贴板' : 'Cannot read clipboard');
  }
}

// 初始化分隔栏拖拽
function initChatFlowDivider() {
  const divider = document.getElementById('chatflowDivider');
  const main = document.querySelector('.main-content');
  if (!divider || !main || divider.dataset.canvasDividerBound === 'true') return;
  divider.dataset.canvasDividerBound = 'true';

  let pointerId = null;
  const stopDragging = () => {
    if (pointerId === null) return;
    pointerId = null;
    divider.classList.remove('dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    localStorage.setItem(CHATFLOW_MOBILE_PANEL_HEIGHT_STORAGE_KEY, String(Math.round(chatFlowState.mobilePanelHeight * 10) / 10));
    localStorage.setItem(CHATFLOW_DESKTOP_CHAT_WIDTH_STORAGE_KEY, String(Math.round(chatFlowState.desktopChatWidth * 10) / 10));
  };

  divider.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    pointerId = event.pointerId;
    divider.setPointerCapture?.(pointerId);
    divider.classList.add('dragging');
    document.body.style.cursor = isChatFlowMobileViewport() ? 'row-resize' : 'col-resize';
    document.body.style.userSelect = 'none';
    event.preventDefault();
  });

  divider.addEventListener('pointermove', (event) => {
    if (pointerId === null || event.pointerId !== pointerId) return;
    const rect = main.getBoundingClientRect();
    if (isChatFlowMobileViewport()) {
      const nextHeight = ((rect.bottom - event.clientY) / Math.max(window.innerHeight, 1)) * 100;
      chatFlowState.mobilePanelHeight = Math.max(CHATFLOW_MOBILE_PANEL_MIN, Math.min(CHATFLOW_MOBILE_PANEL_MAX, nextHeight));
    } else {
      const nextWidth = ((event.clientX - rect.left) / Math.max(rect.width, 1)) * 100;
      chatFlowState.desktopChatWidth = Math.max(34, Math.min(72, nextWidth));
    }
    applyUnifiedCanvasLayout();
  });

  divider.addEventListener('pointerup', stopDragging);
  divider.addEventListener('pointercancel', stopDragging);
  divider.addEventListener('lostpointercapture', stopDragging);
  divider.addEventListener('dblclick', () => {
    if (isChatFlowMobileViewport()) {
      chatFlowState.mobilePanelHeight = CHATFLOW_MOBILE_PANEL_DEFAULT;
    } else {
      chatFlowState.desktopChatWidth = CHATFLOW_DESKTOP_CHAT_WIDTH_DEFAULT;
    }
    applyUnifiedCanvasLayout();
    stopDragging();
  });
}

// 更新画布变换
function updateCanvasTransform() {
  const content = document.getElementById('canvasContent');
  if (!content) return;
  content.setAttribute('transform',
    `translate(${chatFlowState.canvas.translateX}, ${chatFlowState.canvas.translateY}) scale(${chatFlowState.canvas.scale})`
  );
}

// 更新缩放显示
function updateZoomDisplay() {
  const display = document.getElementById('canvasZoomLevel');
  if (display) {
    display.textContent = Math.round(chatFlowState.canvas.scale * 100) + '%';
  }
}

function clampCanvasScale(scale) {
  return Math.min(Math.max(Number(scale) || 1, 0.1), 5);
}

function panCanvasBy(deltaX, deltaY, render = true) {
  chatFlowState.canvas.translateX += Number(deltaX) || 0;
  chatFlowState.canvas.translateY += Number(deltaY) || 0;
  if (render) updateCanvasTransform();
}

function zoomCanvasAtClientPoint(nextScale, clientX, clientY, render = true) {
  const container = document.getElementById('chatflowCanvasContainer');
  if (!container) return;
  const previousScale = clampCanvasScale(chatFlowState.canvas.scale);
  const clampedScale = clampCanvasScale(nextScale);
  const rect = container.getBoundingClientRect();
  const localX = clientX - rect.left;
  const localY = clientY - rect.top;
  const canvasX = (localX - chatFlowState.canvas.translateX) / previousScale;
  const canvasY = (localY - chatFlowState.canvas.translateY) / previousScale;

  chatFlowState.canvas.scale = clampedScale;
  chatFlowState.canvas.translateX = localX - canvasX * clampedScale;
  chatFlowState.canvas.translateY = localY - canvasY * clampedScale;
  if (render) {
    updateCanvasTransform();
    updateZoomDisplay();
  }
}

// 缩放控制
function canvasZoomIn() {
  const container = document.getElementById('chatflowCanvasContainer');
  if (!container) return;
  const rect = container.getBoundingClientRect();
  zoomCanvasAtClientPoint(chatFlowState.canvas.scale * 1.2, rect.left + rect.width / 2, rect.top + rect.height / 2);
  scheduleCanvasViewportSave();
}

function canvasZoomOut() {
  const container = document.getElementById('chatflowCanvasContainer');
  if (!container) return;
  const rect = container.getBoundingClientRect();
  zoomCanvasAtClientPoint(chatFlowState.canvas.scale * 0.8, rect.left + rect.width / 2, rect.top + rect.height / 2);
  scheduleCanvasViewportSave();
}

function canvasResetView() {
  chatFlowState.canvas.scale = 1;
  chatFlowState.canvas.translateX = 0;
  chatFlowState.canvas.translateY = 0;
  updateCanvasTransform();
  updateZoomDisplay();
  scheduleCanvasViewportSave();
}

function toggleChatFlowPatchMode() {
  chatFlowState.patchApplyMode = chatFlowState.patchApplyMode === 'review' ? 'direct' : 'review';
  persistChatFlowPatchMode();
}

function buildChatFlowCanvasContext() {
  return {
    // Edited map labels travel in the validated user-turn state. Keep only
    // geometry and references in the canvas system context.
    nodes: chatFlowState.nodes.map(node => node.mindMap ? {
      id: node.id, x: node.x, y: node.y, width: node.width, height: node.height,
      mindMap: { id: node.mindMap.id, nodeId: node.mindMap.nodeId, parentId: node.mindMap.parentId }
    } : node),
    edges: chatFlowState.edges,
    viewport: {
      x: chatFlowState.canvas.translateX,
      y: chatFlowState.canvas.translateY,
      zoom: chatFlowState.canvas.scale
    },
    selectedNodeIds: Array.from(document.querySelectorAll('.canvas-node.selected')).map(node => node.dataset.nodeId).filter(Boolean),
    flowTitle: document.getElementById('chatflowTitle')?.textContent || ''
  };
}

function buildChatFlowSystemPrompt() {
  const mobileCompactHint = isChatFlowMobileViewport()
    ? (isChineseLanguage(appState.language)
      ? '\n5. 当前是移动端画布浮窗，请尽量简短回答，除非用户明确要长文。'
      : '\n5. This is the mobile canvas sheet. Keep answers concise unless the user asks for depth.')
    : '';

  if (isChineseLanguage(appState.language)) {
    return `你是 RAI 的 ChatFlow 画布助手，职责是帮助用户梳理问题、改写节点、补充结构、整理连线。

注意事项：
1. 正常回答要清晰、可执行、便于用户继续操作画布。
2. 如果需要修改画布，请在正常回答之外，额外输出一个隐藏区块，格式必须严格为：
[CANVAS_OPS]{"operations":[...] }[/CANVAS_OPS]
3. 画布操作只允许使用：add_node、update_node、delete_node、add_edge、update_edge、delete_edge、auto_layout。
4. 每个 add_node 必须提供非空 content。可以附带 fullContent，但不要只写 title、label 或 name。
5. 回复结尾仍然要输出标题，格式必须严格为：[TITLE]标题[/TITLE]。标题不超过15个字。${mobileCompactHint}`;
  }

  return `You are RAI's ChatFlow canvas assistant. Help the user structure ideas, update nodes, and improve graph relationships.

Rules:
1. Keep the visible answer clear and actionable.
2. If the canvas should change, append a hidden block exactly in this format:
[CANVAS_OPS]{"operations":[...]}[/CANVAS_OPS]
3. Allowed operations: add_node, update_node, delete_node, add_edge, update_edge, delete_edge, auto_layout.
4. Every add_node operation must include non-empty content. fullContent is optional, but do not rely only on title, label, or name.
5. End the response with a title marker exactly in this format: [TITLE]Short title[/TITLE].${mobileCompactHint}`;
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const text = typeof value === 'string' ? value : String(value);
    if (text.trim()) return text.trim();
  }
  return '';
}

function getCanvasNodeTextPayload(payload = {}) {
  const content = firstNonEmptyString(
    payload.content,
    payload.text,
    payload.label,
    payload.title,
    payload.name,
    payload.summary,
    payload.description,
    payload.body
  );
  const detail = firstNonEmptyString(
    payload.fullContent,
    payload.markdown,
    payload.details,
    payload.detail,
    payload.notes,
    payload.description,
    payload.body
  );
  const fullContent = detail && detail !== content
    ? firstNonEmptyString(`${content}\n\n${detail}`, detail, content)
    : firstNonEmptyString(detail, content);
  return { content, fullContent };
}

function getCanvasNodeDisplayText(node = {}) {
  return firstNonEmptyString(
    node.content,
    node.text,
    node.label,
    node.title,
    node.name,
    node.summary,
    node.description,
    node.fullContent
  );
}

function normalizeChatFlowNodeType(type) {
  const normalizedType = String(type || '').trim().toLowerCase();
  return ['user', 'assistant', 'text', 'sticky'].includes(normalizedType)
    ? normalizedType
    : 'text';
}

function getAutoCanvasNodePosition(index) {
  const cols = 3;
  return {
    x: 120 + (index % cols) * 320,
    y: 120 + Math.floor(index / cols) * 190
  };
}

function layoutChatFlowNodesGrid() {
  if (!chatFlowState.nodes.length) return;
  const cols = Math.ceil(Math.sqrt(chatFlowState.nodes.length));
  const gapX = 320;
  const gapY = 190;
  chatFlowState.nodes.forEach((node, index) => {
    node.x = 120 + (index % cols) * gapX;
    node.y = 120 + Math.floor(index / cols) * gapY;
    node.width = Math.max(180, Number(node.width) || 260);
    node.height = Math.max(96, Number(node.height) || 126);
    node.type = normalizeChatFlowNodeType(node.type);
  });
}

function normalizeChatFlowCanvasLayoutIfNeeded() {
  if (chatFlowState.nodes.length < 2) return false;
  const buckets = new Map();
  let invalidPositionCount = 0;

  chatFlowState.nodes.forEach((node) => {
    const x = Number(node.x);
    const y = Number(node.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      invalidPositionCount += 1;
      return;
    }
    const key = `${Math.round(x / 24)}:${Math.round(y / 24)}`;
    buckets.set(key, (buckets.get(key) || 0) + 1);
  });

  const maxOverlap = buckets.size ? Math.max(...buckets.values()) : 0;
  if (invalidPositionCount === 0 && maxOverlap < 2) return false;

  layoutChatFlowNodesGrid();
  return true;
}

function fitChatFlowCanvasToNodes(nodes = chatFlowState.nodes) {
  if (!nodes.length) return;
  const container = document.getElementById('chatflowCanvasContainer');
  if (!container) return;

  const minX = Math.min(...nodes.map(node => Number(node.x) || 0));
  const minY = Math.min(...nodes.map(node => Number(node.y) || 0));
  const maxX = Math.max(...nodes.map(node => (Number(node.x) || 0) + (Number(node.width) || 220)));
  const maxY = Math.max(...nodes.map(node => (Number(node.y) || 0) + (Number(node.height) || 120)));
  const contentWidth = Math.max(1, maxX - minX);
  const contentHeight = Math.max(1, maxY - minY);
  const padding = 96;
  const availableWidth = Math.max(1, container.clientWidth - padding * 2);
  const availableHeight = Math.max(1, container.clientHeight - padding * 2);
  const nextScale = Math.min(1, availableWidth / contentWidth, availableHeight / contentHeight);

  chatFlowState.canvas.scale = Number.isFinite(nextScale) && nextScale > 0 ? nextScale : 1;
  chatFlowState.canvas.translateX = (container.clientWidth - contentWidth * chatFlowState.canvas.scale) / 2 - minX * chatFlowState.canvas.scale;
  chatFlowState.canvas.translateY = (container.clientHeight - contentHeight * chatFlowState.canvas.scale) / 2 - minY * chatFlowState.canvas.scale;
  updateCanvasTransform();
  updateZoomDisplay();
}

function applyValidatedCanvasPatch(patch) {
  let addedNodeCount = 0;
  let shouldFitCanvas = false;

  for (const operation of patch.operations) {
    switch (operation.type) {
      case 'add_node': {
        const baseNode = operation.node && typeof operation.node === 'object' ? operation.node : operation;
        const textPayload = getCanvasNodeTextPayload(baseNode);
        const fallbackContent = isChineseLanguage(appState.language) ? '未命名节点' : 'Untitled node';
        const autoPosition = getAutoCanvasNodePosition(chatFlowState.nodes.length + addedNodeCount);
        const x = Number(baseNode.x);
        const y = Number(baseNode.y);
        const hasX = Number.isFinite(x);
        const hasY = Number.isFinite(y);
        const nextNode = {
          id: String(baseNode.id || `node-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
          type: normalizeChatFlowNodeType(baseNode.type),
          content: String(textPayload.content || fallbackContent).slice(0, 240),
          fullContent: String(textPayload.fullContent || textPayload.content || fallbackContent),
          x: hasX ? x : autoPosition.x,
          y: hasY ? y : autoPosition.y,
          width: Math.max(180, Number(baseNode.width) || 260),
          height: Math.max(96, Number(baseNode.height) || 126),
          color: baseNode.color,
          attachedTo: baseNode.attachedTo,
          sourceMessageId: baseNode.sourceMessageId
        };
        chatFlowState.nodes.push(nextNode);
        addedNodeCount += 1;
        shouldFitCanvas = shouldFitCanvas || !hasX || !hasY;
        break;
      }
      case 'update_node': {
        const nodeId = String(operation.id || operation.nodeId || '');
        const node = chatFlowState.nodes.find(item => String(item.id) === nodeId);
        if (!node) break;
        const payload = operation.node && typeof operation.node === 'object' ? operation.node : operation;
        if (payload.type !== undefined) node.type = normalizeChatFlowNodeType(payload.type);
        const hasTextPayload = ['content', 'text', 'label', 'title', 'name', 'summary', 'description', 'body', 'fullContent'].some(key => payload[key] !== undefined);
        if (hasTextPayload) {
          const textPayload = getCanvasNodeTextPayload(payload);
          if (textPayload.content) node.content = String(textPayload.content).slice(0, 240);
          if (textPayload.fullContent) node.fullContent = String(textPayload.fullContent);
        }
        if (payload.x !== undefined && Number.isFinite(Number(payload.x))) node.x = Number(payload.x);
        if (payload.y !== undefined && Number.isFinite(Number(payload.y))) node.y = Number(payload.y);
        if (payload.width !== undefined && Number.isFinite(Number(payload.width))) node.width = Math.max(80, Number(payload.width));
        if (payload.height !== undefined && Number.isFinite(Number(payload.height))) node.height = Math.max(50, Number(payload.height));
        if (payload.color !== undefined) node.color = payload.color;
        if (payload.attachedTo !== undefined) node.attachedTo = payload.attachedTo;
        if (payload.sourceMessageId !== undefined) node.sourceMessageId = payload.sourceMessageId;
        break;
      }
      case 'delete_node': {
        const nodeId = String(operation.id || operation.nodeId || '');
        chatFlowState.nodes = chatFlowState.nodes.filter(node => String(node.id) !== nodeId);
        chatFlowState.edges = chatFlowState.edges.filter(edge => String(edge.from) !== nodeId && String(edge.to) !== nodeId);
        break;
      }
      case 'add_edge': {
        chatFlowState.edges.push({
          id: String(operation.id || `edge-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
          from: String(operation.from),
          to: String(operation.to),
          label: String(operation.label || '')
        });
        break;
      }
      case 'update_edge': {
        const edgeId = String(operation.id || operation.edgeId || '');
        const edge = chatFlowState.edges.find(item => String(item.id) === edgeId);
        if (!edge) break;
        if (operation.from !== undefined) edge.from = String(operation.from);
        if (operation.to !== undefined) edge.to = String(operation.to);
        if (operation.label !== undefined) edge.label = String(operation.label || '');
        break;
      }
      case 'delete_edge': {
        const edgeId = String(operation.id || operation.edgeId || '');
        chatFlowState.edges = chatFlowState.edges.filter(edge => String(edge.id) !== edgeId);
        break;
      }
      case 'auto_layout': {
        autoLayoutNodes();
        shouldFitCanvas = true;
        break;
      }
      default:
        break;
    }
  }

  if (normalizeChatFlowCanvasLayoutIfNeeded()) {
    shouldFitCanvas = true;
  }

  renderCanvasNodes();
  renderEdges();
  if (addedNodeCount > 0 || shouldFitCanvas) {
    fitChatFlowCanvasToNodes();
  }
  saveFlowState();
}

function applyPendingCanvasPatch() {
  if (!chatFlowState.pendingCanvasPatch?.valid || !chatFlowState.pendingCanvasPatch.patch) return;
  if (chatFlowState.pendingCanvasPatch.baseline !== canvasGraphKey()) {
    handleIncomingCanvasPatchEvent(chatFlowState.pendingCanvasPatch, chatFlowState.pendingCanvasPatch.baseline);
    return;
  }
  pushChatFlowCanvasHistory();
  applyValidatedCanvasPatch(chatFlowState.pendingCanvasPatch.patch);
  setChatFlowAppliedPatchNotice(summarizeCanvasPatch(chatFlowState.pendingCanvasPatch.patch));
  chatFlowState.pendingCanvasPatch = null;
  renderChatFlowPatchBanner();
}

function undoLastCanvasPatch() {
  const previousSnapshot = chatFlowState.canvasHistory.pop();
  if (!previousSnapshot) return;
  if (previousSnapshot.appliedGraph && previousSnapshot.appliedGraph !== canvasGraphKey()) {
    chatFlowState.lastPatchNotice = null;
    renderChatFlowPatchBanner();
    showToast(isChineseLanguage(appState.language) ? '已保留后续画布修改' : 'Kept your subsequent canvas edits');
    return;
  }
  chatFlowState.nodes = previousSnapshot.nodes || [];
  chatFlowState.edges = previousSnapshot.edges || [];
  chatFlowState.canvas = {
    ...chatFlowState.canvas,
    ...(previousSnapshot.canvas || {})
  };
  renderCanvasNodes();
  renderEdges();
  updateCanvasTransform();
  updateZoomDisplay();
  saveFlowState();
  chatFlowState.lastPatchNotice = null;
  renderChatFlowPatchBanner();
}

function normalizeIncomingCanvasPatch(rawPatch) {
  const rawOperations = Array.isArray(rawPatch?.operations)
    ? rawPatch.operations
    : (Array.isArray(rawPatch?.ops) ? rawPatch.ops : []);

  const operations = rawOperations
    .map((operation) => {
      const type = String(operation?.type || '').trim();
      if (!CHATFLOW_ALLOWED_PATCH_OPS.has(type)) return null;
      return { ...operation, type };
    })
    .filter(Boolean);

  return operations.length > 0 ? { operations } : null;
}

function canvasGraphKey() {
  return JSON.stringify([chatFlowState.nodes, chatFlowState.edges]);
}

function validateCanvasPatch(rawPatch) {
  const patch = normalizeIncomingCanvasPatch(rawPatch);
  if (!patch) {
    return {
      valid: false,
      patch: null,
      error: isChineseLanguage(appState.language) ? 'AI 返回的画布变更不可解析。' : 'The AI canvas patch could not be parsed.'
    };
  }

  const nodeMap = new Map(chatFlowState.nodes.map(node => [String(node.id), node]));
  const edgeIds = new Set(chatFlowState.edges.map(edge => String(edge.id)));
  for (const operation of patch.operations) {
    const key = String(operation.id || operation.nodeId || operation.edgeId || '');
    const added = String(operation.node?.id || operation.id || '');
    const editsMember = ['update_node', 'delete_node'].includes(operation.type) && nodeMap.get(key)?.mindMap;
    const editsBranch = ['update_edge', 'delete_edge'].includes(operation.type) &&
      chatFlowState.edges.some(edge => String(edge.id) === String(operation.id || operation.edgeId) && edge.mindMapId);
    if (editsMember || editsBranch || (operation.type === 'add_node' && added && nodeMap.has(added)) ||
        (operation.type === 'add_edge' && operation.id && edgeIds.has(String(operation.id)))) {
      return { valid: false, patch, error: isChineseLanguage(appState.language)
        ? '节点或连线冲突。请通过导图更新分支。' : 'Node or edge conflict. Update branches through the mind map.' };
    }
    if (operation.type === 'add_node' && added) nodeMap.set(added, {});
    if (operation.type === 'add_edge' && operation.id) edgeIds.add(String(operation.id));
    if ((operation.type === 'update_node' || operation.type === 'delete_node') && !nodeMap.has(String(operation.id || operation.nodeId))) {
      return {
        valid: false,
        patch,
        error: isChineseLanguage(appState.language) ? `目标节点不存在: ${operation.id || operation.nodeId}` : `Unknown node: ${operation.id || operation.nodeId}`
      };
    }

    if (operation.type === 'delete_node') nodeMap.delete(key);
    if ((operation.type === 'add_edge' || operation.type === 'update_edge') && operation.from && !nodeMap.has(String(operation.from))) {
      return {
        valid: false,
        patch,
        error: isChineseLanguage(appState.language) ? `连线起点不存在: ${operation.from}` : `Unknown edge source: ${operation.from}`
      };
    }

    if ((operation.type === 'add_edge' || operation.type === 'update_edge') && operation.to && !nodeMap.has(String(operation.to))) {
      return {
        valid: false,
        patch,
        error: isChineseLanguage(appState.language) ? `连线终点不存在: ${operation.to}` : `Unknown edge target: ${operation.to}`
      };
    }
  }

  return {
    valid: true,
    patch,
    error: null
  };
}

function handleIncomingCanvasPatchEvent(eventPayload, baseline = canvasGraphKey()) {
  const validation = validateCanvasPatch(eventPayload?.patch);
  if (baseline !== canvasGraphKey()) {
    validation.valid = false;
    validation.error = isChineseLanguage(appState.language) ? '画布已更改，请基于最新版重新生成。' : 'Canvas changed. Request a new proposal.';
  }
  const patchSummary = validation.patch ? summarizeCanvasPatch(validation.patch) : '';
  if (!validation.valid) {
    chatFlowState.pendingCanvasPatch = {
      patch: validation.patch,
      valid: false,
      error: eventPayload?.error || validation.error
    };
    renderChatFlowPatchBanner();
    return;
  }

  if (chatFlowState.patchApplyMode === 'direct') {
    pushChatFlowCanvasHistory();
    applyValidatedCanvasPatch(validation.patch);
    setChatFlowAppliedPatchNotice(patchSummary);
    return;
  }

  chatFlowState.pendingCanvasPatch = {
    patch: validation.patch,
    baseline,
    valid: true,
    error: null
  };
  chatFlowState.lastPatchNotice = null;
  renderChatFlowPatchBanner();
}

// ==================== Phase 2: 拖拽节点生成 ====================

// 初始化拖拽


// 创建画布节点
function createCanvasNode(message, x, y, sourceReference = null) {
  const nodeId = `node-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const sourceIndex = typeof sourceReference === 'object' && sourceReference !== null
    ? Number(sourceReference.sourceIndex ?? sourceReference.index)
    : Number(sourceReference);
  const messageIdFromMessage = getChatFlowMessageId(message);
  const sourceMessageId = typeof sourceReference === 'object' && sourceReference !== null
    ? Number(sourceReference.sourceMessageId ?? sourceReference.messageId ?? messageIdFromMessage)
    : messageIdFromMessage;
  const normalizedSourceIndex = Number.isFinite(sourceIndex) ? sourceIndex : null;
  const normalizedSourceMessageId = Number.isFinite(sourceMessageId) ? sourceMessageId : null;

  // 清理 Markdown 标记
  const messageContent = typeof message?.content === 'string' ? message.content : String(message?.content || '');
  const cleanContent = messageContent
    .replace(/```[\s\S]*?```/g, isChineseLanguage(appState.language) ? '[代码块]' : '[Code block]')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/#{1,6}\s/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .slice(0, 200);

  const node = {
    id: nodeId,
    type: message.role === 'user' ? 'user' : 'assistant',
    content: cleanContent,
    fullContent: messageContent,
    sourceIndex: normalizedSourceIndex,
    sourceMessageId: normalizedSourceMessageId,
    x: x,
    y: y,
    width: 200,
    height: 100
  };

  chatFlowState.nodes.push(node);
  renderCanvasNodes();
  renderEdges();
  saveFlowState();

  console.log(' 已创建画布节点');
}

// 创建文本节点（从选中文本拖拽）
function createTextNode(text, x, y) {
  const nodeId = `text-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

  // 清理和截取内容
  const cleanContent = text
    .replace(/```[\s\S]*?```/g, isChineseLanguage(appState.language) ? '[代码块]' : '[Code block]')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/#{1,6}\s/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .slice(0, 200);

  const node = {
    id: nodeId,
    type: 'text',
    content: cleanContent,
    fullContent: text,
    x: x,
    y: y,
    width: 200,
    height: 100
  };

  chatFlowState.nodes.push(node);
  renderCanvasNodes();
  renderEdges();
  saveFlowState();

  console.log(' 已从选中文本创建画布节点');
  showToast(i18nText('canvas-added', isChineseLanguage(appState.language) ? '已添加到画布' : 'Added to canvas'));
}

// 渲染画布节点
function renderCanvasNodes() {
  const nodesLayer = document.getElementById('nodesLayer');
  if (!nodesLayer) return;

  nodesLayer.innerHTML = '';

  // 隐藏/显示提示
  const hint = document.getElementById('canvasHint');
  if (hint) {
    hint.style.display = chatFlowState.nodes.length === 0 ? 'flex' : 'none';
  }

  chatFlowState.nodes.forEach(node => {
    const sourceIndex = getChatFlowNodeSourceIndex(node);
    const sourceMessageId = getChatFlowNodeSourceMessageId(node);
    const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('class', 'canvas-node');
    g.setAttribute('data-node-id', node.id);
    g.setAttribute('data-source-index', sourceIndex === null ? '' : String(sourceIndex));
    g.setAttribute('data-source-message-id', sourceMessageId === null ? '' : String(sourceMessageId));
    g.setAttribute('data-node-type', node.type || 'text');
    g.setAttribute('transform', `translate(${node.x}, ${node.y})`);

    // 背景矩形
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('class', 'canvas-node-bg');
    rect.setAttribute('width', node.width);
    rect.setAttribute('height', node.height);

    // 根据节点类型设置样式
    if (node.type === 'sticky') {
      rect.setAttribute('fill', node.color || '#f5d547');
      rect.setAttribute('stroke', '#e6c42e');
    } else if (node.type === 'text') {
      // 文本节点使用蓝色边框
      rect.setAttribute('fill', 'var(--bg-secondary)');
      rect.setAttribute('stroke', 'var(--color-saturn-yellow)');
      rect.setAttribute('stroke-width', '2');
    } else {
      rect.setAttribute('fill', node.type === 'user' ? 'var(--bg-tertiary)' : 'var(--bg-secondary)');
    }
    g.appendChild(rect);

    // 角色标签 (便签和文本节点显示不同标签)
    if (node.type !== 'sticky') {
      const roleText = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      roleText.setAttribute('class', 'canvas-node-role');
      roleText.setAttribute('x', '8');
      roleText.setAttribute('y', '16');
      const typeLabels = {
        'user': 'USER',
        'assistant': 'AI',
        'text': 'TEXT'
      };
      roleText.textContent = typeLabels[normalizeChatFlowNodeType(node.type)] || 'TEXT';
      if (node.mindMap) {
        roleText.textContent = isChineseLanguage(appState.language) ? '思维导图' : 'MIND MAP';
        if (node.mindMap.cardId) {
          roleText.textContent += isChineseLanguage(appState.language) ? ' · 查看卡片 ↗' : ' · View card ↗';
          roleText.style.cursor = 'pointer';
          roleText.style.pointerEvents = 'auto';
          roleText.addEventListener('pointerdown', event => event.stopPropagation());
          roleText.addEventListener('click', () => decisionWorkbenchController?.openVisual(node.mindMap.cardId));
        }
      }
      g.appendChild(roleText);
    }

    // 内容文本（使用 foreignObject 支持换行）
    const fo = document.createElementNS('http://www.w3.org/2000/svg', 'foreignObject');
    fo.setAttribute('x', '8');
    fo.setAttribute('y', node.type === 'sticky' ? '8' : '24');
    fo.setAttribute('width', node.width - 16);
    fo.setAttribute('height', node.height - (node.type === 'sticky' ? 16 : 32));

    const div = document.createElement('div');
    const rootStyle = getComputedStyle(document.body || document.documentElement);
    const textColor = node.type === 'sticky'
      ? '#333333'
      : (rootStyle.getPropertyValue('--text-primary').trim() || '#ECECEC');
    div.style.cssText = `height: 100%; font-size: 12px; line-height: 1.38; color: ${textColor}; overflow: hidden; white-space: pre-wrap; word-break: break-word;`;
    div.textContent = getCanvasNodeDisplayText(node) || (isChineseLanguage(appState.language) ? '双击编辑节点' : 'Double click to edit');
    fo.appendChild(div);
    g.appendChild(fo);

    // ==================== 连接端口 (4个圆点) ====================
    const portPositions = [
      { cx: node.width / 2, cy: 0, id: 'top' },      // 上
      { cx: node.width / 2, cy: node.height, id: 'bottom' }, // 下
      { cx: 0, cy: node.height / 2, id: 'left' },    // 左
      { cx: node.width, cy: node.height / 2, id: 'right' }   // 右
    ];

    portPositions.forEach(pos => {
      const port = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      port.setAttribute('class', 'canvas-node-port');
      port.setAttribute('cx', pos.cx);
      port.setAttribute('cy', pos.cy);
      port.setAttribute('r', '6');
      port.setAttribute('data-port', pos.id);
      g.appendChild(port);
    });

    // ==================== 调整大小手柄 (右下角) ====================
    const resizeHandle = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    resizeHandle.setAttribute('class', 'canvas-node-resize');
    resizeHandle.setAttribute('x', node.width - 12);
    resizeHandle.setAttribute('y', node.height - 12);
    resizeHandle.setAttribute('width', 12);
    resizeHandle.setAttribute('height', 12);
    resizeHandle.setAttribute('rx', 3);
    g.appendChild(resizeHandle);

    // Resize 拖拽逻辑
    resizeHandle.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      event.stopPropagation();
      event.preventDefault();

      const resizeStartX = event.clientX;
      const resizeStartY = event.clientY;
      const resizeStartWidth = node.width;
      const resizeStartHeight = node.height;
      const pointerId = event.pointerId;

      const handleResizeMove = (moveEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        const dx = (moveEvent.clientX - resizeStartX) / chatFlowState.canvas.scale;
        const dy = (moveEvent.clientY - resizeStartY) / chatFlowState.canvas.scale;
        const newWidth = Math.max(80, resizeStartWidth + dx);
        const newHeight = Math.max(50, resizeStartHeight + dy);

        node.width = newWidth;
        node.height = newHeight;

        rect.setAttribute('width', newWidth);
        rect.setAttribute('height', newHeight);
        fo.setAttribute('width', newWidth - 16);
        fo.setAttribute('height', newHeight - (node.type === 'sticky' ? 16 : 32));
        resizeHandle.setAttribute('x', newWidth - 12);
        resizeHandle.setAttribute('y', newHeight - 12);

        const ports = g.querySelectorAll('.canvas-node-port');
        ports.forEach(p => {
          const portId = p.getAttribute('data-port');
          if (portId === 'top') p.setAttribute('cx', newWidth / 2);
          if (portId === 'bottom') {
            p.setAttribute('cx', newWidth / 2);
            p.setAttribute('cy', newHeight);
          }
          if (portId === 'left') p.setAttribute('cy', newHeight / 2);
          if (portId === 'right') {
            p.setAttribute('cx', newWidth);
            p.setAttribute('cy', newHeight / 2);
          }
        });

        renderEdges();
      };

      const stopResize = (endEvent) => {
        if (endEvent.pointerId !== pointerId) return;
        window.removeEventListener('pointermove', handleResizeMove);
        window.removeEventListener('pointerup', stopResize);
        window.removeEventListener('pointercancel', stopResize);
        saveFlowState();
      };

      resizeHandle.setPointerCapture?.(pointerId);
      window.addEventListener('pointermove', handleResizeMove);
      window.addEventListener('pointerup', stopResize);
      window.addEventListener('pointercancel', stopResize);
    });

    // 添加拖拽功能
    g.addEventListener('pointerdown', (event) => {
      if (event.target.classList.contains('canvas-node-port')) return;
      if (event.target.classList.contains('canvas-node-resize')) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;

      document.querySelectorAll('.canvas-node.selected').forEach(el => el.classList.remove('selected'));
      g.classList.add('selected');

      if (chatFlowState.currentTool !== 'select') {
        event.stopPropagation();
        return;
      }

      const startX = event.clientX;
      const startY = event.clientY;
      const startNodeX = node.x;
      const startNodeY = node.y;
      const pointerId = event.pointerId;

      const handleDragMove = (moveEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        const dx = (moveEvent.clientX - startX) / chatFlowState.canvas.scale;
        const dy = (moveEvent.clientY - startY) / chatFlowState.canvas.scale;
        node.x = startNodeX + dx;
        node.y = startNodeY + dy;
        g.setAttribute('transform', `translate(${node.x}, ${node.y})`);
        renderEdges();
      };

      const stopDragging = (endEvent) => {
        if (endEvent.pointerId !== pointerId) return;
        window.removeEventListener('pointermove', handleDragMove);
        window.removeEventListener('pointerup', stopDragging);
        window.removeEventListener('pointercancel', stopDragging);
        saveFlowState();
      };

      g.setPointerCapture?.(pointerId);
      window.addEventListener('pointermove', handleDragMove);
      window.addEventListener('pointerup', stopDragging);
      window.addEventListener('pointercancel', stopDragging);
      event.stopPropagation();
      event.preventDefault();
    });

    // 单击高亮对应消息
    g.addEventListener('click', (e) => {
      if (e.target.classList.contains('canvas-node-port')) return;
      highlightMessage({
        messageId: getChatFlowNodeSourceMessageId(node),
        sourceIndex: getChatFlowNodeSourceIndex(node)
      });
    });

    // 双击编辑
    g.addEventListener('dblclick', () => {
      editNodeContent(node.id);
    });

    // 右键菜单
    g.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showNodeContextMenu(e, node.id);
    });

    nodesLayer.appendChild(g);
  });
}

// 扩展初始化函数
const originalInitChatFlowCanvas = initChatFlowCanvas;
initChatFlowCanvas = function () {
  originalInitChatFlowCanvas();
  initChatFlowDragDrop();
  initEdgeConnection();
  initAutoSave();
};

// ==================== Phase 3+4: 完整功能实现 ====================

// 当前工具模式
chatFlowState.currentTool = 'select';
chatFlowState.selectedNodes = [];
chatFlowState.connectingFrom = null;

// 设置画布工具
function setCanvasTool(tool) {
  chatFlowState.currentTool = tool;

  // 更新工具按钮状态
  document.querySelectorAll('.canvas-tool-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tool === tool);
  });

  // 更新光标
  const canvas = document.getElementById('infiniteCanvas');
  if (canvas) {
    canvas.style.cursor = tool === 'connect' ? 'crosshair' : 'grab';
  }
}

// ==================== 拖拽功能 ====================

// 初始化 ChatFlow 拖拽功能
function initChatFlowDragDrop() {
  if (window._chatFlowDragDropInitialized) return;

  const messagesContainer = document.getElementById('messagesList');
  const container = document.getElementById('chatflowCanvasContainer');
  if (!messagesContainer || !container) return;

  window._chatFlowDragDropInitialized = true;
  console.log(' 初始化 ChatFlow 拖拽支持');

  messagesContainer.addEventListener('dragstart', (event) => {
    const dragHandle = event.target.closest('.canvas-message-action');
    const msgElement = dragHandle?.closest('.message');
    if (!dragHandle || !msgElement) {
      return;
    }

    const message = msgElement.__raiMessage;
    const messageIndex = appState.messages.indexOf(message);
    const messageId = getChatFlowMessageId(message);
    if (!message) return;

    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData('text/plain', JSON.stringify({
      type: 'message',
      index: messageIndex,
      messageId
    }));
    msgElement.classList.add('dragging');
  });

  messagesContainer.addEventListener('dragend', (event) => {
    const msgElement = event.target.closest('.message');
    msgElement?.classList.remove('dragging');
  });

  container.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    container.classList.add('drag-over');
  });

  container.addEventListener('dragleave', () => {
    container.classList.remove('drag-over');
  });

  container.addEventListener('drop', (e) => {
    e.preventDefault();
    container.classList.remove('drag-over');

    try {
      const rect = container.getBoundingClientRect();
      const x = (e.clientX - rect.left - chatFlowState.canvas.translateX) / chatFlowState.canvas.scale;
      const y = (e.clientY - rect.top - chatFlowState.canvas.translateY) / chatFlowState.canvas.scale;
      const dataStr = e.dataTransfer.getData('text/plain');
      let handled = false;

      if (dataStr) {
        try {
          const data = JSON.parse(dataStr);
          if (data?.type === 'message') {
            const messageIndex = Number(data.index);
            const message = data.messageId !== null && data.messageId !== undefined &&
              String(data.messageId).trim() !== '' && Number.isFinite(Number(data.messageId))
              ? appState.messages.find((item) => getChatFlowMessageId(item) === Number(data.messageId))
              : appState.messages[messageIndex];
            if (message) {
              createCanvasNode(message, x, y, {
                sourceIndex: messageIndex,
                messageId: data.messageId
              });
              handled = true;
            }
          } else if (data?.type === 'selected-text' && data.text) {
            createTextNode(data.text, x, y);
            handled = true;
          }
        } catch (parseError) {
          // 非结构化 JSON，继续按普通文本处理
        }
      }

      if (!handled) {
        const plainText = dataStr || e.dataTransfer.getData('text');
        if (plainText && plainText.trim()) {
          createTextNode(plainText.trim(), x, y);
        }
      }
    } catch (err) {
      console.error(' 处理拖拽数据失败:', err);
    }
  });
}

// ==================== 连线功能 ====================

// 初始化连线功能
function initEdgeConnection() {
  const canvasContainer = document.getElementById('chatflowCanvasContainer');
  const svg = document.getElementById('infiniteCanvas');
  if (!canvasContainer || !svg) return;

  // 获取画布坐标转换函数
  function getCanvasPoint(clientX, clientY) {
    const rect = canvasContainer.getBoundingClientRect();
    const x = (clientX - rect.left - chatFlowState.canvas.translateX) / chatFlowState.canvas.scale;
    const y = (clientY - rect.top - chatFlowState.canvas.translateY) / chatFlowState.canvas.scale;
    return { x, y };
  }

  // 修复: 支持选择模式和连线模式都能通过端口连线
  canvasContainer.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // 检查是否点击了节点端口
    const port = e.target.closest('.canvas-node-port');
    const nodeEl = e.target.closest('.canvas-node');

    if (port && nodeEl) {
      // 从端口开始连线（选择模式和连线模式都支持）
      if (chatFlowState.currentTool === 'connect' || chatFlowState.currentTool === 'select') {
        chatFlowState.connectingFrom = nodeEl.dataset.nodeId;
        const node = chatFlowState.nodes.find(n => n.id === chatFlowState.connectingFrom);
        if (node) {
          const previewLine = document.getElementById('edgePreviewLine');
          if (previewLine) {
            const startX = node.x + node.width / 2;
            const startY = node.y + node.height / 2;
            previewLine.setAttribute('x1', startX);
            previewLine.setAttribute('y1', startY);
            previewLine.setAttribute('x2', startX);
            previewLine.setAttribute('y2', startY);
            previewLine.style.display = 'block';
          }
        }
        e.stopPropagation();
      }
    } else if (chatFlowState.currentTool === 'connect' && nodeEl) {
      // 连线模式下点击节点任意位置也能开始连线
      chatFlowState.connectingFrom = nodeEl.dataset.nodeId;
      const node = chatFlowState.nodes.find(n => n.id === chatFlowState.connectingFrom);
      if (node) {
        const previewLine = document.getElementById('edgePreviewLine');
        if (previewLine) {
          const startX = node.x + node.width / 2;
          const startY = node.y + node.height / 2;
          previewLine.setAttribute('x1', startX);
          previewLine.setAttribute('y1', startY);
          previewLine.setAttribute('x2', startX);
          previewLine.setAttribute('y2', startY);
          previewLine.style.display = 'block';
        }
      }
    }
  });

  // 修复: 预览线跟随鼠标（改进坐标计算）
  canvasContainer.addEventListener('pointermove', (e) => {
    if (!chatFlowState.connectingFrom) return;

    const previewLine = document.getElementById('edgePreviewLine');
    if (previewLine) {
      const point = getCanvasPoint(e.clientX, e.clientY);
      previewLine.setAttribute('x2', point.x);
      previewLine.setAttribute('y2', point.y);
    }
  });

  canvasContainer.addEventListener('pointerup', (e) => {
    if (!chatFlowState.connectingFrom) return;

    const previewLine = document.getElementById('edgePreviewLine');
    if (previewLine) {
      previewLine.style.display = 'none';
    }

    const nodeEl = e.target.closest('.canvas-node');
    if (nodeEl && nodeEl.dataset.nodeId !== chatFlowState.connectingFrom) {
      createEdge(chatFlowState.connectingFrom, nodeEl.dataset.nodeId);
    }

    chatFlowState.connectingFrom = null;
  });

}


// 创建边
function createEdge(fromId, toId, label = '') {
  const edgeId = `edge-${Date.now()}`;
  const edge = {
    id: edgeId,
    from: fromId,
    to: toId,
    label: label
  };

  chatFlowState.edges.push(edge);
  renderEdges();
  saveFlowState();
  console.log(' 已创建画布连线');
}

// 渲染所有边
function renderEdges() {
  const edgesLayer = document.getElementById('edgesLayer');
  if (!edgesLayer) return;

  edgesLayer.innerHTML = '';

  chatFlowState.edges.forEach(edge => {
    const fromNode = chatFlowState.nodes.find(n => n.id === edge.from);
    const toNode = chatFlowState.nodes.find(n => n.id === edge.to);

    if (!fromNode || !toNode) return;

    const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('class', 'canvas-edge');
    g.setAttribute('data-edge-id', edge.id);

    // 计算起点和终点
    const x1 = fromNode.x + fromNode.width / 2;
    const y1 = fromNode.y + fromNode.height;
    const x2 = toNode.x + toNode.width / 2;
    const y2 = toNode.y;

    // 贝塞尔曲线
    const midY = (y1 + y2) / 2;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`);
    path.setAttribute('stroke', 'var(--text-tertiary)');
    path.setAttribute('stroke-width', '2');
    path.setAttribute('fill', 'none');
    path.setAttribute('marker-end', 'url(#arrowhead)');
    g.appendChild(path);

    // 标签 - 修复字体太粗问题
    if (edge.label) {
      const labelX = (x1 + x2) / 2;
      const labelY = midY;
      const labelText = String(edge.label || '');
      const labelWidth = Math.max(44, Math.min(180, labelText.length * 13 + 20));

      const labelBg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      labelBg.setAttribute('class', 'canvas-edge-label-bg');
      labelBg.setAttribute('x', labelX - labelWidth / 2);
      labelBg.setAttribute('y', labelY - 10);
      labelBg.setAttribute('width', String(labelWidth));
      labelBg.setAttribute('height', '20');
      labelBg.setAttribute('rx', '4');
      g.appendChild(labelBg);

      const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      text.setAttribute('class', 'canvas-edge-label');
      text.setAttribute('x', labelX);
      text.setAttribute('y', labelY + 4);
      text.setAttribute('text-anchor', 'middle');
      text.setAttribute('font-size', '11');
      text.textContent = labelText;
      g.appendChild(text);
    }

    // 修复: 右键菜单删除（替代双击删除）
    g.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showEdgeContextMenu(e, edge.id);
    });

    // 删除模式点击删除
    g.addEventListener('click', () => {
      if (chatFlowState.currentTool === 'delete') {
        removeCanvasEdge(edge.id);
      }
    });

    edgesLayer.appendChild(g);
  });
}

// 新增: 边的右键菜单
function removeCanvasEdge(edgeId) {
  if (chatFlowState.edges.some(edge => edge.id === edgeId && edge.mindMapId)) {
    showToast(isChineseLanguage(appState.language) ? '请在导图中更改上级节点' : 'Change the parent in the mind map');
    return;
  }
  chatFlowState.edges = chatFlowState.edges.filter(edge => edge.id !== edgeId);
  renderEdges();
  saveFlowState();
}

function showEdgeContextMenu(e, edgeId) {
  // 移除已有菜单
  document.querySelectorAll('.edge-context-menu').forEach(el => el.remove());

  const menu = document.createElement('div');
  menu.className = 'edge-context-menu';
  menu.style.cssText = `
        position: fixed;
        left: ${e.clientX}px;
        top: ${e.clientY}px;
        background: var(--bg-secondary);
        border: 1px solid var(--border-color);
        border-radius: 8px;
        padding: 4px 0;
        min-width: 100px;
        box-shadow: 0 4px 16px rgba(0,0,0,0.3);
        z-index: 1000;
      `;

  const deleteItem = document.createElement('div');
  deleteItem.style.cssText = 'padding: 8px 16px; cursor: pointer; font-size: 13px; color: var(--text-secondary);';
  deleteItem.textContent = isChineseLanguage(appState.language) ? '删除连线' : 'Delete Connection';
  deleteItem.addEventListener('mouseenter', () => {
    deleteItem.style.background = 'var(--bg-hover)';
    deleteItem.style.color = 'var(--text-primary)';
  });
  deleteItem.addEventListener('mouseleave', () => {
    deleteItem.style.background = 'transparent';
    deleteItem.style.color = 'var(--text-secondary)';
  });
  deleteItem.addEventListener('click', () => {
    removeCanvasEdge(edgeId);
    menu.remove();
  });
  menu.appendChild(deleteItem);

  document.body.appendChild(menu);

  // 点击其他地方关闭菜单
  setTimeout(() => {
    document.addEventListener('click', function closeMenu() {
      menu.remove();
      document.removeEventListener('click', closeMenu);
    }, { once: true });
  }, 100);
}


// ==================== 便签功能 ====================

function addStickyNote() {
  const nodeId = `sticky-${Date.now()}`;
  const node = {
    id: nodeId,
    type: 'sticky',
    content: isChineseLanguage(appState.language) ? '双击编辑便签...' : 'Double click to edit...',
    fullContent: '',
    x: 100 - chatFlowState.canvas.translateX / chatFlowState.canvas.scale,
    y: 100 - chatFlowState.canvas.translateY / chatFlowState.canvas.scale,
    width: 150,
    height: 100,
    color: '#f5d547'
  };

  chatFlowState.nodes.push(node);
  renderCanvasNodes();
  saveFlowState();

  // 创建后立即进入编辑模式
  setTimeout(() => {
    editNodeInline(nodeId);
  }, 100);
}

// ==================== 删除节点 ====================

function removeCanvasNodes(ids) {
  const schema = window.RAIInteractiveVisualSchema;
  const deleted = new Set(ids);
  const maps = new Set(chatFlowState.nodes.filter(node => node.mindMap && deleted.has(node.id)).map(node => node.mindMap.id));
  let state = getCurrentCanvasStatePayload();
  for (const id of maps) {
    const { spec, proposal } = schema.readMindMap(state, id);
    const surviving = spec.nodes.filter(node => !deleted.has(`mindmap:${id}:${node.id}`));
    if (!surviving.length) continue;
    const present = new Set(surviving.map(node => node.id));
    // Promote the first surviving top-level branch if the root was deleted.
    const root = surviving.find(node => node.parentId === null) || surviving.find(node => !present.has(node.parentId));
    const nodes = surviving.map(node => {
      if (node === root) return { ...node, parentId: null };
      let parentId = node.parentId;
      while (parentId && !present.has(parentId)) parentId = spec.nodes.find(item => item.id === parentId).parentId;
      return { ...node, parentId: parentId || root.id };
    });
    state = schema.projectMindMap(state, { ...spec, nodes }, proposal);
  }
  chatFlowState.nodes = state.nodes.filter(node => !deleted.has(node.id));
  chatFlowState.edges = state.edges.filter(edge => !deleted.has(edge.from) && !deleted.has(edge.to));
  renderCanvasNodes();
  renderEdges();
  saveFlowState();
}

function deleteSelectedNodes() {
  const selected = chatFlowState.nodes.filter(n =>
    document.querySelector(`.canvas-node[data-node-id="${n.id}"].selected`)
  );

  if (selected.length === 0) {
    alert(isChineseLanguage(appState.language) ? '请先选择要删除的节点' : 'Please select nodes to delete');
    return;
  }

  const confirmMsg = isChineseLanguage(appState.language)
    ? `确定删除 ${selected.length} 个节点？`
    : `Delete ${selected.length} nodes?`;

  if (!confirm(confirmMsg)) return;

  removeCanvasNodes(selected.map(node => node.id));
}

// ==================== AI 拆解 ====================

async function aiDecomposeSelected() {
  const selected = document.querySelector('.canvas-node.selected');
  if (!selected) {
    alert(isChineseLanguage(appState.language) ? '请先选择一个节点进行拆解' : 'Please select a node to decompose');
    return;
  }

  const nodeId = selected.dataset.nodeId;
  const node = chatFlowState.nodes.find(n => n.id === nodeId);
  if (!node) return;
  const generation = appState.sessionNavigationGeneration;
  const baseline = canvasGraphKey();
  if (node.mindMap) {
    stageDecisionPrompt(isChineseLanguage(appState.language)
      ? `请在导图 ${node.mindMap.id} 中为“${node.content}”添加分支，保留其他节点。`
      : `Expand “${node.content}” in mind map ${node.mindMap.id}. Keep the other branches.`);
    return;
  }

  try {
    const response = await fetch(`${API_BASE}/chat/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${appState.token}`
      },
      body: JSON.stringify({
        messages: [{
          role: 'user',
          content: `请将以下内容拆解成3-5个要点，每个要点用一行表示，不需要编号：\n\n${node.fullContent || node.content}`
        }],
	        model: 'deepseek-v4.1-flash',
	        reasoningProfile: normalizeReasoningProfile(appState.reasoningProfile),
	        promptTimeContext: getUserTimeContext(),
	        memoryMode: 'off',
	        skipUserSave: true,
	        stream: false
      })
    });

    if (!response.ok) throw new Error('API 请求失败');

    const result = await response.json();
    if (generation !== appState.sessionNavigationGeneration || !chatFlowState.isOpen || baseline !== canvasGraphKey()) return;
    const points = result.content.split('\n').filter(l => l.trim());

    // 为每个要点创建子节点
    points.forEach((point, i) => {
      const childNode = {
        id: `node-${Date.now()}-${i}`,
        type: 'assistant',
        content: point.slice(0, 100),
        fullContent: point,
        x: node.x + (i - points.length / 2) * 220,
        y: node.y + 150,
        width: 180,
        height: 80
      };
      chatFlowState.nodes.push(childNode);
      createEdge(nodeId, childNode.id, isChineseLanguage(appState.language) ? '拆解' : 'Breakdown');
    });

    renderCanvasNodes();
    renderEdges();
    saveFlowState();

  } catch (error) {
    console.error('AI 拆解失败:', error);
    alert(isChineseLanguage(appState.language) ? 'AI 拆解失败，请重试' : 'AI decomposition failed, please retry');
  }
}

// ==================== 自动布局 ====================

function autoLayoutNodes() {
  if (chatFlowState.nodes.length === 0) return;

  layoutChatFlowNodesGrid();

  renderCanvasNodes();
  renderEdges();
  saveFlowState();
  fitChatFlowCanvasToNodes();
}

// ==================== 双向高亮 ====================

async function highlightMessage(reference = {}) {
  // 清除所有高亮
  document.querySelectorAll('.chatflow-message.highlighted').forEach(el => {
    el.classList.remove('highlighted');
  });

  // 高亮对应消息
  const normalizedReference = typeof reference === 'object' && reference !== null
    ? reference
    : { sourceIndex: reference };
  if (appState.messageHistory?.hasMoreOlder && !findChatFlowMessageElement(normalizedReference) &&
      !await loadOlderSessionMessages({ loadAll: true })) return;
  const msgEl = findChatFlowMessageElement(normalizedReference);
  if (msgEl) {
    msgEl.classList.add('highlighted');
    msgEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

function highlightNode(nodeId) {
  // 清除所有高亮
  document.querySelectorAll('.canvas-node.highlighted').forEach(el => {
    el.classList.remove('highlighted');
  });

  // 高亮对应节点
  const nodeEl = document.querySelector(`.canvas-node[data-node-id="${nodeId}"]`);
  if (nodeEl) {
    nodeEl.classList.add('highlighted');
  }
}

// ==================== 导出功能 ====================

function toggleExportMenu() {
  const menu = document.getElementById('canvasExportMenu');
  if (menu) {
    menu.classList.toggle('active');
  }
}

async function exportCanvas(format) {
  toggleExportMenu();

  switch (format) {
    case 'json':
      exportAsJSON();
      break;
    case 'mermaid':
      exportAsMermaid();
      break;
    case 'png':
    case 'svg':
      await exportAsImage(format);
      break;
  }
}

function exportAsJSON() {
  const data = {
    nodes: chatFlowState.nodes,
    edges: chatFlowState.edges,
    messages: chatFlowState.messages,
    exportedAt: new Date().toISOString()
  };

  downloadFile(
    JSON.stringify(data, null, 2),
    `chatflow-${Date.now()}.json`,
    'application/json'
  );
}

function exportAsMermaid() {
  let mermaid = 'graph TD\n';

  // 添加节点
  chatFlowState.nodes.forEach(node => {
    const label = node.content.replace(/"/g, "'").slice(0, 50);
    const shape = node.type === 'user' ? `[${label}]` : `(${label})`;
    mermaid += `  ${node.id}${shape}\n`;
  });

  // 添加连线
  chatFlowState.edges.forEach(edge => {
    const arrow = edge.label ? `-->|${edge.label}|` : '-->';
    mermaid += `  ${edge.from} ${arrow} ${edge.to}\n`;
  });

  downloadFile(mermaid, `chatflow-${Date.now()}.mmd`, 'text/plain');

  // 也复制到剪贴板
  navigator.clipboard?.writeText(mermaid).then(() => {
    showToast(isChineseLanguage(appState.language) ? 'Mermaid 代码已复制到剪贴板' : 'Mermaid code copied to clipboard');
  }).catch(() => {});
}

async function exportAsImage(format) {
  const svg = document.getElementById('infiniteCanvas');
  if (!svg) return;

  // 克隆 SVG
  const clone = svg.cloneNode(true);
  clone.setAttribute('width', '2000');
  clone.setAttribute('height', '1500');

  if (format === 'svg') {
    const svgData = new XMLSerializer().serializeToString(clone);
    downloadFile(svgData, `chatflow-${Date.now()}.svg`, 'image/svg+xml');
  } else {
    // PNG 导出需要 canvas
    const svgData = new XMLSerializer().serializeToString(clone);
    const canvas = document.createElement('canvas');
    canvas.width = 2000;
    canvas.height = 1500;
    const ctx = canvas.getContext('2d');

    const img = new Image();
    img.addEventListener('load', () => {
      ctx.fillStyle = '#1a1a1a';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0);
      canvas.toBlob(blob => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `chatflow-${Date.now()}.png`;
        a.click();
        URL.revokeObjectURL(url);
      });
    }, { once: true });
    img.src = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svgData)));
  }
}

// ==================== 节点编辑 ====================

function editNodeContent(nodeId) {
  editNodeInline(nodeId);
}

/**
 * 内联编辑节点内容（使用网页模态框代替浏览器 prompt）
 */
function editNodeInline(nodeId) {
  const node = chatFlowState.nodes.find(n => n.id === nodeId);
  if (!node) return;

  // 移除已有的编辑模态框
  document.querySelectorAll('.node-edit-modal').forEach(el => el.remove());

  // 计算模态框位置（在节点附近）
  const canvasContainer = document.getElementById('chatflowCanvasContainer');
  const canvasRect = canvasContainer?.getBoundingClientRect() || { left: 0, top: 0 };
  const nodeScreenX = canvasRect.left + node.x * chatFlowState.canvas.scale + chatFlowState.canvas.translateX;
  const nodeScreenY = canvasRect.top + node.y * chatFlowState.canvas.scale + chatFlowState.canvas.translateY;

  // 创建模态框
  const modal = document.createElement('div');
  modal.className = 'node-edit-modal';
  modal.style.cssText = `
    position: fixed;
    left: ${Math.min(Math.max(nodeScreenX, 20), window.innerWidth - 320)}px;
    top: ${Math.min(Math.max(nodeScreenY, 20), window.innerHeight - 200)}px;
    width: 300px;
    background: var(--bg-secondary);
    border: 1px solid var(--border-color);
    border-radius: 12px;
    padding: 16px;
    box-shadow: 0 8px 32px rgba(0,0,0,0.4);
    z-index: 2000;
    animation: menuFadeIn 0.15s ease-out;
  `;

  // 标题
  const title = document.createElement('div');
  title.style.cssText = 'font-size: 14px; font-weight: 600; color: var(--text-primary); margin-bottom: 12px;';

  if (node.type === 'sticky') {
    title.textContent = isChineseLanguage(appState.language) ? '编辑便签' : 'Edit Sticky Note';
  } else {
    title.textContent = isChineseLanguage(appState.language) ? '编辑节点' : 'Edit Node';
  }

  modal.appendChild(title);

  // 文本输入框
  const textarea = document.createElement('textarea');
  textarea.style.cssText = `
    width: 100%;
    min-height: 100px;
    max-height: 200px;
    background: var(--bg-tertiary);
    border: 1px solid var(--border-color);
    border-radius: 8px;
    padding: 10px;
    color: var(--text-primary);
    font-size: 13px;
    font-family: inherit;
    resize: vertical;
    outline: none;
    line-height: 1.5;
  `;
  textarea.value = node.fullContent || node.content || '';
  if (node.mindMap) textarea.maxLength = window.RAIInteractiveVisualSchema.limits.maxLabelLength;
  textarea.placeholder = node.type === 'sticky'
    ? (isChineseLanguage(appState.language) ? '输入便签内容...' : 'Enter note content...')
    : (isChineseLanguage(appState.language) ? '输入节点内容...' : 'Enter node content...');
  modal.appendChild(textarea);

  // 按钮容器
  const btnContainer = document.createElement('div');
  btnContainer.style.cssText = 'display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px;';

  // 取消按钮
  const cancelBtn = document.createElement('button');
  cancelBtn.style.cssText = `
    padding: 8px 16px;
    background: transparent;
    border: 1px solid var(--border-color);
    border-radius: 6px;
    color: var(--text-secondary);
    font-size: 13px;
    cursor: pointer;
    transition: all 0.2s;
  `;
  cancelBtn.textContent = isChineseLanguage(appState.language) ? '取消' : 'Cancel';
  cancelBtn.addEventListener('click', () => modal.remove());
  cancelBtn.addEventListener('mouseenter', () => cancelBtn.style.background = 'var(--bg-hover)');
  cancelBtn.addEventListener('mouseleave', () => cancelBtn.style.background = 'transparent');
  btnContainer.appendChild(cancelBtn);

  // 保存按钮
  const saveBtn = document.createElement('button');
  saveBtn.style.cssText = `
    padding: 8px 16px;
    background: var(--color-saturn-yellow);
    border: none;
    border-radius: 6px;
    color: #000;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s;
  `;
  saveBtn.textContent = i18nText('node-edit-save', isChineseLanguage(appState.language) ? '保存' : 'Save');
  saveBtn.addEventListener('click', () => {
    if (!chatFlowState.isOpen || !chatFlowState.nodes.includes(node)) {
      modal.remove();
      return;
    }
    const newContent = textarea.value.trim();
    if (node.mindMap) {
      try {
        window.RAIInteractiveVisualSchema.readMindMap({ nodes: chatFlowState.nodes.map(item =>
          item === node ? { ...item, content: newContent } : item) }, node.mindMap.id);
      } catch (_) {
        showToast(isChineseLanguage(appState.language) ? '请使用非空单行名称' : 'Use a nonempty single-line label');
        return;
      }
    }
    if (newContent) {
      node.content = newContent.slice(0, 200);
      node.fullContent = newContent;
    } else {
      node.content = '';
      node.fullContent = '';
    }
    renderCanvasNodes();
    renderEdges();
    saveFlowState();
    modal.remove();
  });
  saveBtn.addEventListener('mouseenter', () => saveBtn.style.opacity = '0.9');
  saveBtn.addEventListener('mouseleave', () => saveBtn.style.opacity = '1');
  btnContainer.appendChild(saveBtn);

  modal.appendChild(btnContainer);

  document.body.appendChild(modal);

  // 自动聚焦输入框
  setTimeout(() => {
    textarea.focus();
    textarea.select();
  }, 50);

  // 按 Escape 关闭
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      modal.remove();
    } else if (e.key === 'Enter' && e.ctrlKey) {
      // Ctrl+Enter 保存
      saveBtn.click();
    }
  });

  // 点击外部关闭
  setTimeout(() => {
    const closeOnClickOutside = (e) => {
      if (!modal.contains(e.target)) {
        modal.remove();
        document.removeEventListener('mousedown', closeOnClickOutside);
      }
    };
    document.addEventListener('mousedown', closeOnClickOutside);
  }, 100);
}

// ==================== 右键上下文菜单 ====================

function showNodeContextMenu(e, nodeId) {
  // 移除已有菜单
  document.querySelectorAll('.node-context-menu').forEach(el => el.remove());

  const menu = document.createElement('div');
  menu.className = 'node-context-menu';
  menu.style.cssText = `
        position: fixed;
        left: ${e.clientX}px;
        top: ${e.clientY}px;
        background: var(--bg-secondary);
        border: 1px solid var(--border-color);
        border-radius: 8px;
        padding: 4px 0;
        min-width: 140px;
        box-shadow: 0 4px 16px rgba(0,0,0,0.3);
        z-index: 1000;
      `;

  const menuItems = [
    { text: isChineseLanguage(appState.language) ? '编辑内容' : 'Edit Content', action: () => editNodeContent(nodeId) },
    { text: isChineseLanguage(appState.language) ? '添加注释' : 'Add Annotation', action: () => addAnnotationToNode(nodeId) },
    { text: isChineseLanguage(appState.language) ? '删除节点' : 'Delete Node', action: () => deleteNode(nodeId) }
  ];

  menuItems.forEach(item => {
    const menuItem = document.createElement('div');
    menuItem.className = 'context-menu-item';
    menuItem.style.cssText = 'padding: 8px 16px; cursor: pointer; font-size: 13px; color: var(--text-secondary);';
    menuItem.textContent = item.text;
    menuItem.addEventListener('mouseenter', () => {
      menuItem.style.background = 'var(--bg-hover)';
      menuItem.style.color = 'var(--text-primary)';
    });
    menuItem.addEventListener('mouseleave', () => {
      menuItem.style.background = 'transparent';
      menuItem.style.color = 'var(--text-secondary)';
    });
    menuItem.addEventListener('click', () => {
      item.action();
      menu.remove();
    });
    menu.appendChild(menuItem);
  });

  document.body.appendChild(menu);

  // 点击其他地方关闭菜单
  setTimeout(() => {
    document.addEventListener('click', function closeMenu() {
      menu.remove();
      document.removeEventListener('click', closeMenu);
    }, { once: true });
  }, 100);
}

// 添加注释到节点旁边
function addAnnotationToNode(targetNodeId) {
  const targetNode = chatFlowState.nodes.find(n => n.id === targetNodeId);
  if (!targetNode) return;

  const promptMsg = isChineseLanguage(appState.language) ? '输入注释内容:' : 'Enter annotation:';
  const annotationText = prompt(promptMsg);
  if (!annotationText || !annotationText.trim()) return;

  const stickyId = `sticky-${Date.now()}`;
  const sticky = {
    id: stickyId,
    type: 'sticky',
    content: annotationText.trim(),
    fullContent: annotationText.trim(),
    x: targetNode.x + targetNode.width + 20,
    y: targetNode.y,
    width: 120,
    height: 80,
    color: '#f5d547',
    attachedTo: targetNodeId // 吸附关系
  };

  chatFlowState.nodes.push(sticky);
  // 创建连线表示关联
  createEdge(targetNodeId, stickyId, isChineseLanguage(appState.language) ? '注释' : 'Annotation');
  renderCanvasNodes();
  saveFlowState();
}

// 删除单个节点
function deleteNode(nodeId) {
  const confirmMsg = isChineseLanguage(appState.language) ? '确定删除此节点？' : 'Delete this node?';
  if (!confirm(confirmMsg)) return;
  removeCanvasNodes([nodeId]);
}

// ==================== 连线标签预设菜单 ====================

function showEdgeLabelMenu(edgeId, x, y) {
  // 移除已有菜单
  document.querySelectorAll('.edge-label-menu').forEach(el => el.remove());

  const menu = document.createElement('div');
  menu.className = 'edge-label-menu';
  menu.style.cssText = `
        position: fixed;
        left: ${x}px;
        top: ${y}px;
        background: var(--bg-secondary);
        border: 1px solid var(--border-color);
        border-radius: 8px;
        padding: 4px 0;
        min-width: 100px;
        box-shadow: 0 4px 16px rgba(0,0,0,0.3);
        z-index: 1000;
      `;

  const presetLabels = isChineseLanguage(appState.language)
    ? ['导致', '包含', '反驳', '举例', '下一步', '自定义...']
    : ['Caused by', 'Includes', 'Refutes', 'Example', 'Next Step', 'Custom...'];

  presetLabels.forEach(label => {
    const item = document.createElement('div');
    item.style.cssText = 'padding: 8px 16px; cursor: pointer; font-size: 13px; color: var(--text-secondary);';
    item.textContent = label;
    item.addEventListener('mouseenter', () => {
      item.style.background = 'var(--bg-hover)';
      item.style.color = 'var(--text-primary)';
    });
    item.addEventListener('mouseleave', () => {
      item.style.background = 'transparent';
      item.style.color = 'var(--text-secondary)';
    });
    item.addEventListener('click', () => {
      let finalLabel = label;
      const customLabel = isChineseLanguage(appState.language) ? '自定义...' : 'Custom...';
      const promptMsg = isChineseLanguage(appState.language) ? '输入连线标签:' : 'Enter edge label:';

      if (label === customLabel) {
        finalLabel = prompt(promptMsg) || '';
      }

      const edge = chatFlowState.edges.find(e => e.id === edgeId);
      if (edge) {
        edge.label = finalLabel;
        renderEdges();
        saveFlowState();
      }
      menu.remove();
    });
    menu.appendChild(item);
  });

  document.body.appendChild(menu);

  setTimeout(() => {
    document.addEventListener('click', function closeMenu() {
      menu.remove();
      document.removeEventListener('click', closeMenu);
    }, { once: true });
  }, 100);
}

// 修改 createEdge 以显示标签菜单
const originalCreateEdge = createEdge;
createEdge = function (fromId, toId, label = '') {
  originalCreateEdge(fromId, toId, label);

  // 如果没有传入标签，显示预设菜单
  if (!label) {
    const toNode = chatFlowState.nodes.find(n => n.id === toId);
    if (toNode) {
      const canvasRect = document.getElementById('chatflowCanvasContainer')?.getBoundingClientRect();
      if (canvasRect) {
        const x = canvasRect.left + (toNode.x + toNode.width / 2) * chatFlowState.canvas.scale + chatFlowState.canvas.translateX;
        const y = canvasRect.top + toNode.y * chatFlowState.canvas.scale + chatFlowState.canvas.translateY;
        const lastEdge = chatFlowState.edges[chatFlowState.edges.length - 1];
        if (lastEdge) {
          showEdgeLabelMenu(lastEdge.id, x, y);
        }
      }
    }
  }
};

// ==================== 自动保存 ====================

let autoSaveInterval = null;

function initAutoSave() {
  // Canvas mutations already enqueue revision-aware saves. A polling save would
  // create revisions without user changes and race with session navigation.
}

// ==================== 结构回传 (序列化到 Prompt) ====================

/**
 * 将画布内容序列化为 LLM 可理解的文本格式
 * 包含：所有节点、便签、连线关系及标签
 */
