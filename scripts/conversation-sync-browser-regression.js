'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { chromium, devices, webkit } = require('playwright');

const engine = process.env.RAI_BROWSER_ENGINE === 'webkit' ? webkit : chromium;
const publicRoot = path.resolve(__dirname, '../public');
const token = (id, sid = String(id).repeat(32)) => 'fixture.' + Buffer.from(JSON.stringify({
  sub: String(id), sid, exp: Math.floor(Date.now() / 1000) + 3600
})).toString('base64url') + '.signature';
const tokens = { 1: token(1), 2: token(2) };
let browser;

before(async () => { browser = await engine.launch(); });
after(async () => { await browser?.close(); });

async function withApp({ scope = '/', failure = '' } = {}, run) {
  const calls = [], errors = [], dialogs = [], streams = new Map();
  const chat = (id, title, content) => ({ id, title, revision: 1, messages: [{
    id: 10, role: 'assistant', content, created_at: '2026-12-06T00:00:00Z'
  }] });
  const accounts = {
    1: [chat('shared', 'First account chat', 'First account answer'), chat('other', 'Other cached chat', 'Other cached answer')],
    2: [chat('shared', 'Second account chat', 'Second account answer')]
  };
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const relative = pathname.replace(/^\/beta\//, '/');
    const json = (data, status = 200, headers = {}) => res.writeHead(status,
      { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(data));
    res.setHeader('Cache-Control', 'no-store');
    if (relative.startsWith('/api/')) {
      const userId = Object.keys(tokens).find(id => req.headers.authorization === `Bearer ${tokens[id]}`);
      const chats = accounts[userId] || [];
      const sessions = chats.map(({ id, title, revision }) => ({ id, title, messages_revision: revision, session_kind: 'chat' }));
      const endpoint = relative.slice(4);
      calls.push({ endpoint, pathname, userId, method: req.method, etag: req.headers['if-none-match'] });
      if (endpoint === '/auth/refresh') return json({}, 401);
      if (endpoint === '/user/profile') return userId
        ? json({ id: Number(userId), username: `Fixture ${userId}`, onboardingCompletedVersion: 99 }) : json({}, 401);
      if (endpoint === '/user/membership') return json({ membership: 'free', canCheckin: true });
      if (endpoint === '/user/checkin') return json({ success: true, pointsGained: 20, totalPoints: 20 });
      if (endpoint === '/sessions') return json({ sessions, pinned: [], hasMore: false });
      if (endpoint === '/sessions/manifest') {
        const etag = '"' + [userId, ...chats.map(row => row.id + row.revision)].join('-') + '"';
        if (req.headers['if-none-match'] === etag) return res.writeHead(304, { ETag: etag }).end();
        return json({ sessions }, 200, { ETag: etag });
      }
      const match = /^\/sessions\/([^/]+)(?:\/(messages|stream-events))?$/.exec(endpoint);
      if (match) {
        const index = chats.findIndex(row => row.id === match[1]);
        const row = chats[index];
        if (!row) return json({}, 404);
        if (req.method === 'DELETE') { chats.splice(index, 1); return json({ success: true }); }
        if (match[2] === 'stream-events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"type":"session_stream_ready"}\n\n');
          streams.set(`${userId}:${row.id}`, res);
          return;
        }
        const etag = `"${userId}-${row.id}-${row.revision}"`;
        const headers = { ETag: etag, 'X-RAI-Messages-Revision': String(row.revision) };
        if (req.headers['if-none-match'] === etag) return res.writeHead(304, headers).end();
        return json(row.messages, 200, headers);
      }
      return json({ folders: [], models: [], announcements: [], files: [] });
    }
    if (relative === '/blank.html') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Account fixture</title>');
    if (relative === '/runtime-config.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end('');
    const file = path.resolve(publicRoot, '.' + (relative === '/' ? '/index.html' : relative));
    if (!file.startsWith(publicRoot + path.sep) || !fs.existsSync(file)) return res.writeHead(404).end();
    res.setHeader('Content-Type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
      '.svg': 'image/svg+xml', '.json': 'application/json' })[path.extname(file)] || 'application/octet-stream');
    fs.createReadStream(file).pipe(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const context = await browser.newContext({
    ...(engine === webkit ? devices['iPhone 13'] : {}),
    serviceWorkers: 'block'
  });
  try {
    await context.route(url => url.origin !== origin, route => route.abort());
    await context.addInitScript(({ token, failure }) => {
      if (location.pathname === '/blank.html') return;
      localStorage.setItem('rai_token', token);
      const cache = { attempts: 0, clockOffset: 0 };
      window.cacheFixture = cache;
      const now = Date.now;
      Date.now = () => now() + cache.clockOffset;
      const open = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (name, version) {
        if (name !== 'rai-conversation-cache-v1') return open.call(this, name, version);
        cache.attempts++;
        if (failure === 'denied') throw new DOMException('Storage denied', 'SecurityError');
        if (failure === 'hang') return {};
        if (failure === 'first-error' && cache.attempts === 1) {
          const request = { error: new DOMException('Temporarily unavailable', 'UnknownError') };
          setTimeout(() => request.onerror?.(), 0);
          return request;
        }
        return open.call(this, name, version);
      };
    }, { token: tokens[1], failure });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    let confirmDelete = false;
    page.on('dialog', async dialog => {
      if (confirmDelete && dialog.type() === 'confirm') await dialog.accept();
      else { dialogs.push(dialog.message()); await dialog.dismiss(); }
    });
    await page.goto(origin + scope);
    await page.locator('.session-item[data-session-id="shared"]').first().waitFor({ state: 'attached' });
    await page.waitForFunction(() => appState.authState === 'authenticated' && !appState.syncInFlight);
    assert.ok(calls.some(call => call.endpoint === '/conversation-folders' && call.userId === '1'));
    await run({ page, context, origin, calls, accounts, streams, allowDelete: () => { confirmDelete = true; } });
    assert.deepEqual(dialogs, [], 'optional cache must not show an error dialog');
    assert.deepEqual(errors, [], 'no uncaught browser errors');
    assert.ok(calls.every(call => call.pathname.startsWith(scope + 'api/')));
  } finally {
    await context.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function openChat(page, id, answer) {
  const row = page.locator(`.session-item[data-session-id="${id}"]`).first();
  await row.evaluate(element => element.click());
  await page.locator('#messagesList').getByText(answer, { exact: true }).waitFor();
}

test('persistent open failure keeps beta login, open messages, list updates and delete online', async () => {
  await withApp({ scope: '/beta/', failure: 'denied' }, async ({ page, calls, accounts, allowDelete }) => {
    assert.equal(await page.evaluate(() => cacheFixture.attempts), 1);
    assert.equal(await page.evaluate(() => RAIConversationCache.isEnabled()), true);
    assert.equal(calls.some(call => call.endpoint.endsWith('/messages')), false, 'no background prewarming without storage');
    await openChat(page, 'shared', 'First account answer');
    accounts[1][0].title = 'Synced title';
    accounts[1][0].revision++;
    accounts[1][0].messages[0].content = 'Synced open answer';
    await page.evaluate(() => syncConversationsAcrossDevices({ force: true }));
    await page.getByText('Synced title', { exact: true }).first().waitFor({ state: 'attached' });
    await page.locator('#messagesList').getByText('Synced open answer', { exact: true }).waitFor();
    const reads = calls.filter(call => call.endpoint.endsWith('/messages')).length;
    await page.evaluate(() => syncConversationsAcrossDevices({ force: true }));
    assert.equal(calls.filter(call => call.endpoint.endsWith('/messages')).length, reads, 'same open revision needs no extra message fetch');
    assert.ok(calls.filter(call => call.endpoint === '/sessions/manifest').every(call => !call.etag));
    assert.equal(await page.evaluate(() => cacheFixture.attempts), 1, 'failing operations share the open cooldown');
    allowDelete();
    await page.evaluate(() => deleteSession({ stopPropagation() {} }, 'other'));
    assert.equal(calls.filter(call => call.method === 'DELETE' && call.endpoint === '/sessions/other').length, 1);
    assert.equal(await page.locator('.session-item[data-session-id="other"]').count(), 0);
  });
});

test('a stalled IndexedDB open has a deadline and the online shell and messages still load', async () => {
  await withApp({ failure: 'hang' }, async ({ page }) => {
    await openChat(page, 'shared', 'First account answer');
    assert.equal(await page.evaluate(() => cacheFixture.attempts), 1);
  });
});

test('a first open error recovers in place, warms offline chats and isolates account changes', async () => {
  await withApp({ failure: 'first-error' }, async ({ page, context, origin, calls }) => {
    await openChat(page, 'shared', 'First account answer');
    assert.equal(await page.evaluate(() => cacheFixture.attempts), 1);
    await page.evaluate(async () => {
      cacheFixture.clockOffset = 16000;
      await syncConversationsAcrossDevices({ force: true });
    });
    assert.deepEqual(await page.evaluate(async () => ({ attempts: cacheFixture.attempts,
      ids: await RAIConversationCache.cachedConversationIds() })), { attempts: 2, ids: ['other', 'shared'] });

    await context.setOffline(true);
    const reads = calls.filter(call => call.endpoint.endsWith('/messages')).length;
    await openChat(page, 'other', 'Other cached answer');
    await openChat(page, 'shared', 'First account answer');
    assert.equal(calls.filter(call => call.endpoint.endsWith('/messages')).length, reads);
    await context.setOffline(false);

    const peer = await context.newPage();
    await peer.goto(origin + '/blank.html');
    await page.bringToFront();
    await peer.evaluate(next => localStorage.setItem('rai_token', next), tokens[2]);
    await page.waitForFunction(() => appState.user?.id === 2 && appState.confirmedCacheUserId === 2 &&
      appState.sessions[0]?.title === 'Second account chat' && !appState.syncInFlight);
    await openChat(page, 'shared', 'Second account answer');
    assert.equal(await page.locator('#messagesList').getByText('First account answer', { exact: true }).count(), 0);
    assert.equal(await page.evaluate(async () => (await RAIConversationCache.getConversation('shared')).messages[0].content),
      'Second account answer');

    await peer.evaluate(() => localStorage.removeItem('rai_token'));
    await page.waitForFunction(() => appState.authState === 'anonymous' && !appState.currentSession && appState.messages.length === 0);
    await peer.evaluate(next => localStorage.setItem('rai_token', next), tokens[1]);
    await page.waitForFunction(() => appState.user?.id === 1 && appState.sessions[0]?.title === 'First account chat' && !appState.syncInFlight);
    await openChat(page, 'shared', 'First account answer');
    assert.equal(await page.locator('#messagesList').getByText('Second account answer', { exact: true }).count(), 0);
    await peer.close();
  });
});

test('online sync runs once before and after repeated check-ins and preserves active stream text', async () => {
  await withApp({}, async ({ page, context, calls, accounts, streams }) => {
    await openChat(page, 'shared', 'First account answer');
    await page.evaluate(() => {
      const sync = syncConversationsAcrossDevices;
      window.onlineSyncCalls = 0;
      window.syncConversationsAcrossDevices = (...args) => {
        window.onlineSyncCalls++;
        return sync(...args);
      };
    });
    const reconnect = async () => {
      const before = calls.filter(call => call.endpoint === '/sessions/manifest').length;
      assert.equal(await page.evaluate(() => {
        const count = onlineSyncCalls;
        window.dispatchEvent(new Event('online'));
        return onlineSyncCalls - count;
      }), 1);
      await page.waitForFunction(() => !appState.syncInFlight);
      assert.equal(calls.filter(call => call.endpoint === '/sessions/manifest').length, before + 1);
    };
    await reconnect();
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.evaluate(async () => { await userCheckin(); closeRaiCheckinDialog(); });
      await reconnect();
    }
    assert.equal(calls.filter(call => call.endpoint === '/user/checkin').length, 2);

    const manifests = () => calls.filter(call => call.endpoint === '/sessions/manifest').length;
    const beforeHidden = manifests();
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      window.dispatchEvent(new Event('online'));
    });
    assert.equal(manifests(), beforeHidden, 'background tabs skip network sync');
    const visible = page.waitForResponse(response => response.url().endsWith('/api/sessions/manifest'));
    await page.evaluate(() => {
      delete document.visibilityState;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await visible;
    await page.waitForFunction(() => !appState.syncInFlight);

    const stream = streams.get('1:shared');
    assert.ok(stream);
    const event = { sessionId: 'shared', requestId: 'pending-stream', role: 'assistant', content: 'Partial live answer' };
    stream.write(`data: ${JSON.stringify({ ...event, type: 'session_stream_delta' })}\n\n`);
    await page.locator('#messagesList').getByText(event.content, { exact: true }).waitFor();
    accounts[1][0].revision++;
    accounts[1][0].messages[0].content = 'Refreshed alongside stream';
    await reconnect();
    await page.locator('#messagesList').getByText('Refreshed alongside stream', { exact: true }).waitFor();
    assert.equal(await page.locator('#messagesList').getByText(event.content, { exact: true }).count(), 1);

    const beforeLocalStream = manifests();
    await page.evaluate(() => {
      appState.isStreaming = true;
      window.dispatchEvent(new Event('online'));
      appState.isStreaming = false;
    });
    assert.equal(manifests(), beforeLocalStream, 'reconnect cannot sync over a local generation');

    await context.setOffline(true);
    accounts[1][0].revision++;
    accounts[1][0].messages.push({ id: 11, role: 'assistant', request_id: event.requestId, content: 'Final answer after reconnect' });
    await context.setOffline(false);
    await page.locator('#messagesList').getByText('Final answer after reconnect', { exact: true }).waitFor();
    assert.equal(await page.locator('#messagesList').getByText(event.content, { exact: true }).count(), 0);
  });
});
