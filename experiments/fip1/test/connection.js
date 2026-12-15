'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join, resolve, sep, extname } = require('node:path');
const { Worker, isMainThread, workerData, parentPort } = require('node:worker_threads');
const { certificate, signFixture, vector } = require('./sign-fixture');
const { routes } = require('./connection-routes');

const origin = 'http://127.0.0.1:43171';
const audience = origin + '/beta/';
const publicRoot = resolve(__dirname, '../../../public');
const start = vector.not_before * 1000 + 3600000;
const proofPath = '/api/identity/fip1';
const statusPath = '/api/identity/fip1/status';
const headers = { origin, 'content-type': 'application/json' };
const requirement = 'rai.connection.fip1:/beta/';

function sign(data) {
  assert.equal(JSON.parse(data.toString())[1], audience);
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: data });
    worker.once('message', resolve);
    worker.once('error', reject);
  });
}

async function routeTests() {
  const host = routes(audience, () => start);
  const body = { nonce: '0'.repeat(64), issuedAt: start };
  const post = (data = body, options = headers) => host.dispatch('POST', proofPath, options, data);
  const status = server => server.dispatch('GET', statusPath, {});
  const unprovisioned = await status(host);
  assert.equal(unprovisioned.status, 200);
  assert.equal(unprovisioned.contentType, 'application/json');
  assert.equal(unprovisioned.headers['Cache-Control'], 'no-store');
  assert.deepEqual(JSON.parse(unprovisioned.body), {
    signerReady: false, certificateValid: false, audienceReady: false
  });
  assert.equal((await post()).status, 503);
  const calls = [];
  host.locals.fip1Signer = { audience, certificate, sign(data) { calls.push(JSON.parse(data)); return Buffer.alloc(119432); } };
  assert.deepEqual(JSON.parse((await status(host)).body), {
    signerReady: true, certificateValid: true, audienceReady: true
  });
  assert.equal(calls.length, 0, 'status inspection never signs an identity');
  host.locals.fip1Signer.audience = origin + '/';
  assert.deepEqual(JSON.parse((await status(host)).body), {
    signerReady: true, certificateValid: true, audienceReady: false
  });
  host.locals.fip1Signer.audience = audience;
  const expired = routes(audience, () => vector.not_after * 1000);
  expired.locals.fip1Signer = host.locals.fip1Signer;
  assert.deepEqual(JSON.parse((await status(expired)).body), {
    signerReady: true, certificateValid: false, audienceReady: true
  });
  const insecure = routes('http://example.com/beta/', () => start);
  insecure.locals.fip1Signer = { ...host.locals.fip1Signer, audience: 'http://example.com/beta/' };
  assert.deepEqual(JSON.parse((await status(insecure)).body), {
    signerReady: true, certificateValid: true, audienceReady: false
  });
  for (const partial of [{ origin: origin + '.invalid' }, { cookie: 'test=yes' }, { authorization: 'test' }]) {
    assert.equal((await post(body, { ...headers, ...partial })).status, 403);
  }
  for (const data of [{ ...body, nonce: 'invalid' }, { ...body, issuedAt: start - 30001 },
    { ...body, issuedAt: start + 30001 }, { ...body, arbitrary: 'payload' }, null]) {
    assert.equal((await post(data)).status, 400);
  }
  host.locals.fip1Signer.audience = origin + '/';
  assert.equal((await post()).status, 503);
  host.locals.fip1Signer.audience = audience;
  const outside = routes('https://rai.invalid/', () => start);
  outside.locals.fip1Signer = { ...host.locals.fip1Signer, audience: 'https://rai.invalid/' };
  assert.equal((await outside.dispatch('POST', proofPath, { ...headers, origin: 'https://rai.invalid' }, body)).status, 503);
  assert.equal(calls.length, 0);
  const first = post();
  assert.equal((await post()).status, 503);
  const response = await first;
  assert.equal(response.status, 200);
  assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.deepEqual(calls, [['RAI-Web/connection/v1', audience,
    'b0839c43d7219fbc3dc175423a57bd6a0dd289e74d976d10e3a4aad832285449', body.nonce, start, start + 180000]]);
  const inFlight = post();
  host.locals.fip1Signer = null;
  assert.equal((await inFlight).status, 503);
  for (const name of ['test/sign-fixture.js', 'test/vector.json', 'identity-check.js']) {
    assert.equal((await host.dispatch('GET', '/_fip/' + name, {})).status, 404);
  }
}

async function withBrowser(engine, run) {
  const browser = await engine.launch({ headless: true, executablePath: process.env['FIP_' + engine.name().toUpperCase()] });
  const context = await browser.newContext({ serviceWorkers: 'block', locale: 'en-US',
    viewport: engine.name() === 'webkit' ? { width: 390, height: 844 } : { width: 1280, height: 900 } });
  const errors = [], api = [], proofs = [], assets = [], modules = [];
  const state = { mode: 'sign', now: start, last: null, omitModule: false };
  const host = routes(audience, () => state.now);
  host.locals.fip1Signer = { audience, certificate, async sign(data) {
    if (state.mode === 'replay') return state.last;
    if (state.mode === 'corrupt') return Buffer.alloc(119432);
    if (state.mode === 'hold') return new Promise(resolve => { state.release = resolve; });
    state.last = await sign(data);
    return state.last;
  } };
  const token = 'fixture.' + Buffer.from(JSON.stringify({ sub: '7', sid: 's'.repeat(32), exp: start / 1000 + 7200 })).toString('base64url') + '.signature';
  await context.addCookies([{ url: origin, name: 'fixture', value: 'present' }]);
  await context.addInitScript(value => {
    if (location.hostname !== '127.0.0.1') return;
    localStorage.setItem('rai_token', value);
    localStorage.setItem('rai_language', 'en');
  }, token);
  context.on('page', page => {
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', msg => {
      if (msg.type() === 'error' && /wasm|worker|fip|content security policy/i.test(msg.text())) console.log(msg.text().slice(0, 230));
    });
  });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    const beta = url.pathname.startsWith('/beta/');
    const path = url.pathname.replace(/^\/beta\//, '/');
    const reply = data => route.fulfill(data).catch(() => {});
    if (path.startsWith('/fip-')) modules.push(path);
    if (path === statusPath) return reply(await host.dispatch('GET', path, {}));
    if (path === proofPath || path.startsWith('/_fip/')) {
      const proof = path === proofPath;
      const body = proof ? request.postDataJSON() : undefined;
      const incoming = await request.allHeaders();
      if (proof) proofs.push({ body, headers: incoming, beta });
      else assets.push(path);
      if (proof && state.mode === 'redirect') return reply({ status: 307, headers: { location: '/beta/api/redirected' } });
      const result = await host.dispatch(request.method(), path, incoming, body);
      if (proof && result.status !== 200) console.log('proof HTTP', result.status, incoming.origin);
      return reply(result);
    }
    if (path.startsWith('/api/')) {
      api.push({ path, beta, method: request.method(), auth: request.headers().authorization });
      const json = data => reply({ contentType: 'application/json', body: JSON.stringify(data) });
      if (path === '/api/user/profile') return json({ id: 7, username: 'Fixture', onboardingCompletedVersion: 99, guide_completed_version: 99 });
      if (path === '/api/auth/refresh') return json({ success: true, token });
      if (path === '/api/chat/stream') return reply({ contentType: 'text/event-stream',
        body: 'data: {"type":"content","content":"Verified fixture response"}\n\ndata: {"type":"done"}\n\n' });
      if (path === '/api/sessions' && request.method() === 'POST') return json({ id: 'qa-chat', title: 'Test' });
      if (path.endsWith('/prompt-identity')) return json(request.postDataJSON());
      if (path.endsWith('/messages')) return json([]);
      if (path.endsWith('/stream-events')) return reply({ contentType: 'text/event-stream', body: '' });
      return json({ success: true, sessions: [], pinned: [], folders: [], files: [], announcements: [], models: [], data: [], membership: 'free' });
    }
    const file = resolve(publicRoot, '.' + (path === '/' ? '/index.html' : path));
    if (!file.startsWith(publicRoot + sep)) return route.abort();
    if (path === '/runtime-config.js') return reply({ contentType: 'text/javascript', body: 'window.__RAI_RUNTIME_CONFIG = ' +
      JSON.stringify({ publicBaseUrl: beta ? audience : origin + '/' }) });
    if (path === '/fip-trust.js' && beta) return reply({ contentType: 'text/javascript',
      body: 'window.RaiFipTrust = Object.freeze(' + JSON.stringify({ [audience]: certificate.toString('base64') }) + ');' });
    if (path === '/fip-connection.js' && state.omitModule) return route.abort();
    const contentType = ({ '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' })[extname(file)] || 'application/octet-stream';
    const csp = "default-src 'self'; script-src 'self'; worker-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:";
    try { return reply({ contentType, headers: { 'Content-Security-Policy': csp }, body: readFileSync(file) }); }
    catch (_) { return reply({ status: 404 }); }
  });
  async function open(address) {
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date(start));
    page.setDefaultTimeout(35000);
    await page.goto(address, { waitUntil: 'domcontentloaded' });
    return page;
  }
  try {
    await run({ open, api, proofs, assets, modules, state, token, errors });
    assert.deepEqual(errors, []);
  } catch (error) {
    console.log('Fixture trace', { api: api.map(row => row.path).slice(-12), proofs: proofs.length, assets, errors });
    throw error;
  } finally { await browser.close(); }
}

async function authenticated(page) {
  await page.waitForFunction(() => typeof appState === 'object' && appState.authState === 'authenticated' && appState.user?.id === 7);
}

async function openSettings(page) {
  await page.evaluate(() => { openSettings(); switchSettingsSection('security'); });
  await page.waitForFunction(() => Boolean(window.RaiFipConnection));
  await page.locator('#fipToggle').waitFor();
}

async function expectState(page, state) {
  await page.waitForFunction(() => window.RaiFipConnection && !['checking', 'idle'].includes(window.RaiFipConnection.state));
  assert.equal(await page.locator('#fipStatus').getAttribute('data-state'), state);
}

async function integration({ open, api, proofs, assets, modules, state, token }) {
  const page = await open(audience);
  await authenticated(page);
  assert.equal(proofs.length, 0);
  assert.equal(await page.evaluate(() => WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0])).then(() => true, () => false)), false);
  assert.deepEqual(modules, [], 'no FIP modules on ordinary startup');
  assert.deepEqual(assets, [], 'no worker or WASM on ordinary startup');
  await page.evaluate(() => { openSettings(); switchSettingsSection('general'); });
  await page.waitForFunction(() => Array.from(document.styleSheets).some(sheet => sheet.href?.includes('/settings.css?')));
  assert.deepEqual(modules, [], 'general settings stay lazy');
  await page.evaluate(() => switchSettingsSection('security'));
  await page.waitForFunction(() => Boolean(window.RaiFipConnection));
  assert.deepEqual(modules.sort(), ['/fip-connection.js', '/fip-settings.css', '/fip-settings.js', '/fip-trust.js']);
  assert.deepEqual(assets, [], 'opening Security does not download the verifier');
  assert.equal(await page.locator('#fipTitle').textContent(), 'Advanced protection mode');
  assert.match(await page.locator('#fipDescription').textContent(), /FIP\/1.*site signature.*TLS encrypts/);
  assert.ok(await page.locator('#fipSettings').evaluate(card => card.scrollWidth <= card.clientWidth + 1));
  console.log('PASS zero FIP requests on startup and General, four optional assets in Security');
  assert.equal(await page.locator('#fipToggle').getAttribute('aria-checked'), 'false');
  await page.locator('#fipToggle').click();
  await expectState(page, 'verified');
  assert.equal(proofs.length, 1);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), requirement), '1');
  console.log('PASS settings enable, signed nonce and strict document CSP');
  await page.evaluate(() => RaiUserActivity.record('ui', 'fixture_reload'));
  api.length = 0;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.RaiFipConnection?.state === 'checking');
  assert.deepEqual(api, []);
  await expectState(page, 'verified');
  await authenticated(page);
  assert.equal(proofs.length, 2);
  assert.ok(api.some(row => row.path === '/api/user/profile' && row.auth === 'Bearer ' + token));
  for (const { body, headers, beta } of proofs) {
    assert.ok(beta);
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.authorization, undefined);
    assert.deepEqual(Object.keys(body), ['nonce', 'issuedAt']);
  }
  assert.notEqual(proofs[0].body.nonce, proofs[1].body.nonce);
  await page.waitForFunction(() => document.getElementById('settingsUsernameInput')?.dataset.settingsDirtyBound === '1' && !appState.syncInFlight);
  await page.evaluate(async () => {
    appState.currentSession = { id: 'qa-chat', title: 'Test', session_kind: 'chat' };
    await sendMessage('Test a signed connection');
  });
  assert.ok(api.some(row => row.path === '/api/chat/stream' && row.auth === 'Bearer ' + token));
  await page.locator('#messagesList').getByText('Verified fixture response', { exact: false }).first().waitFor({ timeout: 5000 });
  assert.equal(proofs.length, 2);
  console.log('PASS fresh startup before profile and real sendMessage stream');
  state.mode = 'replay';
  state.now = start + 180000;
  await page.clock.setFixedTime(new Date(state.now));
  assert.equal(await page.evaluate(async () => {
    const results = await Promise.allSettled([fetch('/beta/api/user/profile'), fetch('/beta/api/auth/refresh')]);
    return results.every(row => row.status === 'rejected');
  }), true);
  assert.equal(proofs.length, 3, 'expiry starts one shared recheck');
  await expectState(page, 'failed');
  const activityCount = api.filter(row => row.path === '/api/user/activity').length;
  await page.evaluate(async () => {
    RaiUserActivity.record('ui', 'fixture_blocked');
    await RaiUserActivity.flush();
  });
  assert.equal(api.filter(row => row.path === '/api/user/activity').length, activityCount);
  console.log('PASS expiry and concurrent renewal reject the preceding signature');
  state.now = start;
  await page.clock.setFixedTime(new Date(start));
  api.length = 0;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expectState(page, 'failed');
  await page.locator('#fipDialog[open]').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const denied = await page.evaluate(async () => {
    await loadFeature('uploads');
    const requests = [fetch('/beta/api/chat/stream', { method: 'POST' }),
      RAI_SESSION_FETCH('/beta/api/auth/refresh'), fetch(new Request(location.origin + '/beta/api/user/profile')),
      uploadFileWithProgress(new File(['qa'], 'qa.txt'), { uploadId: 'fixture' }, captureUserAuthContext()),
      fetch('/api/chat/stream'), fetch('/beta/generated-images/fixture.png')];
    return (await Promise.allSettled(requests)).every(result => result.status === 'rejected');
  });
  assert.equal(denied, true);
  assert.deepEqual(api, []);
  assert.equal(proofs.length, 4);
  state.mode = 'redirect';
  await page.locator('#fipRetry').click();
  await expectState(page, 'failed');
  assert.deepEqual(api, []);
  state.mode = 'corrupt';
  await page.locator('#fipRetry').click();
  await expectState(page, 'failed');
  assert.deepEqual(api, []);
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#fipExit').click();
  await authenticated(page);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), requirement), '0');
  console.log('PASS replay, redirect, corrupt proof, blocked fetch/XHR and deliberate recovery');
}

async function boundaries({ open, api, proofs, state, errors }) {
  const root = await open(origin + '/?fip=1#fip-check');
  await authenticated(root);
  await root.locator('#fipDialog[open]').waitFor();
  assert.equal(await root.evaluate(() => RaiFipConnection.required), false);
  await root.locator('#fipRetry').click();
  await expectState(root, 'unprovisioned');
  await root.locator('#fipExit').click();
  await openSettings(root);
  assert.equal(await root.locator('#fipToggle').isDisabled(), true);
  assert.equal(await root.locator('#fipToggle').getAttribute('aria-checked'), 'false');
  await expectState(root, 'unprovisioned');
  await root.evaluate(() => RAILocale.setPreference('zh-TW'));
  assert.equal(await root.locator('#fipTitle').textContent(), '進階防護模式');
  assert.match(await root.locator('#fipDescription').textContent(), /FIP\/1.*網站簽章.*TLS 負責加密/);
  assert.match(await root.locator('#fipDialogStatus').textContent(), /憑證/);
  await root.evaluate(() => RAILocale.setPreference('zh-CN'));
  assert.equal(await root.locator('#fipTitle').textContent(), '高级防护模式');
  assert.match(await root.locator('#fipDescription').textContent(), /FIP\/1.*站点签名.*TLS 负责加密/);
  assert.match(await root.locator('#fipDialogStatus').textContent(), /证书/);
  assert.equal(proofs.length, 0);
  api.length = 0;
  // A saved preference from a previous deployment must still block startup.
  await root.evaluate(() => localStorage.setItem('rai.connection.fip1:/', '1'));
  const blocked = await open(origin + '/');
  await expectState(blocked, 'unprovisioned');
  assert.deepEqual(api, []);
  const beta = await open(audience);
  await authenticated(beta);
  assert.ok(api.every(row => row.beta));
  assert.equal(await beta.evaluate(() => requiresFip()), false);
  blocked.once('dialog', dialog => dialog.accept());
  await blocked.locator('#fipExit').click();
  await authenticated(blocked);
  await root.waitForFunction(() => !RaiFipConnection.required);
  await root.close();
  await blocked.close();
  console.log('PASS test link, unprovisioned startup, translations, path isolation and cross-tab disable');
  await openSettings(beta);
  state.mode = 'hold';
  await beta.locator('#fipToggle').click();
  await beta.waitForFunction(() => RaiFipConnection.state === 'checking');
  await beta.evaluate(() => {
    window.pendingCall = fetch('/beta/api/held', { method: 'POST' }).then(() => 'sent', () => 'blocked');
  });
  const deadline = Date.now() + 5000;
  while (!state.release && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(state.release);
  beta.once('dialog', dialog => dialog.accept());
  await beta.locator('#fipToggle').click();
  state.release(Buffer.alloc(119432));
  assert.equal(await beta.evaluate(() => window.pendingCall), 'blocked');
  assert.ok(!api.some(row => row.path === '/api/held'));
  assert.equal(await beta.evaluate(() => RaiFipConnection.required), false);
  console.log('PASS disable cancels pending operations without releasing them');
  state.omitModule = true;
  await beta.evaluate(key => localStorage.setItem(key, '1'), requirement);
  await beta.close();
  api.length = 0;
  const missing = await open(audience);
  await missing.locator('#fipDialog[open]').waitFor();
  assert.match(await missing.locator('#fipDialogTitle').textContent(), /could not load/);
  assert.deepEqual(api, []);
  assert.deepEqual(errors, []);
  console.log('PASS missing connection module blocks saved opt-in');
}

if (!isMainThread) {
  parentPort.postMessage(signFixture(workerData));
} else {
  test('Fail-closed proof handler and exact asset scope', routeTests);
  const { chromium, webkit } = require('playwright');
  for (const engine of [chromium, webkit]) {
    test(engine.name() + ' settings boundaries', () => withBrowser(engine, boundaries));
    test(engine.name() + ' signed RAI Web connection', () => withBrowser(engine, integration));
  }
}
