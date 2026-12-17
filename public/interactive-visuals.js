(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./interactive-visual-schema'), require('./interactive-controls'));
  else root.RAIInteractiveVisuals = factory(root.RAIInteractiveVisualSchema, root.RAIInteractiveControls);
})(typeof window === 'object' ? window : globalThis, function (schema, formControls) {
  'use strict';
  let nextId = 0;

  function scanBlocks(content, live = false) {
    if (typeof content !== 'string' || content.length > schema.limits.maxContentLength) return [];
    const fences = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r\n|\n|\r|$)/gm;
    const blocks = [];
    let open = null, match;
    while ((match = fences.exec(content))) {
      if (!open) {
        open = {
          marker: match[1], start: match.index, bodyStart: fences.lastIndex,
          visual: match[1] === '```' && match[2].trim() === 'rai_visual'
        };
      } else if (match[1][0] === open.marker[0] && match[1].length >= open.marker.length && !match[2].trim()) {
        if (open.visual && blocks.length < schema.limits.maxBlocks) {
          const spec = schema.parse(content.slice(open.bodyStart, match.index));
          if (spec) {
            const end = match.index + match[0].replace(/(?:\r\n|\n|\r)$/, '').length;
            blocks.push({ spec, raw: content.slice(open.start, end), start: open.start, end });
          }
        }
        open = null;
      }
    }
    if (live && open?.visual) blocks.push({ start: open.start, end: content.length });
    return blocks;
  }

  function parseBlocks(content) {
    return scanBlocks(content).map(({ spec, raw }) => ({ spec, raw }));
  }

  function stripBlocks(content, live = false) {
    if (typeof content !== 'string') return '';
    let output = '', start = 0;
    for (const block of scanBlocks(content, live)) {
      output += content.slice(start, block.start);
      start = block.end;
    }
    return output + content.slice(start);
  }

  function segments(content) {
    const result = [];
    let start = 0;
    for (const block of scanBlocks(content)) {
      if (block.start > start) result.push({ text: content.slice(start, block.start) });
      result.push({ spec: block.spec });
      start = block.end;
    }
    if (start < content.length) result.push({ text: content.slice(start) });
    return result;
  }

  const keyFor = spec => spec.id || `${spec.type}:${spec.title}`;
  function isFinal(message) {
    if (message.is_live_stream || message.stream_draft_status && message.stream_draft_status !== 'done') return false;
    let trace = message.process_trace;
    if (typeof trace === 'string' && trace) {
      try { trace = JSON.parse(trace); } catch (_) { return false; }
    }
    return !trace?.interrupted && !trace?.failure && trace?.regeneration?.state !== 'previous_collapsed';
  }

  function collectLatest(messages, messageKey, answerText) {
    const result = new Map();
    for (const message of messages || []) {
      if (message.role !== 'assistant' || typeof message.content !== 'string' || !message.content.includes('rai_visual') || !isFinal(message)) continue;
      const content = answerText ? answerText(message) : message.content;
      for (const { spec } of parseBlocks(content)) {
        const key = keyFor(spec);
        result.delete(key);
        if (spec.type !== 'remove') result.set(key, { spec, sourceId: message.id ?? null,
          sourceKey: typeof messageKey === 'function' ? messageKey(message) : message.id ?? null });
        while (result.size > schema.limits.maxBlocks) result.delete(result.keys().next().value);
      }
    }
    return Array.from(result.values());
  }

  function mountMindMap(container, original, { language, map }) {
    const doc = container.ownerDocument;
    const english = /^en/i.test(language || doc.documentElement.lang);
    const t = (zh, en, traditional = zh) => english ? en : language === 'zh-TW' ? traditional : zh;
    const el = (tag, name, text) => {
      const element = doc.createElement(tag);
      element.className = name;
      if (text !== undefined) element.textContent = text;
      return element;
    };
    const root = el('section', 'rai-visual rai-map');
    root.dataset.visualType = 'mindmap';
    root.dataset.mapId = original.id;
    container.appendChild(root);
    const button = (label, action, fn, disabled = false) => {
      const control = el('button', 'rai-visual-button', label);
      control.type = 'button';
      control.disabled = disabled;
      control.dataset.action = action;
      control.addEventListener('click', () => { if (root.contains(control) && map?.current()) fn(); });
      return control;
    };
    const nodeById = (spec, id) => spec.nodes.find(node => node.id === id);
    function cardText(card) {
      let text = '↗ ' + card.title;
      if (card.type === 'budget') {
        const total = schema.calculateBudget(card.budget, card.items.map(item => item.value)).total;
        text += ` · ${total} / ${card.budget} ${card.unit}`;
      } else if (card.type === 'checklist') {
        text += ` · ${card.items.filter(item => item.checked).length} / ${card.items.length}`;
      }
      return text;
    }
    function updateCard(card) {
      for (const link of root.querySelectorAll('[data-card-id]')) {
        if (link.dataset.cardId === card.id) link.textContent = cardText(card);
      }
    }
    function tree(spec, interactive = false) {
      const graph = el('div', 'rai-map-tree');
      graph.setAttribute('aria-label', spec.title);
      function branch(node, depth) {
        const group = el('div', 'rai-map-branch');
        if (depth > 6) group.classList.add('is-deep');
        const label = interactive ? button(node.label, 'select', () => {
          map.selected = node.id;
          render();
          root.querySelector('.rai-map-node[aria-pressed="true"]')?.focus({ preventScroll: true });
        }, !!map.draft) : el('span', '', node.label);
        label.classList.add('rai-map-node');
        label.dataset.node = node.id;
        if (interactive) label.setAttribute('aria-pressed', String(node.id === map.selected));
        group.appendChild(label);
        if (node.cardId) {
          const card = map?.cards.find(card => card.id === node.cardId);
          const link = interactive && card ? button(cardText(card), 'card', () => map.openCard(card.id))
            : el('span', '', '↗ ' + (card?.title || node.cardId));
          link.classList.add('rai-map-card');
          if (interactive && card) link.dataset.cardId = card.id;
          group.appendChild(link);
        }
        for (const child of spec.nodes.filter(item => item.parentId === node.id)) group.appendChild(branch(child, depth + 1));
        return group;
      }
      graph.appendChild(branch(spec.nodes.find(item => item.parentId === null), 0));
      return graph;
    }

    function inspector(spec, node, blocked) {
      const editor = el('form', 'rai-map-editor');
      const draft = map.draft || { ...node };
      let title;
      if (draft.parentId === null) {
        title = el('input', 'rai-control-input');
        title.setAttribute('aria-label', t('导图标题', 'Map title', '心智圖標題'));
        title.maxLength = schema.limits.maxTitleLength;
        title.required = true;
        title.value = map.draftTitle ?? spec.title;
        title.addEventListener('input', () => { map.draftTitle = title.value; change(); });
        const caption = el('label', 'rai-map-field', title.getAttribute('aria-label'));
        caption.appendChild(title);
        editor.appendChild(caption);
      }
      const input = el('input', 'rai-control-input');
      input.setAttribute('aria-label', t('节点名称', 'Node label', '節點名稱'));
      input.value = draft.label;
      input.maxLength = schema.limits.maxLabelLength;
      input.required = true;
      const caption = el('label', 'rai-map-field', input.getAttribute('aria-label'));
      caption.appendChild(input);
      editor.appendChild(caption);
      const subtree = new Set([node.id]);
      for (const id of subtree) {
        for (const child of spec.nodes) {
          if (child.parentId === id) subtree.add(child.id);
        }
      }
      const choices = (title, options, selected, update) => {
        const label = el('label', 'rai-map-field', title);
        const select = el('select', 'rai-control-select');
        for (const [id, text] of options) {
          const option = el('option', '', text);
          option.value = id;
          select.appendChild(option);
        }
        select.value = selected;
        select.addEventListener('change', () => { update(select.value); change(); });
        label.appendChild(select);
        editor.appendChild(label);
      };
      if (draft.parentId !== null) choices(t('上级', 'Parent', '上層'),
        spec.nodes.filter(item => map.adding || !subtree.has(item.id)).map(item => [item.id, item.label]),
        draft.parentId, value => { draft.parentId = value; });
      if (map.cards.length || draft.cardId) {
        const options = [['', t('无', 'None', '無')], ...map.cards.map(card => [card.id, card.title])];
        if (draft.cardId && !map.cards.some(card => card.id === draft.cardId)) options.push([draft.cardId, draft.cardId]);
        choices(t('关联卡片', 'Link card', '關聯卡片'), options, draft.cardId || '', value => {
          if (value) draft.cardId = value;
          else delete draft.cardId;
        });
      }
      const actions = el('div', 'rai-visual-actions');
      const save = el('button', 'rai-visual-button', t('保存', 'Save', '儲存'));
      save.type = 'submit';
      save.dataset.action = 'save';
      const cancel = button(t('取消', 'Cancel'), 'cancel', () => {
        map.draft = null;
        map.draftTitle = null;
        map.adding = false;
        render();
      });
      const add = button(t('+ 分支', '+ Branch'), 'add', () => {
        let index = 1;
        while (nodeById(spec, 'branch-' + index)) index++;
        map.draft = { id: 'branch-' + index, parentId: node.id, label: '' };
        map.adding = true;
        render();
        root.querySelector('input').focus();
      }, spec.nodes.length >= schema.limits.maxNodes);
      const remove = button(t('删除分支', 'Delete branch', '刪除分支'), 'delete', () => {
        map.selected = node.parentId;
        map.edit({ ...spec, nodes: spec.nodes.filter(item => !subtree.has(item.id)) });
      });
      const error = el('div', 'rai-visual-error');
      error.setAttribute('role', 'alert');
      function updateActions() {
        save.hidden = cancel.hidden = !map.draft;
        add.hidden = !!map.draft;
        remove.hidden = !!map.draft || node.parentId === null;
        for (const label of root.querySelectorAll('button.rai-map-node')) label.disabled = !!map.draft;
        if (map.draft) {
          for (const control of root.querySelectorAll('.rai-map-toolbar button, .rai-map-review button')) control.disabled = true;
        }
      }
      function change() {
        draft.label = input.value;
        map.draft = draft;
        error.hidden = true;
        updateActions();
      }
      input.addEventListener('input', change);
      editor.addEventListener('submit', event => {
        event.preventDefault();
        if (!map.current() || !map.draft || blocked || !root.contains(editor) || map.render !== render) return;
        const nodes = map.adding ? [...spec.nodes, draft] : spec.nodes.map(item => item.id === node.id ? draft : item);
        const next = schema.validate({ ...spec, title: title?.value ?? spec.title, nodes });
        if (!next) {
          error.hidden = false;
          error.textContent = t('请缩短名称并使用非空单行文本。', 'Use shorter, nonempty single-line labels.', '請縮短名稱並使用非空單行文字。');
          return;
        }
        map.selected = draft.id;
        map.adding = false;
        map.draft = null;
        map.draftTitle = null;
        map.edit(next);
      });
      actions.append(save, cancel, add, remove);
      editor.append(error, actions);
      error.hidden = true;
      updateActions();
      if (blocked) for (const control of editor.elements) control.disabled = true;
      return editor;
    }

    function review(spec, title, accept, reject, apply, dismiss) {
      const details = el('details', 'rai-map-review');
      details.append(el('summary', '', title));
      if (spec) {
        details.appendChild(el('strong', 'rai-map-review-title', spec.title));
        details.appendChild(tree(spec));
      } else {
        details.appendChild(el('p', 'rai-visual-note', t('此导图已从画布删除。', 'This map was removed from the canvas.', '此心智圖已從畫布刪除。')));
      }
      const actions = el('div', 'rai-visual-actions');
      actions.append(button(accept, 'replace', apply, !!map.draft), button(reject, 'keep', dismiss, !!map.draft));
      details.appendChild(actions);
      return details;
    }

    function render() {
      const active = map?.current() && map.render === render;
      const spec = active ? map.spec : original;
      const selected = active && (nodeById(spec, map.selected) || spec.nodes.find(item => item.parentId === null));
      if (active) map.selected = selected.id;
      const heading = el('div', 'rai-visual-heading');
      heading.append(el('span', 'rai-visual-title', spec.title), el('span', 'rai-visual-kind', t('思维导图', 'Mind map', '心智圖')));
      root.setAttribute('aria-label', spec.title);
      const scroll = root.querySelector('.rai-map-tree')?.scrollTop || 0;
      const graph = tree(spec, active);
      root.replaceChildren(heading, graph);
      graph.scrollTop = scroll;
      if (!active) return;
      const status = el('div', 'rai-visual-status');
      status.setAttribute('role', 'status');
      const actions = el('div', 'rai-visual-actions rai-map-toolbar');
      const busy = map.loading || map.saving || !!map.error || !!map.conflict;
      if (map.canvasOpen) {
        if (map.persistent) {
          const text = map.saved ? t('定位导图', 'Show map', '定位心智圖') : t('添加到画布', 'Add to canvas', '新增至畫布');
          actions.appendChild(button(text, 'show', map.showOnCanvas, busy || !!map.draft));
        }
        actions.appendChild(button(t('返回导图编辑', 'Edit in workspace', '返回心智圖編輯'), 'close-canvas', map.closeCanvas));
      } else {
        if (!map.loading && map.error !== 'load') root.appendChild(inspector(spec, selected, busy));
        actions.appendChild(button(t('请 AI 展开', 'Ask AI to expand', '請 AI 展開'), 'expand', () => map.expand(selected), busy || !!map.draft));
        actions.appendChild(button(t('撤销', 'Undo', '復原'), 'undo', map.undo, busy || !!map.draft || !map.history.length));
        if (map.persistent) actions.appendChild(button(t('在 ChatFlow 中打开', 'Open in ChatFlow', '在 ChatFlow 中開啟'), 'canvas', map.openCanvas, busy || !!map.draft));
      }
      if (map.conflict && map.canvasOpen) {
        status.textContent = t('返回工作台比较版本', 'Compare versions in the workspace', '返回工作台比較版本');
      } else if (map.conflict) {
        status.textContent = t('其他设备已修改，请比较后选择。', 'Changed elsewhere. Compare both versions.', '其他裝置已修改，請比較後選擇。');
        root.appendChild(review(map.conflict.spec, t('查看已保存版本', 'Review saved version', '檢視已儲存版本'),
          t('使用已保存版本', 'Use saved version', '使用已儲存版本'), t('以本地版本覆盖', 'Overwrite with mine', '以本機版本覆蓋'), map.useRemote, map.overwrite));
      } else if (map.error) {
        status.textContent = map.error === 'load' ? t('无法加载画布', 'Cannot load canvas', '無法載入畫布')
          : t('尚未保存', 'Changes unsaved', '尚未儲存');
        actions.appendChild(button(t('重试', 'Retry', '重試'), 'retry', map.retry));
      } else if (map.loading || map.saving) status.textContent = map.loading ? t('加载中…', 'Loading…', '載入中…') : t('保存中…', 'Saving…', '儲存中…');
      else if (!map.canvasOpen) {
        if (map.proposal !== JSON.stringify(map.latest)) {
          root.appendChild(review(map.latest, t('查看 AI 的新提案', 'Review AI proposal', '檢視 AI 的新提案'),
            t('替换导图', 'Replace map', '替換心智圖'), t('保留当前版本', 'Keep current', '保留目前版本'),
            () => map.edit(map.latest, true), () => map.edit(spec, true)));
        }
        if (!map.persistent) status.textContent = t('仅当前对话有效', 'Only in this chat', '僅目前對話有效');
        else if (map.saved) status.textContent = t('已保存到 ChatFlow', 'Saved to ChatFlow', '已儲存到 ChatFlow');
      }
      root.append(actions, status);
    }
    if (map) {
      const previous = map.render;
      map.render = render;
      map.updateCard = updateCard;
      previous?.();
    }
    render();
    return { element: root, getSpec: () => map?.spec || original, destroy() {
      if (map?.render === render) { map.render = null; map.updateCard = null; }
      root.remove();
    } };
  }

  function mount(container, input, options = {}) {
    if (!container?.ownerDocument || typeof container.appendChild !== 'function') {
      throw new TypeError('A DOM container is required');
    }
    const validated = schema.validate(input);
    if (validated?.type === 'mindmap') return mountMindMap(container, validated, options);
    if (validated?.type === 'form') return formControls.mount(container, validated, options);
    if (validated?.type === 'remove') throw new TypeError('Removal directives are not visual cards');
    const document = container.ownerDocument;
    const language = typeof options.language === 'string' ? options.language : document.documentElement.lang;
    const english = /^en(?:[-_]|$)/i.test(language);
    const t = (zh, en) => english ? en : zh;
    const element = (tag, className, content) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (content !== undefined) node.textContent = content;
      return node;
    };
    const root = element('section', 'rai-visual');
    root.lang = english ? 'en' : 'zh-CN';
    const original = validated;
    const onApply = typeof options.onApply === 'function' ? options.onApply : null;
    let destroyed = false;
    const handle = {
      element: root,
      getSpec: () => original ? schema.validate({ ...original,
        ...(original.type === 'budget' ? { budget } : {}),
        items: original.items.map((item, index) => ({ ...item,
          [original.type === 'checklist' ? 'checked' : 'value']: current[index] })) }) : null,
      destroy() {
        destroyed = true;
        root.removeEventListener('input', onInput);
        root.removeEventListener('click', onClick);
        root.remove();
      }
    };
    if (!original) {
      root.setAttribute('role', 'alert');
      root.textContent = t('无法解析可视化数据，请查看原始内容。', 'This visual could not be parsed. Please check the original content.');
      container.appendChild(root);
      return handle;
    }

    root.dataset.visualType = original.type;
    const id = 'rai-visual-' + (++nextId);
    const heading = element('div', 'rai-visual-heading');
    const title = element('span', 'rai-visual-title', original.title);
    title.id = id + '-title';
    root.setAttribute('aria-labelledby', title.id);
    const kind = original.type === 'budget' ? t('预算试算', 'Budget scenario')
      : original.type === 'comparison' ? t('同一度量对比', 'Same-metric comparison') : t('交互清单', 'Checklist');
    heading.append(title, element('span', 'rai-visual-kind', kind));
    root.appendChild(heading);
    const note = original.type === 'budget'
      ? t('计划值不代表实际报价。', 'Planned amounts are not verified quotes.')
      : original.type === 'comparison'
        ? t('各项使用同一单位，互不相加。点击项目可填写针对它的追问草稿。', 'All items use the same unit and are not added together. Click an item to draft a focused question.')
        : t('勾选不代表已核实完成。', 'Checks do not verify completion.');
    root.appendChild(element('p', 'rai-visual-note', note));
    const formatter = new Intl.NumberFormat(english ? 'en-US' : 'zh-CN', {
      maximumFractionDigits: original.type === 'budget' ? schema.limits.budgetDecimals : schema.limits.comparisonDecimals
    });
    const amount = value => formatter.format(value) + ' ' + original.unit;
    const checkedLabel = value => value ? t('已勾选', 'checked') : t('未勾选', 'unchecked');
    const restored = schema.validate(options.current);
    const initial = restored && restored.type === original.type && restored.title === original.title
      && restored.id === original.id && restored.unit === original.unit
      && restored.items.length === original.items.length && restored.items.every((item, index) => item.label === original.items[index].label)
      ? restored : original;
    const current = initial.items.map(item => original.type === 'checklist' ? item.checked : item.value);
    let budget = initial.budget, appliedSnapshot = null, applyFailed = false;
    const controls = [];
    const snapshot = () => JSON.stringify([budget ?? null, current]);
    const initialSnapshot = JSON.stringify([original.budget ?? null, original.items.map(item => original.type === 'checklist' ? item.checked : item.value)]);
    const status = element('p', 'rai-visual-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    const error = element('p', 'rai-visual-error');
    error.id = id + '-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    let totalNode, balanceNode, balanceLabel, meter, meterBar, progressText, applyButton, resetButton;

    function button(label, action) {
      const node = element('button', 'rai-visual-button', label);
      node.type = 'button';
      node.dataset.action = action;
      return node;
    }

    function progress(max, container = root) {
      meter = element('div', 'rai-visual-meter');
      meter.setAttribute('role', 'progressbar');
      meter.setAttribute('aria-label', t('进度', 'Progress'));
      meter.setAttribute('aria-valuemin', '0');
      meter.setAttribute('aria-valuemax', String(max));
      meterBar = element('span', 'rai-visual-bar');
      meter.appendChild(meterBar);
      container.appendChild(meter);
    }

    function sliderMax(value) {
      const base = Math.pow(10, Math.floor(Math.log10(Math.max(1, value))));
      return Math.min(schema.limits.maxValue, Math.ceil(Math.max(1, value) / base) * base);
    }

    function amountControl(label, value, index, initialMax) {
      const row = element('div', 'rai-visual-amount-row');
      const description = element('div', 'rai-visual-amount-label');
      const originalValue = index === -1 ? original.budget : original.items[index].value;
      description.append(element('span', '', label), element('small', 'rai-visual-original', t('原值：', 'Original: ') + amount(originalValue)));
      const numeric = element('input', 'rai-visual-number');
      const range = element('input', 'rai-visual-range');
      numeric.type = 'number';
      numeric.inputMode = 'decimal';
      range.type = 'range';
      for (const control of [numeric, range]) {
        control.min = '0';
        control.max = String(control === numeric ? schema.limits.maxValue : initialMax);
        control.step = '0.01';
        control.value = String(value);
        control.dataset.field = index === -1 ? 'budget' : 'item-' + index;
        control.setAttribute('aria-label', label + ' (' + original.unit + ')' + (control === range ? t('滑块', ' slider') : ''));
        control.setAttribute('aria-describedby', error.id);
      }
      const track = formControls.decorateRange(range, { showTicks: false });
      row.append(description, numeric, track.element);
      root.appendChild(row);
      controls.push({ numeric, range, syncRange: track.sync, index, initialMax, invalid: false });
    }

    if (original.type === 'budget') {
      const total = schema.calculateBudget(budget, current).total;
      amountControl(t('总预算', 'Budget'), budget, -1, sliderMax(Math.max(budget, total, 1) * 2));
      original.items.forEach((item, index) => amountControl(item.label, current[index], index, sliderMax(Math.max(budget, item.value * 2, 1))));
      const summary = element('div', 'rai-visual-summary');
      const totalGroup = element('div');
      totalNode = element('strong', 'rai-visual-metric');
      totalGroup.append(element('span', 'rai-visual-metric-label', t('计划合计', 'Planned total')), totalNode);
      const balanceGroup = element('div');
      balanceLabel = element('span', 'rai-visual-metric-label');
      balanceNode = element('strong', 'rai-visual-metric');
      balanceGroup.append(balanceLabel, balanceNode);
      summary.append(totalGroup, balanceGroup);
      root.appendChild(summary);
      progress(100);
    } else if (original.type === 'comparison') {
      root.appendChild(element('p', 'rai-visual-unit', t('单位：', 'Unit: ') + original.unit));
      const lower = Math.min(0, ...current), upper = Math.max(0, ...current);
      const extent = upper - lower || 1;
      original.items.forEach((item, index) => {
        const row = button('', 'inspect');
        row.className = 'rai-visual-comparison-row';
        row.dataset.index = String(index);
        row.disabled = !onApply;
        row.setAttribute('aria-label', t('追问：', 'Ask about: ') + item.label + ' (' + amount(item.value) + ')');
        row.setAttribute('aria-pressed', 'false');
        const caption = element('span', 'rai-visual-comparison-caption');
        caption.append(element('span', '', item.label), element('strong', '', amount(item.value)));
        const track = element('span', 'rai-visual-track');
        track.setAttribute('aria-hidden', 'true');
        const zero = element('span', 'rai-visual-zero');
        zero.style.left = (-lower / extent * 100) + '%';
        const bar = element('span', 'rai-visual-bar');
        bar.style.left = ((Math.min(0, item.value) - lower) / extent * 100) + '%';
        bar.style.width = (Math.abs(item.value) / extent * 100) + '%';
        track.append(zero, bar);
        row.append(caption, track);
        root.appendChild(row);
      });
    } else {
      const checklistProgress = element('div', 'rai-visual-check-progress');
      progressText = element('p', 'rai-visual-progress-text');
      progress(original.items.length, checklistProgress);
      checklistProgress.appendChild(progressText);
      root.appendChild(checklistProgress);
      original.items.forEach((item, index) => {
        const row = element('label', 'rai-visual-check-row');
        const checkbox = element('input');
        checkbox.type = 'checkbox';
        checkbox.checked = current[index];
        checkbox.setAttribute('aria-label', item.label);
        const label = element('span');
        label.append(element('span', '', item.label), element('small', 'rai-visual-original', t('初始：', 'Initially: ') + checkedLabel(item.checked)));
        row.append(checkbox, label);
        root.appendChild(row);
        controls.push({ checkbox, index });
      });
    }
    root.appendChild(error);
    if (original.type !== 'comparison') {
      const actions = element('div', 'rai-visual-actions');
      resetButton = button(t('还原初始数据', 'Reset to original'), 'reset');
      applyButton = button(t('确认用于后续', 'Use in follow-up'), 'apply');
      actions.append(resetButton, applyButton);
      root.appendChild(actions);
    }
    root.appendChild(status);

    let submitting = false;
    let continued = false;
    function refresh() {
      const invalid = controls.some(control => control.invalid);
      const state = snapshot();
      const dirty = state !== appliedSnapshot && (state !== initialSnapshot || appliedSnapshot !== null);
      root.classList.toggle('is-dirty', dirty);
      root.dataset.state = dirty ? 'dirty' : appliedSnapshot !== null ? 'draft' : 'initial';
      error.hidden = !invalid && !applyFailed;
      error.textContent = invalid
        ? t('请输入 0–1,000,000,000 之间、最多两位小数的金额。合计仍使用上次有效值。', 'Enter an amount from 0 to 1,000,000,000 with at most two decimal places. Totals still use the last valid value.')
        : applyFailed ? t('未能填写草稿，请重试。', 'The draft could not be filled. Please try again.') : '';
      status.textContent = !onApply ? t('本地交互；宿主尚未连接草稿入口。', 'Local interaction; the host has not connected a draft input.')
        : submitting ? t('正在提交…', 'Submitting…')
        : !dirty && continued ? t('已发送偏好', 'Preferences sent')
        : options.onSubmitChoices && appliedSnapshot === null ? t('提交偏好后继续回答，操作需另行确认。', 'Submit to continue. Actions require separate confirmation.')
        : dirty ? t('已修改 · 未用于后续', 'Modified · not yet used in a follow-up')
          : appliedSnapshot !== null ? (options.followUpChoices ? t('已选好，下一条提问会带上这些条件。', 'Your next question will include these choices.') : t('已填写草稿 · 尚未发送', 'Draft filled · not sent'))
            : t('本地交互 · 不会自动发送', 'Local interaction · never sent automatically');
      if (applyButton) applyButton.disabled = !onApply || invalid || submitting;
      if (resetButton) resetButton.disabled = state === initialSnapshot && !invalid;
      if (original.type === 'budget') {
        const totals = schema.calculateBudget(budget, current);
        totalNode.textContent = amount(totals.total);
        balanceLabel.textContent = totals.overspend ? t('超出预算', 'Over budget') : t('预算结余', 'Remaining');
        balanceNode.textContent = amount(totals.overspend || totals.remaining);
        root.classList.toggle('is-over-budget', totals.overspend > 0);
        const percent = Math.min(100, budget ? totals.total / budget * 100 : totals.total ? 100 : 0);
        meterBar.style.width = percent + '%';
        meter.setAttribute('aria-valuenow', String(percent));
        meter.setAttribute('aria-valuetext', t('计划合计 ', 'Planned total ') + amount(totals.total) + t('；预算 ', '; budget ') + amount(budget));
      } else if (original.type === 'checklist') {
        const count = current.filter(Boolean).length;
        progressText.textContent = t('已勾选 ', 'Checked ') + count + ' / ' + current.length + ' · ' + Math.round(count / current.length * 100) + '%';
        meter.setAttribute('aria-valuenow', String(count));
        meter.style.setProperty('--rai-check-progress', count / current.length * 100 + '%');
      }
    }

    function followUp(index) {
      if (original.type === 'comparison') {
        return t('请分析', 'Compare ') + original.items[index].label + ' (' + amount(current[index]) + ')';
      }
      return t('请按当前条件继续：', 'Continue with my choices: ') + original.title;
    }

    function onInput(event) {
      if (destroyed) return;
      const control = controls.find(entry => entry.numeric === event.target || entry.range === event.target || entry.checkbox === event.target);
      if (!control) return;
      applyFailed = false;
      if (control.checkbox) current[control.index] = control.checkbox.checked;
      else {
        const value = event.target.valueAsNumber;
        control.invalid = !schema.isBudgetAmount(value);
        control.numeric.setAttribute('aria-invalid', String(control.invalid));
        if (!control.invalid) {
          if (control.index === -1) budget = value;
          else current[control.index] = value;
          if (value > Number(control.range.max)) control.range.max = String(sliderMax(value * 1.25));
          control.range.value = String(value);
          control.syncRange();
          if (event.target === control.range) control.numeric.value = String(value);
        }
      }
      refresh();
      options.onChange?.(handle.getSpec());
    }

    async function onClick(event) {
      if (destroyed) return;
      const target = event.target.closest?.('button');
      if (!target || !root.contains(target) || target.disabled) return;
      if (target.dataset.action === 'reset') {
        budget = original.budget;
        original.items.forEach((item, index) => { current[index] = original.type === 'checklist' ? item.checked : item.value; });
        controls.forEach(control => {
          control.invalid = false;
          if (control.checkbox) control.checkbox.checked = current[control.index];
          else {
            const value = control.index === -1 ? budget : current[control.index];
            control.numeric.value = String(value);
            control.numeric.setAttribute('aria-invalid', 'false');
            control.range.max = String(control.initialMax);
            control.range.value = String(value);
            control.syncRange();
          }
        });
        applyFailed = false;
      } else if (onApply && (target.dataset.action === 'apply' || target.dataset.action === 'inspect')) {
        if (controls.some(control => control.invalid)) return;
        const index = Number(target.dataset.index);
        try {
          const submitted = snapshot();
          if (target.dataset.action === 'apply' && event.isTrusted && options.onSubmitChoices) {
            submitting = true;
            refresh();
            try { continued = await options.onSubmitChoices() === 'continued'; }
            finally { submitting = false; }
            if (destroyed) return;
          } else onApply(followUp(index));
          appliedSnapshot = submitted;
          applyFailed = false;
          if (original.type === 'comparison') {
            root.querySelectorAll('[data-action="inspect"]').forEach(row => row.setAttribute('aria-pressed', String(Number(row.dataset.index) === index)));
          }
        } catch (_) { applyFailed = true; }
      }
      refresh();
      if (target.dataset.action === 'reset') options.onChange?.(handle.getSpec());
    }

    root.addEventListener('input', onInput);
    root.addEventListener('click', onClick);
    refresh();
    container.appendChild(root);
    return handle;
  }

  return Object.freeze({ parseBlocks, stripBlocks, segments, isFinal, collectLatest, keyFor, mount });
});
