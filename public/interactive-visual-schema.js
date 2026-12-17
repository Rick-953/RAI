(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RAIInteractiveVisualSchema = factory();
})(typeof window === 'object' ? window : globalThis, function () {
  'use strict';

  const limits = Object.freeze({
    maxItems: 24, maxNodes: 64, maxTitleLength: 120, maxLabelLength: 120, maxUnitLength: 16,
    maxValue: 1000000000, budgetDecimals: 2, comparisonDecimals: 6,
    maxBlockLength: 16384, maxBlocks: 8, maxContentLength: 1000000,
    maxControls: 16, maxTextLength: 1200, maxStateLength: 32768
  });
  const fields = {
    budget: ['type', 'title', 'unit', 'budget', 'items'],
    comparison: ['type', 'title', 'unit', 'items'],
    checklist: ['type', 'title', 'items'],
    form: ['type', 'id', 'title', 'submitLabel', 'controls'],
    mindmap: ['type', 'id', 'title', 'nodes'],
    remove: ['type', 'id']
  };
  const controlFields = {
    button: [], checkbox: ['checked'],
    radio: ['options', 'value'], segmented: ['options', 'value'], select: ['options', 'value'],
    slider: ['min', 'max', 'step', 'value', 'unit'],
    input: ['value', 'placeholder', 'required'], textarea: ['value', 'placeholder', 'required'],
    date: ['value'], popover: ['text'], carousel: ['items'],
    pressable: ['text', 'selected'], badge: ['text']
  };

  // Read only own data properties; model data never supplies accessors or prototypes.
  function record(value, keys) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const names = Reflect.ownKeys(value);
    if (names.length !== keys.length || names.some(name => !keys.includes(name))) return null;
    const result = {};
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return null;
      result[key] = descriptor.value;
    }
    return result;
  }

  function array(value, maximum = limits.maxItems) {
    if (!Array.isArray(value) || value.length < 1 || value.length > maximum) return null;
    if (Reflect.ownKeys(value).length !== value.length + 1) return null;
    const result = [];
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
      result.push(descriptor.value);
    }
    return result;
  }

  function text(value, maxLength) {
    return typeof value === 'string' && value.length <= maxLength && value.trim().length > 0
      && !/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(value);
  }

  function number(value, decimals, signed) {
    return typeof value === 'number' && Number.isFinite(value)
      && value >= (signed ? -limits.maxValue : 0) && value <= limits.maxValue
      && Number(value.toFixed(decimals)) === value;
  }

  const isBudgetAmount = value => number(value, limits.budgetDecimals, false);
  const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value);
  const freeText = (value, max = limits.maxTextLength) => typeof value === 'string' && value.length <= max
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value);

  function control(value) {
    const kind = Object.getOwnPropertyDescriptor(value || {}, 'kind')?.value;
    if (typeof kind !== 'string' || !Object.hasOwn(controlFields, kind)) return null;
    const result = record(value, ['kind', 'id', 'label', ...controlFields[kind]]);
    if (!result || !identifier(result.id) || !text(result.label, limits.maxLabelLength)) return null;
    if (['checkbox', 'pressable'].includes(kind) && typeof result[kind === 'checkbox' ? 'checked' : 'selected'] !== 'boolean') return null;
    if (['radio', 'segmented', 'select'].includes(kind)) {
      const options = array(result.options);
      if (!options) return null;
      result.options = [];
      const values = new Set();
      for (const option of options) {
        const entry = record(option, ['label', 'value']);
        if (!entry || !text(entry.label, limits.maxLabelLength) || !text(entry.value, limits.maxLabelLength) || values.has(entry.value)) return null;
        values.add(entry.value);
        result.options.push(Object.freeze(entry));
      }
      if (!values.has(result.value)) return null;
      Object.freeze(result.options);
    }
    if (kind === 'slider') {
      if (![result.min, result.max, result.step, result.value].every(value => number(value, 6, true))
        || result.min >= result.max || result.step <= 0 || result.step > result.max - result.min
        || result.value < result.min || result.value > result.max || !freeText(result.unit, limits.maxUnitLength)) return null;
      const steps = (result.value - result.min) / result.step;
      if (Math.abs(steps - Math.round(steps)) > 1e-6) return null;
    }
    if (['input', 'textarea'].includes(kind) && (!freeText(result.value)
      || !freeText(result.placeholder, limits.maxLabelLength) || typeof result.required !== 'boolean')) return null;
    if (kind === 'date' && result.value !== '') {
      if (typeof result.value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(result.value)) return null;
      const date = new Date(result.value + 'T00:00:00Z');
      if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== result.value) return null;
    }
    if (['popover', 'pressable', 'badge'].includes(kind) && (!freeText(result.text) || !result.text.trim())) return null;
    if (kind === 'carousel') {
      const entries = array(result.items);
      if (!entries) return null;
      result.items = [];
      for (const entry of entries) {
        const item = record(entry, ['title', 'text']);
        if (!item || !text(item.title, limits.maxTitleLength) || !freeText(item.text)) return null;
        result.items.push(Object.freeze(item));
      }
      Object.freeze(result.items);
    }
    return Object.freeze(result);
  }

  function mindMap(source) {
    const entries = array(source.nodes, limits.maxNodes);
    if (!entries) return null;
    const nodes = new Map();
    let roots = 0;
    for (const entry of entries) {
      const fields = ['id', 'parentId', 'label'];
      const linked = Object.hasOwn(entry, 'cardId');
      if (linked) fields.push('cardId');
      const node = record(entry, fields);
      if (!node || !identifier(node.id) || nodes.has(node.id) || !text(node.label, limits.maxLabelLength)) return null;
      if (linked && (!identifier(node.cardId) || node.cardId === source.id)) return null;
      if (node.parentId === null) roots++;
      else if (!identifier(node.parentId)) return null;
      node.label = node.label.trim();
      nodes.set(node.id, Object.freeze(node));
    }
    if (roots !== 1) return null;
    // Resolve each path once. Parent order in JSON is immaterial.
    const resolved = new Set();
    for (const id of nodes.keys()) {
      const path = new Set();
      let cursor = id;
      while (cursor !== null && !resolved.has(cursor)) {
        if (!nodes.has(cursor) || path.has(cursor)) return null;
        path.add(cursor);
        cursor = nodes.get(cursor).parentId;
      }
      for (const key of path) resolved.add(key);
    }
    source.title = source.title.trim();
    source.nodes = Object.freeze([...nodes.values()]);
    return JSON.stringify(source).length <= limits.maxBlockLength ? Object.freeze(source) : null;
  }

  // This fixed three-level shape never recursively walks or stringifies untrusted input.
  function validate(value) {
    try {
      if (!value || typeof value !== 'object') return null;
      const type = Object.getOwnPropertyDescriptor(value, 'type')?.value;
      if (typeof type !== 'string' || !Object.hasOwn(fields, type)) return null;
      const hasId = Object.hasOwn(value, 'id');
      const source = record(value, hasId && !fields[type].includes('id') ? [...fields[type], 'id'] : fields[type]);
      if (!source || (hasId && !identifier(source.id))) return null;
      if (type === 'remove') return Object.freeze(source);
      if (!text(source.title, limits.maxTitleLength)) return null;
      if (type === 'mindmap') return mindMap(source);
      if (type === 'form') {
        if (!text(source.submitLabel, limits.maxLabelLength)) return null;
        const entries = array(source.controls);
        if (!entries || entries.length > limits.maxControls) return null;
        const controls = entries.map(control);
        if (controls.some(item => !item) || new Set(controls.map(item => item.id)).size !== controls.length) return null;
        return Object.freeze({ ...source, controls: Object.freeze(controls) });
      }
      if (type !== 'checklist' && !text(source.unit, limits.maxUnitLength)) return null;
      if (type === 'budget' && !isBudgetAmount(source.budget)) return null;
      const sourceItems = array(source.items);
      if (!sourceItems) return null;
      const items = [];
      for (const sourceItem of sourceItems) {
        const item = record(sourceItem, type === 'checklist' ? ['label', 'checked'] : ['label', 'value']);
        if (!item || !text(item.label, limits.maxLabelLength)) return null;
        if (type === 'checklist' ? typeof item.checked !== 'boolean'
          : !number(item.value, type === 'budget' ? limits.budgetDecimals : limits.comparisonDecimals, type === 'comparison')) return null;
        items.push(Object.freeze(type === 'checklist'
          ? { label: item.label.trim(), checked: item.checked }
          : { label: item.label.trim(), value: item.value }));
      }
      const result = { type, title: source.title.trim() };
      if (hasId) result.id = source.id;
      if (type !== 'checklist') result.unit = source.unit.trim();
      if (type === 'budget') result.budget = source.budget;
      result.items = Object.freeze(items);
      return Object.freeze(result);
    } catch (_) {
      return null;
    }
  }

  function parse(raw) {
    if (typeof raw !== 'string' || raw.length > limits.maxBlockLength) return null;
    try { return validate(JSON.parse(raw)); } catch (_) { return null; }
  }

  const mapNodeId = (mapId, nodeId) => `mindmap:${mapId}:${nodeId}`;
  const mapEdgeId = (mapId, nodeId) => `mindmap-edge:${mapId}:${nodeId}`;

  // Only nodes in the reserved namespace belong to a map. Other ChatFlow nodes,
  // including manually drawn links between branches, remain free canvas data.
  function readMindMap(canvas, id) {
    const members = canvas.nodes.filter(node => node.mindMap?.id === id);
    if (!members.length) return null;
    const root = members.find(node => node.mindMap.parentId === null)?.mindMap;
    if (!root || members.some(node => node.id !== mapNodeId(id, node.mindMap.nodeId))) {
      throw new Error('Inconsistent ChatFlow map');
    }
    const nodes = members.map(({ mindMap, content }) => ({
      id: mindMap.nodeId, parentId: mindMap.parentId, label: content,
      ...(mindMap.cardId !== undefined ? { cardId: mindMap.cardId } : {})
    }));
    const spec = validate({ type: 'mindmap', id, title: root.title, nodes });
    if (!spec) throw new Error('Invalid ChatFlow map');
    return { spec, proposal: root.proposal };
  }

  function projectMindMap(canvas, spec, proposal, restore = null) {
    const { id, nodes } = spec;
    const other = canvas.nodes.filter(node => node.mindMap?.id !== id);
    const previous = new Map(canvas.nodes.filter(node => node.mindMap?.id === id).map(node => [node.id, node]));
    const ids = new Set(nodes.map(node => mapNodeId(id, node.id)));
    if (other.some(node => ids.has(node.id))) throw new Error('Canvas node ID collision');
    const removed = key => previous.has(key) && !ids.has(key);
    const structural = edge => edge.mindMapId === id;
    const edges = canvas.edges.filter(edge => !structural(edge) && !removed(edge.from) && !removed(edge.to));
    const edgeIds = new Set(edges.map(edge => edge.id));
    const priorEdges = new Map(canvas.edges.filter(structural).map(edge => [edge.id, edge]));
    if (restore) {
      const present = new Set([...other.map(node => node.id), ...ids]);
      for (const edge of restore.edges) {
        if (structural(edge)) priorEdges.set(edge.id, edge);
        else if (!edgeIds.has(edge.id) && present.has(edge.from) && present.has(edge.to) &&
          ((ids.has(edge.from) && !previous.has(edge.from)) || (ids.has(edge.to) && !previous.has(edge.to)))) {
          edges.push(edge);
          edgeIds.add(edge.id);
        }
      }
    }
    const root = nodes.find(node => node.parentId === null);
    const savedRoot = previous.get(mapNodeId(id, root.id));
    const baseY = savedRoot?.y ?? other.reduce((y, node) => Math.max(y, (Number(node.y) || 0) + (Number(node.height) || 110) + 80), 40);
    const positions = new Map();
    let leaf = 0;
    function layout(node, depth) {
      const children = nodes.filter(child => child.parentId === node.id);
      const xs = children.map(child => layout(child, depth + 1));
      const x = xs.length ? (xs[0] + xs.at(-1)) / 2 : 40 + leaf++ * 255;
      positions.set(node.id, { x, y: baseY + depth * 168 });
      return x;
    }
    layout(root, 0);
    const occupied = [...other, ...previous.values()];
    const members = nodes.map(node => {
      const key = mapNodeId(id, node.id);
      const existing = previous.get(key) || restore?.nodes.find(item => item.id === key);
      const position = positions.get(node.id);
      if (!existing) {
        // Sweep once so even a large legacy canvas rectangle cannot cause an
        // unbounded collision-search loop.
        const row = occupied.filter(item => position.y < Number(item.y) + Number(item.height) && position.y + 110 > item.y);
        for (const item of row.sort((a, b) => a.x - b.x)) {
          const right = Number(item.x) + Number(item.width);
          if (Number.isFinite(right) && position.x < right && position.x + 222 > item.x) position.x = right + 33;
        }
      }
      const mindMap = { id, nodeId: node.id, parentId: node.parentId };
      if (node.cardId) mindMap.cardId = node.cardId;
      if (node.parentId === null) Object.assign(mindMap, { title: spec.title, proposal });
      else {
        const edgeId = mapEdgeId(id, node.id);
        if (edgeIds.has(edgeId)) throw new Error('Canvas edge ID collision');
        edges.push({ label: '', ...priorEdges.get(edgeId), id: edgeId, from: mapNodeId(id, node.parentId), to: key, mindMapId: id });
      }
      const result = { width: 222, height: 110, ...position, ...existing, type: 'text', id: key,
        content: node.label, fullContent: node.label, mindMap };
      occupied.push(result);
      return result;
    });
    return { ...canvas, nodes: [...other, ...members], edges };
  }

  function calculateBudget(budget, values) {
    const amounts = array(values);
    if (!isBudgetAmount(budget) || !amounts || !amounts.every(isBudgetAmount)) return null;
    // Integer cents keep 0.1 + 0.2 and overspend comparisons exact within these bounds.
    const total = amounts.reduce((sum, amount) => sum + Math.round(amount * 100), 0);
    const remaining = Math.round(budget * 100) - total;
    return { total: total / 100, remaining: remaining / 100, overspend: Math.max(0, -remaining) / 100 };
  }

  function validateState(value) {
    if (!Array.isArray(value) || value.length > limits.maxBlocks) return null;
    const entries = value.length ? array(value) : Reflect.ownKeys(value).length === 1 ? [] : null;
    if (!entries) return null;
    const result = [];
    for (const entry of entries) {
      const spec = validate(entry);
      if (!spec || spec.type === 'remove') return null;
      result.push(spec);
    }
    return JSON.stringify(result).length <= limits.maxStateLength ? Object.freeze(result) : null;
  }

  function choiceFields(spec) {
    if (spec.type === 'form') return spec.controls.flatMap(control => {
      const field = ['checked', 'selected', 'value'].find(name => Object.hasOwn(control, name));
      return field ? [[control, field]] : [];
    });
    if (spec.type === 'budget') return [[spec, 'budget'], ...spec.items.map(item => [item, 'value'])];
    return spec.type === 'checklist' ? spec.items.map(item => [item, 'checked']) : [];
  }

  const choiceValues = spec => choiceFields(spec).map(([item, field]) => item[field]);

  function restoreChoices(spec, values) {
    if (!Array.isArray(values)) return null;
    const copy = JSON.parse(JSON.stringify(spec));
    const fields = choiceFields(copy);
    if (!fields.length || values.length !== fields.length) return null;
    fields.forEach(([item, field], index) => { item[field] = values[index]; });
    return validate(copy);
  }

  function choiceSummary(spec, english = false) {
    const booleanText = value => english ? (value ? 'yes' : 'no') : (value ? '是' : '否');
    return choiceFields(spec).flatMap(([item, field]) => {
      let value = item[field];
      if (value === '') return [];
      if (item.options) value = item.options.find(option => option.value === value).label;
      if (typeof value === 'boolean') value = booleanText(value);
      const unit = item.unit || (spec.type === 'budget' ? spec.unit : '');
      return [(item.label || (english ? 'Budget' : '总预算')) + ': ' + value + (unit ? ' ' + unit : '')];
    }).join(english ? '; ' : '；');
  }

  return Object.freeze({ limits, validate, parse, validateState, readMindMap, projectMindMap, isBudgetAmount, calculateBudget, choiceValues, restoreChoices, choiceSummary });
});
