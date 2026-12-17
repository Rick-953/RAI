'use strict';

// Full public/index.html + app.js fixture. Component tests can pass while the
// host renderer forgets to mount a visual or a message action, so this keeps
// the product integration on the browser gate too.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium, webkit } = require('playwright');

const root = path.resolve(__dirname, '../public');
const engine = process.env.RAI_BROWSER_ENGINE === 'webkit' ? webkit : chromium;
const pinsBySession = new Map();
const requests = [];

function serveStatic() {
  return http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://workbench.test').pathname;
    const file = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!file.startsWith(root + path.sep)) {
      response.writeHead(404);
      response.end();
      return;
    }
    const mime = {
      '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
      '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp',
      '.woff2': 'font/woff2', '.json': 'application/json'
    }[path.extname(file)] || 'application/octet-stream';
    response.setHeader('Content-Type', mime);
    fs.createReadStream(file).on('error', () => {
      response.writeHead(404);
      response.end();
    }).pipe(response);
  });
}

function visualContent() {
  return '先做预算，再决定方案。\n\n```rai_visual\n' + JSON.stringify({
    type: 'budget', title: '本次预算', unit: '元', budget: 1000,
    items: [{ label: '主机', value: 500 }, { label: '屏幕', value: 200 }]
  }) + '\n```\n\nConfirm the sources before deciding.';
}

function pinFor(sessionId, sourceMessageId) {
  return {
    id: 1, source_message_id: sourceMessageId, content: visualContent(), role: 'assistant',
    model: 'gpt-6-luna', source_created_at: '2026-11-13 08:00:00',
    created_at: '2026-11-13 08:01:00', source_changed: false, source_missing: false,
    session_id: sessionId
  };
}

async function mindMapCases(page, bootstrap, output) {
  page.setDefaultTimeout(6500);
  const dialogs = [];
  page.on('dialog', dialog => { dialogs.push(dialog.message()); dialog.dismiss(); });
  const fence = spec => '```rai_visual\n' + JSON.stringify(spec) + '\n```';
  const spec = { type: 'mindmap', id: 'trip', title: 'Trip plan', nodes: [
    { id: 'root', parentId: null, label: 'Trip' },
    { id: 'cost', parentId: 'root', label: 'Expenses', cardId: 'budget' },
    { id: 'time', parentId: 'root', label: 'Itinerary' }
  ] };
  const card = { type: 'budget', id: 'budget', title: 'Travel budget', unit: 'USD', budget: 500, items: [{ label: 'Train', value: 150 }] };
  const content = 'Start with your plan.\n' + fence(spec) + '\n' + fence(card) + '\nCheck prices.';
  const proposed = { ...spec, nodes: [spec.nodes[0], { ...spec.nodes[1], label: 'AI proposal' }] };
  const state = { nodes: [{ id: 'free', type: 'text', x: 5, y: 20, width: 225, height: 90, content: 'Unrelated' }],
    edges: [], viewport: { x: 8, y: 10, zoom: 0.8 } };
  const store = { enabled: true, flow_id: 'flow-a', revision: 4, canvas_state: state };
  const calls = [], streams = [];
  let failNext = false, race = false, reply = content, degraded = false, hold;
  await page.route('**/api/sessions/*/canvas', async route => {
    const request = route.request();
    calls.push(request.method());
    if (hold) await hold;
    if (request.method() === 'PUT') {
      const body = request.postDataJSON();
      if (failNext) { failNext = false; return route.fulfill({ status: 503, json: { error: 'interrupted' } }); }
      if (race) {
        store.canvas_state.nodes[0].content = 'Edited elsewhere';
        store.revision++;
        race = false;
      }
      if (body.base_revision !== store.revision) return route.fulfill({ status: 409, json: { code: 'canvas_revision_conflict' } });
      store.canvas_state = body.canvas_state;
      store.revision++;
    }
    return route.fulfill({ json: store });
  });
  await page.route('**/api/sessions/chat-map/messages', async route => {
    const messages = await page.evaluate(() => appState.messages.map((message, index) => ({ ...message, id: message.id || 90 + index })));
    return route.fulfill({ json: messages });
  });
  await page.route('**/api/chat/stream', route => {
    streams.push(route.request().postDataJSON());
    const events = [{ type: 'content', content: reply.slice(0, 50) }, { type: 'content', content: reply.slice(50) }, { type: 'done', degraded }];
    return route.fulfill({ contentType: 'text/event-stream', body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') });
  });
  const setup = async messages => page.evaluate(messages => {
    if (appState.currentSession?.id !== 'chat-map') advanceSessionNavigation();
    appState.currentSession = { id: 'chat-map', title: 'Trip', prompt_model_identity: 'RAI', prompt_language: 'en', model: 'gpt-6-luna', session_kind: 'chat' };
    appState.selectedModel = 'gpt-6-luna';
    appState.confirmedCacheUserId = '7';
    appState.language = 'en';
    appState.messages = messages;
    appState.currentSessionMemoryMode = 'normal';
    renderMessages({ forceFull: true });
    syncDecisionWorkbench();
  }, messages);
  const map = page.locator('.decision-auto-card .rai-map');
  const act = (name, host = map) => host.locator(`[data-action="${name}"]`).first();
  const node = id => map.locator(`.rai-map-tree [data-node="${id}"]`).first();
  const saved = async (host = map) => host.getByText('Saved to ChatFlow', { exact: true }).waitFor();
  const cost = () => store.canvas_state.nodes.find(node => node.id === 'mindmap:trip:cost');
  const source = { id: 90, role: 'assistant', content };
  await bootstrap();
  await setup([]);
  await page.evaluate(() => sendMessage('Create an editable trip mind map with a linked budget.'));
  assert.ok(streams[0]?.interactiveVisuals && !streams[0].flowId);
  await map.getByLabel('Node label').waitFor();
  assert.equal(calls.includes('PUT'), false, 'reading an answer does not write a canvas');
  assert.equal(await page.locator('.decision-auto-card').count(), 2);
  assert.equal(await page.locator('.message-text').last().textContent().then(text => text.includes('rai_visual')), false);
  await act('card').click();
  const amount = page.locator('.decision-auto-card[data-visual-key="budget"] [data-field="item-0"].rai-visual-number');
  await amount.fill('170');
  await node('cost').click();
  await map.locator('input').fill('My expenses');
  race = true;
  await act('save').click();
  await saved();
  assert.equal(cost().content, 'My expenses');
  assert.equal(store.canvas_state.nodes[0].content, 'Edited elsewhere');
  assert.deepEqual(store.canvas_state.viewport, state.viewport);
  assert.equal(calls.filter(method => method === 'PUT').length, 2, 'rebases one 409 when only unrelated data changed');
  assert.equal(await amount.inputValue(), '170');
  assert.match(await act('card').textContent(), /170 \/ 500 USD/);
  await act('add').click();
  const hostile = '<img src=x onerror=window.injected=1>';
  await map.locator('input').fill(hostile);
  await map.locator('select').last().selectOption('budget');
  await act('save').click();
  await saved();
  assert.equal(await map.locator('img,script').count(), 0);
  assert.equal(await node('branch-1').textContent(), hostile);
  assert.equal(await page.evaluate(() => window.injected), undefined);
  await map.locator('input').fill('Museum');
  await map.locator('select').first().selectOption('time');
  await map.locator('select').last().selectOption('');
  await act('save').click();
  await saved();
  assert.equal(store.canvas_state.edges.find(edge => edge.to.endsWith('branch-1')).from, 'mindmap:trip:time');
  assert.equal(store.canvas_state.nodes.at(-1).mindMap.cardId, undefined);
  store.canvas_state.nodes.at(-1).x = 612;
  store.canvas_state.edges.push({ id: 'free-link', from: 'free', to: 'mindmap:trip:branch-1', label: 'Related' });
  store.revision++;
  await page.evaluate(() => decisionWorkbenchController.refreshMaps());
  await saved();
  await act('delete').click();
  await saved();
  assert.equal(store.canvas_state.edges.some(edge => edge.id === 'free-link'), false);
  assert.equal(store.canvas_state.nodes.length, 4);
  await act('undo').click();
  await saved();
  assert.equal(store.canvas_state.nodes.length, 5);
  assert.equal(store.canvas_state.nodes.at(-1).x, 612);
  assert.equal(store.canvas_state.edges.some(edge => edge.id === 'free-link'), true);
  await page.screenshot({ path: path.join(output, engine.name() + '-map-desktop.png') });
  const baseline = JSON.stringify(store);
  reply = fence(proposed);
  degraded = true;
  await page.evaluate(() => sendMessage('Revise my trip map'));
  assert.equal(streams[1].interactiveVisualState[0].nodes[1].label, 'My expenses');
  assert.match(streams[1].interactiveVisualSummary, /170/);
  assert.equal(await map.locator('details').count(), 0, 'an interrupted turn is not a map proposal');
  await node('cost').click();
  await page.evaluate(reply => {
    const fetchOriginal = window.fetch;
    const stream = new ReadableStream({ start(controller) { window.mapSse = controller; } });
    window.fetch = (url, init) => {
      if (!String(url).endsWith('/api/chat/stream')) return fetchOriginal(url, init);
      window.fetch = fetchOriginal;
      window.mapSse.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ type: 'content', content: reply }) + '\n\n'));
      window.mapSseReceived = true;
      return Promise.resolve(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }));
    };
    window.mapRun = sendMessage('Revise my trip map');
  }, reply);
  await page.waitForFunction(() => window.mapSseReceived);
  await map.locator('input').fill('Draft while waiting');
  assert.equal(await map.locator('details').count(), 0, 'closed JSON fence alone cannot replace a working map');
  await page.evaluate(async () => {
    window.mapSse.enqueue(new TextEncoder().encode('data: {"type":"done"}\n\n'));
    window.mapSse.close();
    await window.mapRun;
  });
  assert.equal(await map.locator('input').inputValue(), 'Draft while waiting');
  assert.equal(JSON.stringify(store), baseline);
  await act('save').click();
  await saved();
  await map.locator('summary').click();
  await act('replace').click();
  await saved();
  assert.equal(cost().content, 'AI proposal');
  await act('undo').click();
  await saved();
  assert.equal(cost().content, 'Draft while waiting');
  await map.locator('summary').click();
  await act('keep').click();
  await saved();
  const history = [source, { id: 92, role: 'assistant', content: reply }];
  await page.reload();
  await bootstrap();
  await setup(history);
  await saved();
  assert.equal(await node('cost').textContent(), 'Draft while waiting');
  assert.equal(await map.locator('details').count(), 0, 'review decision survives reload');
  await node('cost').click();
  await map.locator('input').fill('Concurrent local');
  cost().content = cost().fullContent = 'Concurrent remote';
  store.revision++;
  await act('save').click();
  await map.locator('summary').click();
  assert.equal(await map.locator('details [data-node="cost"]').textContent(), 'Concurrent remote');
  assert.equal(await node('cost').textContent(), 'Concurrent local');
  assert.equal(cost().content, 'Concurrent remote');
  await act('replace').click();
  await saved();
  assert.equal(await node('cost').textContent(), 'Concurrent remote');
  failNext = true;
  await map.locator('input').fill('Recovered');
  await act('save').click();
  await act('retry').click();
  await saved();
  assert.equal(cost().content, 'Recovered');
  await act('canvas').click();
  await page.locator('#nodesLayer [data-node-id="mindmap:trip:cost"]').waitFor();
  assert.equal(await page.locator('#decisionWorkbenchPanel').isVisible(), false);
  await page.evaluate(() => editNodeInline('mindmap:trip:cost'));
  await page.locator('.node-edit-modal textarea').fill('Canvas edit');
  await page.locator('.node-edit-modal button').last().click();
  await page.evaluate(async () => {
    await chatFlowState.savePromise;
    const key = canvasGraphKey();
    chatFlowState.nodes[0].content = 'Concurrent edit';
    chatFlowState.patchApplyMode = 'direct';
    handleIncomingCanvasPatchEvent({ patch: { operations: [{ type: 'delete_node', id: 'free' }] } }, key);
    if (chatFlowState.pendingCanvasPatch?.valid !== false) throw new Error('Stale direct patch accepted');
    if (validateCanvasPatch({ operations: [{ type: 'delete_node', id: 'mindmap:trip:cost' }] }).valid) throw new Error('Removed protected map node');
    dismissPendingCanvasPatch();
    handleIncomingCanvasPatchEvent({ patch: { operations: [
      { type: 'add_node', node: { id: 'extra', type: 'text', content: 'Free node', x: 900, y: 900 } },
      { type: 'add_edge', id: 'extra-link', from: 'free', to: 'extra' }
    ] } });
    if (!chatFlowState.edges.some(edge => edge.id === 'extra-link')) throw new Error('Valid ChatFlow patch rejected');
    await chatFlowState.savePromise;
    undoLastCanvasPatch();
    await chatFlowState.savePromise;
    if (chatFlowState.nodes.some(node => node.id === 'extra')) throw new Error('Canvas undo failed');
    await toggleSessionCanvas(false);
  });
  await saved();
  assert.equal(await node('cost').textContent(), 'Canvas edit');
  assert.equal(store.canvas_state.nodes[0].content, 'Concurrent edit');
  await act('canvas').click();
  await page.locator('#nodesLayer [data-node-id="mindmap:trip:cost"]').waitFor();
  // Opening the canvas can show cached nodes before the revision fetch completes.
  await page.waitForFunction(() => chatFlowState.isOpen && !chatFlowState.loadController);
  cost().content = cost().fullContent = 'Newer remote edit';
  store.revision++;
  await page.evaluate(async () => {
    const cost = chatFlowState.nodes.find(node => node.id === 'mindmap:trip:cost');
    cost.content = cost.fullContent = 'Conflicting canvas edit';
    await saveFlowState();
    await toggleSessionCanvas(false);
  });
  await map.locator('summary').click();
  assert.equal(await node('cost').textContent(), 'Conflicting canvas edit');
  assert.equal(cost().content, 'Newer remote edit');
  await act('keep').click();
  await saved();
  assert.equal(cost().content, 'Conflicting canvas edit');
  await page.setViewportSize({ width: 390, height: 844 });
  const phone = page.locator('#messagesList .rai-map').last();
  await saved(phone);
  assert.equal(await page.locator('#messagesList .rai-map').first().locator('input').count(), 0, 'historical map is a snapshot');
  await phone.locator('[data-node="cost"]').click();
  await phone.locator('input').fill('Mobile edit');
  await act('save', phone).click();
  await saved(phone);
  assert.equal(cost().content, 'Mobile edit');
  await phone.scrollIntoViewIfNeeded();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await page.screenshot({ path: path.join(output, engine.name() + '-map-phone.png') });
  await act('card', phone).click();
  await page.locator('#messagesList .rai-visual-number[data-field="item-0"]').fill('180');
  const update = { id: 94, role: 'assistant', content: fence({ ...spec, title: 'Third proposal' }) };
  await page.evaluate(message => patchMessagesById([...appState.messages, { ...message, is_live_stream: true }]), update);
  assert.equal(await page.locator('#messagesList .rai-map').count(), 2);
  await page.evaluate(message => patchMessagesById([...appState.messages.slice(0, -1), message]), update);
  await phone.locator('summary').click();
  assert.equal(await phone.getByLabel('Node label').count(), 1, 'synced mobile message owns the live editor');
  await act('keep', phone).click();
  await saved(phone);
  await page.setViewportSize({ width: 1280, height: 900 });
  await saved();
  assert.equal(await node('cost').textContent(), 'Mobile edit');
  await node('cost').click();
  const turns = streams.length;
  await act('expand').click();
  assert.match(await page.locator('#messageInput').inputValue(), /Mobile edit.*trip/);
  assert.equal(streams.length, turns, 'AI branch expansion stages a draft');
  await page.locator('#messageInput').fill('');
  await page.evaluate(() => toggleSessionCanvas(true));
  const extra = { ...spec, id: 'second', title: 'New map' };
  await page.evaluate(content => {
    appState.messages.push({ id: 101, role: 'assistant', content });
    renderMessages();
  }, fence(extra));
  const second = page.locator('.decision-auto-card [data-map-id="second"]');
  await act('show', second).click();
  await page.locator('#nodesLayer [data-node-id="mindmap:second:root"]').waitFor();
  await page.evaluate(async () => {
    await chatFlowState.savePromise;
    undoLastCanvasPatch();
    await chatFlowState.savePromise;
    await toggleSessionCanvas(false);
  });
  assert.equal(store.canvas_state.nodes.some(node => node.mindMap?.id === 'second'), false);
  assert.equal(cost().content, 'Mobile edit');
  const total = calls.length;
  await page.evaluate(source => {
    advanceSessionNavigation();
    appState.currentSession = null;
    appState.currentSessionMemoryMode = 'classic-temp';
    appState.messages = [source];
    renderMessages({ forceFull: true });
  }, source);
  await map.getByLabel('Node label').fill('Temporary');
  await map.getByLabel('Map title').fill('Temporary plan');
  await page.evaluate(content => {
    appState.messages.push({ id: 103, role: 'assistant', content });
    renderMessages();
  }, fence({ type: 'remove', id: 'trip' }));
  await act('save').click();
  assert.equal(await node('root').textContent(), 'Temporary');
  assert.equal(await map.locator('.rai-visual-title').textContent(), 'Temporary plan');
  assert.equal(await act('canvas').count(), 0);
  assert.equal(calls.length, total);
  let release;
  hold = new Promise(resolve => { release = resolve; });
  await setup([source]);
  await map.getByText('Loading…').waitFor();
  await page.evaluate(() => {
    appState.user = { id: 88 };
    appState.messages = [];
    renderMessages({ forceFull: true });
  });
  release();
  hold = null;
  assert.deepEqual(await page.evaluate(() => decisionWorkbenchController.getVisualState()), []);
  assert.equal(await page.locator('.rai-map').count(), 0);
  assert.deepEqual(dialogs, []);
  console.log('Mind maps: PASS', engine.name(), 'send/SSE, cards, revision race, restore, undo, reviewed updates, canvas, phone, temporary and account switch');
}

async function main() {
  const server = serveStatic();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    browser = await engine.launch({
      headless: true,
      ...(process.env.RAI_QR_BROWSER_EXECUTABLE ? { executablePath: process.env.RAI_QR_BROWSER_EXECUTABLE } : {})
    });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 }, serviceWorkers: 'block'
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.route('**/api/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      let body = null;
      try { body = request.postDataJSON(); } catch (_) { /* Empty or non-JSON request. */ }
      requests.push({ method: request.method(), path: url.pathname, body });
      if (request.method() === 'POST' && /^\/api\/sessions\/[^/]+\/decision-pins\/choices$/.test(url.pathname)) {
        assert.ok(Number.isSafeInteger(body?.source_message_id) && Array.isArray(body.values));
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{"saved":true}' });
      }
      const match = url.pathname.match(/^\/api\/sessions\/([^/]+)\/decision-pins(?:\/(\d+))?$/);
      if (match) {
        const sessionId = decodeURIComponent(match[1]);
        const stored = pinsBySession.get(sessionId) || [];
        if (request.method() === 'GET') {
          return route.fulfill({ status: 200, contentType: 'application/json',
            body: JSON.stringify({ pins: stored }) });
        }
        if (request.method() === 'POST') {
          const pin = pinFor(sessionId, body?.source_message_id);
          pinsBySession.set(sessionId, [pin]);
          return route.fulfill({ status: 201, contentType: 'application/json',
            body: JSON.stringify({ pin, created: true }) });
        }
        if (request.method() === 'DELETE') {
          pinsBySession.set(sessionId, []);
          return route.fulfill({ status: 200, contentType: 'application/json',
            body: JSON.stringify({ success: true }) });
        }
      }
      return route.fulfill({ status: 401, contentType: 'application/json', body: '{}' });
    });

    await page.goto(origin + '/');
    await page.waitForFunction(() => typeof renderMessages === 'function'
      && typeof syncDecisionWorkbench === 'function'
      && window.RAIInteractiveVisuals && window.RAIDecisionWorkbench);

    const bootstrap = () => page.evaluate((content) => {
      advanceSessionNavigation();
      window.fixtureVisualContent = content;
      appState.token = 'decision-workbench-fixture';
      appState.user = { id: 7 };
      appState.language = 'zh-CN';
      appState.currentSession = { id: 'chat-a', title: '预算决策', model: 'gpt-6-luna', session_kind: 'chat' };
      appState.currentSessionMemoryMode = 'normal';
      appState.messages = [
        { id: 10, role: 'user', content: '帮我规划预算。' },
        { id: 11, role: 'assistant', content, model: 'gpt-6-luna', created_at: '2026-11-13 08:00:00' }
      ];
      showApp();
      renderMessages({ forceFull: true });
      syncDecisionWorkbench({ refresh: true });
    }, visualContent());
    await bootstrap();

    await page.waitForFunction(() => document.querySelectorAll('.decision-auto-card .rai-visual').length === 1);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const layout = () => page.evaluate(() => {
      const width = id => document.getElementById(id).getBoundingClientRect().width;
      return { app: width('appContainer'), sidebar: width('sidebar'), chat: width('chatPanel'), panel: width('decisionWorkbenchPanel') };
    });
    const initial = await layout();
    assert.equal(await page.locator('#messagesList .message-interactive-visual').count(), 0, 'desktop prose contains only compact workspace references');
    assert.equal(await page.locator('#messagesList .message-workspace-link').count(), 1);
    assert.equal(await page.locator('.input-toolbar #decisionPanelToggle').count(), 0);
    assert.ok(initial.chat > initial.panel && initial.chat > initial.sidebar, JSON.stringify(initial));
    assert.equal(initial.sidebar, 288);
    assert.equal(initial.panel, 368);
    assert.equal(await page.locator('.decision-auto-card').count(), 1, 'AI pins only the component');
    assert.ok(!(await page.locator('.decision-auto-card').textContent()).includes('先做预算'), 'long prose never becomes an automatic pin');
    assert.ok(!(await page.locator('.message.assistant .message-text').textContent()).includes('rai_visual'));
    const output = process.env.RAI_WORKBENCH_ARTIFACTS || path.join(require('node:os').tmpdir(), 'rai-decision-workbench-ui');
    fs.mkdirSync(output, { recursive: true });
    await page.screenshot({ path: path.join(output, engine.name() + '-adaptive-desktop.png') });

    const amount = () => page.locator('.decision-auto-card .rai-visual-number[data-field="item-0"]');
    // A pending explicit action keeps the choice for the next manual turn.
    await page.evaluate(() => { appState.pendingDomainMode = 'fixture-action'; });
    await amount().fill('600');
    await page.locator('.decision-auto-card [data-action="apply"]').click();
    assert.equal(await page.locator('#messageInput').inputValue(), '');
    assert.match(await page.evaluate(() => decisionWorkbenchController.takeChoiceSummary()), /600/);
    assert.ok(requests.some(request => request.method === 'POST' && request.path.endsWith('/decision-pins/choices')
      && request.body?.source_message_id === 11));
    assert.equal(await page.evaluate(() => decisionWorkbenchController.takeChoiceSummary()), '');
    assert.equal(requests.some(request => request.path.endsWith('/chat/stream')), false);
    await page.evaluate(() => { appState.pendingDomainMode = null; });
    assert.equal(await page.evaluate(() => decisionWorkbenchController.getVisualState()[0].items[0].value), 600);
    assert.equal(await page.evaluate(() => appState.messages[1].content.includes('"value":500')), true);

    await amount().evaluate(node => { window.originalDecisionInput = node; });
    await page.locator('#decisionPanelToggle').click();
    await page.locator('#decisionWorkbenchPanel').waitFor({ state: 'hidden' });
    await page.evaluate(() => syncDecisionWorkbench());
    assert.equal(await page.locator('#decisionWorkbenchPanel').isVisible(), false, 'same cards never reopen a user-closed workspace');
    assert.equal(await page.locator('#messagesList .message-workspace-slot .rai-visual-number[data-field="item-0"]').evaluate(node => node === window.originalDecisionInput), true, 'closing returns the live input to the source reply');
    await page.locator('#decisionPanelToggle').press('Enter');
    assert.equal(await amount().evaluate(node => node === window.originalDecisionInput), true);
    assert.equal(await amount().inputValue(), '600');
    const wheelArea = page.locator('#wheelFixture');
    await page.evaluate(() => {
      const area = document.createElement('div');
      area.id = 'wheelFixture';
      area.className = 'message-text';
      area.style.cssText = 'position:absolute;left:10px;top:60px;width:220px;height:160px;overflow:auto;z-index:100';
      area.innerHTML = '<div class="table-wrapper" style="margin:0"><table style="min-width:550px;height:300px"><tr><td>Wide</td></tr></table></div><div style="height:600px"></div>';
      document.getElementById('chatPanel').append(area);
    });
    await wheelArea.hover({ position: { x: 80, y: 60 } });
    const wheelState = () => wheelArea.evaluate(area => [area.firstChild.scrollLeft, area.scrollTop]);
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(() => document.querySelector('#wheelFixture > div').scrollLeft > 0);
    assert.equal((await wheelState())[1], 0);
    await page.mouse.wheel(0, 700);
    await page.waitForFunction(() => { const table = document.querySelector('#wheelFixture > div'); return table.scrollLeft >= table.scrollWidth - table.clientWidth - 1; });
    await page.mouse.wheel(0, 60);
    await page.waitForFunction(() => document.getElementById('wheelFixture').scrollTop > 0);
    await page.mouse.wheel(0, -700);
    await page.waitForFunction(() => document.querySelector('#wheelFixture > div').scrollLeft === 0);
    await page.mouse.wheel(0, -120);
    await page.waitForFunction(() => document.getElementById('wheelFixture').scrollTop === 0);
    await wheelArea.evaluate(area => { area.querySelector('table').style.minWidth = '0'; });
    await page.mouse.wheel(0, 60);
    await page.waitForFunction(() => document.getElementById('wheelFixture').scrollTop > 0);
    await wheelArea.evaluate(area => area.remove());
    await page.locator('#messageInput').focus();
    await page.evaluate(() => {
      const spec = RAIInteractiveVisuals.parseBlocks(appState.messages[1].content)[0].spec;
      appState.messages.push({ id: 13, role: 'assistant', content: 'The budget is updated.\n\n```rai_visual\n' + JSON.stringify({ ...spec, budget: 1200 }) + '\n```' });
      renderMessages();
    });
    assert.equal(await page.locator('.decision-auto-card').count(), 1, 'same ID updates the existing task component');
    assert.equal(await page.locator('.decision-auto-card .rai-visual-number[data-field="budget"]').inputValue(), '1200');
    assert.equal(await page.locator('#messageInput').evaluate(node => document.activeElement === node), true, 'AI updates preserve composer focus');

    await page.locator('.message.assistant .decision-pin-action').first().click();
    await page.waitForFunction(() => document.querySelectorAll('.decision-pin-card:not(.decision-auto-card)').length === 1);
    assert.equal(requests.filter(request => request.method === 'POST' && request.path.endsWith('/decision-pins')).length, 1, 'full-message pinning requires explicit user action');

    const drag = async (selector, delta) => {
      const rect = await page.locator(selector).boundingBox();
      await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
      await page.mouse.down();
      await page.mouse.move(rect.x + rect.width / 2 + delta, rect.y + rect.height / 2, { steps: 5 });
      await page.mouse.up();
    };
    await drag('.decision-resize-sidebar', 30);
    await drag('.decision-resize-panel', -20);
    const resized = await layout();
    const pointerSidebarWidth = initial.sidebar + 30;
    assert.ok(Math.abs(resized.sidebar - pointerSidebarWidth) <= 1, JSON.stringify(resized));
    assert.ok(Math.abs(resized.panel - 388) <= 1, JSON.stringify(resized));
    await page.locator('.decision-resize-sidebar').focus();
    await page.keyboard.press('ArrowRight');
    const keyboardSidebarWidth = pointerSidebarWidth + 16;
    assert.equal((await layout()).sidebar, keyboardSidebarWidth, 'keyboard resizing follows the same constraints');
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('rai-decision-layout:/')));
    assert.equal(saved.sidebarWidth, keyboardSidebarWidth);
    assert.equal(saved.panelWidth, 388);
    assert.deepEqual(Object.keys(saved).sort(), ['collapsed', 'panelWidth', 'sidebarWidth']);
    assert.equal(requests.some(request => request.body?.sidebarWidth), false, 'device layout is never synchronized to the server');
    await page.locator('#decisionSidebarToggle').click();
    assert.equal((await layout()).sidebar, 64);
    assert.equal(await page.locator('#sidebar').evaluate(node => node.inert), false);
    assert.equal(await page.locator('.decision-sidebar-rail').isVisible(), true);
    await page.locator('#decisionSidebarToggle').click();

    await page.setViewportSize({ width: 393, height: 852 });
    await page.waitForFunction(() => document.querySelectorAll('#messagesList .message-interactive-visual').length === 2);
    assert.equal(await page.locator('#decisionWorkbenchPanel').isVisible(), false);
    assert.equal(await page.locator('#decisionPanelToggle').isVisible(), false);
    assert.equal(await page.locator('.decision-pin-action').first().isVisible(), false);
    const order = await page.locator('.message.assistant .message-text').first().evaluate(node => Array.from(node.children).map(child => child.className));
    assert.deepEqual(order, ['message-prose', 'message-interactive-visual', 'message-prose'], 'mobile components keep their original position between paragraphs');
    const inline = page.locator('#messagesList .message-interactive-visual').last();
    await inline.locator('.rai-visual-number[data-field="item-0"]').fill('625');
    await inline.locator('[data-action="apply"]').scrollIntoViewIfNeeded();
    await page.locator('#messageInput').fill('推荐哪个？');
    await inline.locator('[data-action="apply"]').click();
    assert.equal(await page.locator('#messageInput').inputValue(), '推荐哪个？');
    assert.match(await page.evaluate(() => decisionWorkbenchController.takeChoiceSummary()), /625/);
    assert.equal(await page.evaluate(() => decisionWorkbenchController.getVisualState()[0].items[0].value), 625);
    await page.locator('#messagesList .message-interactive-visual').first().locator('.rai-visual-number[data-field="item-0"]').fill('900');
    assert.equal(await page.evaluate(() => decisionWorkbenchController.getVisualState()[0].items[0].value), 625,
      'editing a historical card cannot overwrite the latest task state');
    await page.evaluate(() => {
      appState.messages.push({ role: 'assistant', content: window.fixtureVisualContent });
      renderMessages({ forceFull: true });
    });
    const migrating = page.locator('#messagesList .message-interactive-visual').last();
    await migrating.locator('.rai-visual-number[data-field="item-0"]').fill('630');
    await page.evaluate(() => patchMessagesById(appState.messages.map((message, index) =>
      index === appState.messages.length - 1 ? { ...message, id: 77 } : message)));
    assert.equal(await page.evaluate(() => decisionWorkbenchController.getVisualState()[0].items[0].value), 630);
    await migrating.locator('.rai-visual-number[data-field="item-0"]').fill('777');
    assert.equal(await page.evaluate(() => decisionWorkbenchController.getVisualState()[0].items[0].value), 777,
      'inline callbacks follow the database-ID migration after the DOM is preserved');
    assert.match(await page.evaluate(() => decisionWorkbenchController.takeChoiceSummary()), /777/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await page.locator('#messageInput').fill('');
    await inline.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, engine.name() + '-adaptive-phone.png') });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForFunction(() => !!document.querySelector('.decision-auto-card .rai-visual-number'));
    assert.equal(await amount().inputValue(), '777', 'breakpoint changes preserve current control values');
    assert.equal(await page.locator('#messagesList .message-interactive-visual').count(), 0);
    await page.evaluate(() => {
      appState.messages.push({ ...appState.messages.at(-1), id: 14 });
      renderMessages();
    });
    assert.equal(await amount().inputValue(), '500', 'an authoritative same-ID replacement resets values even when its definition repeats an earlier version');

    const streamed = await page.evaluate(() => {
      const live = { id: 12, role: 'assistant', content: 'Generating', model: 'gpt-6-luna', is_live_stream: true };
      const node = prepareMessageElement(live, { animate: false });
      document.getElementById('messagesList').appendChild(node);
      finishMessageNodeInPlace(node, { ...live, content: window.fixtureVisualContent, is_live_stream: false }, {
        sessionId: appState.currentSession.id, generation: appState.sessionNavigationGeneration
      });
      return { links: node.querySelectorAll('.message-workspace-link').length, raw: node.querySelector('.message-text')?.textContent.includes('rai_visual') };
    });
    assert.equal(streamed.links, 1);
    assert.equal(streamed.raw, false);

    await page.reload();
    await page.waitForFunction(() => typeof renderMessages === 'function');
    await bootstrap();
    await page.waitForFunction(() => document.querySelectorAll('.decision-auto-card').length === 1);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal((await layout()).sidebar, keyboardSidebarWidth, 'device width survives reload');
    assert.equal((await layout()).panel, 388);
    await page.evaluate(() => {
      appState.confirmedCacheUserId = appState.user.id;
      window.originalCacheRead = RAIConversationCache.getConversation;
      RAIConversationCache.getConversation = () => new Promise(resolve => { window.finishCacheRead = resolve; });
      appState.sessions = [{ id: 'chat-b', title: 'Another chat', model: 'gpt-6-luna', session_kind: 'chat' }];
      window.pendingNavigation = loadSession('chat-b');
    });
    await page.waitForFunction(() => typeof window.finishCacheRead === 'function');
    assert.equal(await page.locator('.decision-auto-card').count(), 0, 'slow navigation never attaches previous conversation components to the next scope');
    assert.deepEqual(await page.evaluate(() => decisionWorkbenchController.getVisualState()), []);
    await page.evaluate(async () => {
      finishCacheRead({ messages: [] });
      await pendingNavigation;
      RAIConversationCache.getConversation = originalCacheRead;
    });
    await page.waitForFunction(() => document.querySelectorAll('.decision-pin-card').length === 0);
    assert.equal(await page.locator('#decisionWorkbenchPanel').isVisible(), false, 'ordinary chats start with a closed workspace');
    assert.deepEqual(await page.evaluate(() => decisionWorkbenchController.getVisualState()), []);
    assert.equal(await page.evaluate(async () => {
      const pending = pendingHistory;
      return pending?.generation === appState.sessionNavigationGeneration && await pending.ready === false;
    }), true, 'failed chat-b refresh must block this navigation until a retry or a switch');
    await mindMapCases(page, bootstrap, output);
    assert.deepEqual(pageErrors.filter(message => /decision|visual|workbench/i.test(message)), []);
    await context.close();
    console.log(`decision-workbench app integration: PASS (${engine.name()}); automatic partial pins, same-id updates, inline phone controls, draft state, resizing, device persistence, rail and stream finalization`);
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
