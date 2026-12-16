'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const sqlite = require('sqlite3');
const playwright = require('playwright');
const root = path.resolve(__dirname, '..');
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXb8AAAAASUVORK5CYII=', 'base64');
const token = id => 'fixture.' + Buffer.from(JSON.stringify({ sub: String(id), sid: 's'.repeat(32), exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url') + '.signature';

async function fixtureServer({ avatarImage = pixel } = {}) {
  const app = express();
  app.get(['/runtime-config.js', '/beta/runtime-config.js'], (_req, res) => res.type('js').send(''));
  app.get(['/avatars/old.png', '/beta/avatars/new.png'], (_req, res) => res.type('png').send(avatarImage));
  app.use('/beta', express.static(path.join(root, 'public')));
  app.use(express.static(path.join(root, 'public')));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  return { url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise(resolve => server.close(resolve)) };
}

async function mockAccounts(page) {
  let account = 1;
  let writeGate;
  const profiles = [null,
    { id: 1, username: '林然', email: 'lin@example.invalid', avatar_url: '/avatars/old.png', avatar_color: null },
    { id: 2, username: '👩🏽‍🚀 Morgan', email: 'morgan@example.invalid', avatar_url: null, avatar_color: null }];
  for (const profile of profiles.filter(Boolean)) Object.assign(profile, { onboardingCompletedVersion: 99, guideMascotEnabled: false, guideTapTargetEnabled: false });
  await page.route('**/api/**', async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname.replace(/^\/beta/, '');
    const raw = request.headers().authorization?.split(' ')[1];
    const id = raw ? Number(JSON.parse(Buffer.from(raw.split('.')[1], 'base64url')).sub) : account;
    const profile = profiles[id];
    if (pathname === '/api/auth/refresh') return route.fulfill({ json: { success: true, token: token(account), tokenExpiresAt: Date.now() + 3600000 } });
    if (pathname === '/api/user/profile') return route.fulfill({ json: profile });
    if (pathname === '/api/sessions/manifest') return route.fulfill({ json: { sessions: [
      { id: 'round62', title: 'Synthetic conversation', messages_revision: 1, session_kind: 'chat', updated_at: '2026-12-16T00:00:00Z' }
    ] } });
    if (pathname === '/api/user/memories') return route.fulfill({ json: { success: true, enabled: true, memories: [{ id: 15, content: 'Account ' + id + ' synthetic memory' }] } });
    if (pathname === '/api/user/avatar') {
      if (request.method() === 'PATCH') {
        const { color } = request.postDataJSON();
        if (writeGate) await writeGate;
        profile.avatar_color = color;
        return route.fulfill({ json: { success: true, avatar_color: color } });
      }
      profile.avatar_url = '/avatars/new.png';
      profile.avatar_color = null;
      return route.fulfill({ json: { success: true, avatar_url: profile.avatar_url, avatar_color: null } });
    }
    if (pathname === '/api/identity/fip1/status') return route.fulfill({ json: { signerReady: false, certificateValid: false, audienceReady: false } });
    return route.fulfill({ json: { success: true, sessions: [], flows: [], files: [], folders: [], models: [], passkeys: [], devices: [], announcements: [], data: [] } });
  });
  return {
    profiles,
    async switchTo(id) {
      account = id;
      await page.evaluate(({ accessToken, profile }) => enterAuthenticatedApp({ token: accessToken, user: profile }), { accessToken: token(id), profile: profiles[id] });
    },
    delayWrite(promise) { writeGate = promise; }
  };
}

async function browserChecks(browser, url, mobile) {
  const context = await browser.newContext({ viewport: mobile ? { width: 320, height: 650 } : { width: 1440, height: 920 },
    hasTouch: mobile, isMobile: mobile, locale: 'en', reducedMotion: 'reduce', serviceWorkers: 'block' });
  await context.addInitScript(accessToken => {
    if (!localStorage.getItem('rai_token')) localStorage.setItem('rai_token', accessToken);
  }, token(1));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const visible = selector => page.locator(selector).waitFor({ state: 'visible' });
  const activateSettings = section => page.evaluate(async section => { await openSettings(); switchSettingsSection(section); }, section);
  const requireAvatar = (selector, tone) => page.waitForFunction(({ selector, tone }) => {
    const element = document.querySelector(selector);
    return tone ? element?.dataset.avatarTone === tone && !element.querySelector('img') : element?.querySelector('img:not([hidden])')?.naturalWidth > 0;
  }, { selector, tone });
  try {
    const accounts = await mockAccounts(page);
    await page.goto(url + '/beta/');
    await page.waitForFunction(() => typeof appState !== 'undefined' && appState.authState === 'authenticated' && appState.user?.id === 1);
    await page.evaluate(() => setLanguage('en'));
    await page.locator('.session-title-wrap').first().waitFor({ state: 'attached' });
    assert.equal(await page.locator('#sessionsLoader').count(), 0, 'complete manifest has no pending page');
    const input = page.locator('#messageInput');
    await input.evaluate(element => { window.originalComposerInput = element; });
    assert.equal(await page.locator('#inputContainer #modelSelectCustom').count(), 1);
    assert.equal(await page.locator('#canvasToggleBtn').count(), 1);
    await page.locator('#moreBtn').press('Enter');
    await visible('#moreMenu #canvasToggleBtn');
    await page.locator('#canvasToggleBtn').press('Space');
    await visible('#chatFlowWorkspace');
    assert.equal(await page.locator('#moreBtn').getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('#canvasToggleBtn').getAttribute('aria-pressed'), 'true');
    await page.evaluate(() => toggleSessionCanvas(false));
    await page.evaluate(() => {
      appState.currentSession = { id: 'round62', title: 'Synthetic conversation' };
      appState.messages = [{ id: 1, role: 'user', content: 'Synthetic question' }, { id: 2, role: 'assistant', content: 'Synthetic answer.' }];
      renderMessages();
      appState.selectedModel = 'gpt-6.3-astra';
      updateSelectedModelText();
      setReasoningProfile('high');
    });
    await requireAvatar('.message.user .message-avatar');
    assert.match(await page.locator('#userAvatar img').getAttribute('src'), /^\/avatars\/old\.png$/);
    assert.equal(await input.evaluate(element => element === window.originalComposerInput), true);
    await visible('#composerFooter #modelSelectCustom');
    const trigger = page.locator('#modelSelectCustom');
    assert.equal(await page.locator('#selectedModelText').textContent(), 'GPT 6.3 Astra');
    assert.equal(await page.locator('#composerReasoningLabel').textContent(), 'High');
    if (!mobile) assert.equal(await page.locator('.message-details-hint').count(), 0);
    await trigger.press('Enter');
    const menu = page.locator('#modelDropdownMenu');
    await menu.waitFor({ state: 'visible' });
    if (!mobile) {
      const [box, anchor] = await Promise.all([menu.boundingBox(), trigger.boundingBox()]);
      assert.ok(Math.abs(box.x + box.width - anchor.x - anchor.width) <= 2 && box.y + box.height <= anchor.y, 'desktop menu opens above, aligned with its right-hand anchor');
    }
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement === document.getElementById('modelSelectCustom'));
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    const row = await page.evaluate(() => {
      const get = id => document.getElementById(id).getBoundingClientRect();
      const shell = get('inputContainer'), model = get('modelSelectCustom'), footer = get('composerFooter');
      const clearance = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--composer-height'));
      return { inside: model.right <= shell.right - 11 && model.bottom <= innerHeight, after: model.top >= shell.bottom,
        clearance: clearance >= shell.height + footer.height, layoutAnimation: document.getElementById('inputContainer').getAnimations().length };
    });
    assert.deepEqual(row, { inside: true, after: true, clearance: true, layoutAnimation: 0 });
    if (mobile) {
      const anchor = await trigger.boundingBox();
      for (const hand of ['left', 'right']) {
        await page.evaluate(hand => setHandedness(hand, { persist: false }), hand);
        assert.deepEqual(await trigger.boundingBox(), anchor);
      }
    }
    await activateSettings('memory');
    const memoryRow = page.locator('#settingsMemoryList .memory-item[data-memory-id="15"]');
    await memoryRow.scrollIntoViewIfNeeded();
    assert.match(await memoryRow.textContent(), /Account 1 synthetic memory/);
    await activateSettings('account');
    await requireAvatar('#settingsAvatarPreview');
    await requireAvatar('#settingsAvatarPhoto');
    const savedPhoto = await page.locator('#settingsAvatarPhoto img').elementHandle();
    const swatches = page.locator('[data-avatar-choice]');
    assert.equal(await swatches.count(), 7);
    const color = page.locator('[data-avatar-choice="teal"]');
    assert.equal(await color.getAttribute('aria-label'), 'Teal');
    await color.press('Enter');
    await requireAvatar('.message.user .message-avatar', 'teal');
    assert.equal(await color.getAttribute('aria-pressed'), 'true');
    assert.equal(await savedPhoto.evaluate(photo => photo === document.querySelector('#settingsAvatarPhoto img')), true, 'changing color keeps the loaded photo thumbnail');
    const paletteFits = await color.evaluate(button => {
      const group = button.parentElement;
      const last = group.lastElementChild.getBoundingClientRect();
      return last.right <= group.getBoundingClientRect().right && getComputedStyle(button).outlineStyle === 'solid';
    });
    assert.equal(paletteFits, true, 'the final swatch and selected ring fit while the original photo is retained');
    assert.equal(accounts.profiles[1].avatar_url, '/avatars/old.png', 'choosing color retains previous photo');
    assert.equal(await color.evaluate(element => element === document.activeElement), true);
    await page.reload();
    await requireAvatar('#userAvatar', 'teal');
    await activateSettings('account');
    await visible('#settingsAvatarPhoto');
    if (mobile) await page.locator('#settingsAvatarPhoto').tap();
    else await page.locator('#settingsAvatarPhoto').press('Enter');
    await requireAvatar('#userAvatar');
    assert.equal(accounts.profiles[1].avatar_color, null);

    let release;
    accounts.delayWrite(new Promise(resolve => { release = resolve; }));
    const writing = page.waitForRequest(request => request.method() === 'PATCH' && request.url().endsWith('/user/avatar'));
    await color.click();
    await writing;
    assert.equal(await page.locator('#settingsAvatarChoices').getAttribute('aria-busy'), 'true');
    await accounts.switchTo(2);
    assert.equal(await page.locator('#settingsAvatarChoices').getAttribute('aria-busy'), null, 'the pending save does not mark another account busy');
    const lateResponse = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith('/user/avatar'));
    release();
    await lateResponse;
    await requireAvatar('#userAvatar', 'olive');
    assert.equal(await page.locator('#userAvatar').textContent(), '👩🏽‍🚀');
    assert.equal(await page.locator('#settingsAvatarPhoto').isVisible(), false);
    await activateSettings('memory');
    await memoryRow.scrollIntoViewIfNeeded();
    assert.match(await memoryRow.textContent(), /Account 2 synthetic memory/);
    assert.equal(await page.getByText('Account 1 synthetic memory').count(), 0);
    await activateSettings('account');
    const clay = page.locator('[data-avatar-choice="clay"]');
    await clay.press('Enter');
    await requireAvatar('#userAvatar', 'clay');
    await page.locator('#avatarInput').setInputFiles({ name: 'fixture.png', mimeType: 'image/png', buffer: pixel });
    await requireAvatar('#userAvatar');
    assert.equal(await page.locator('#userAvatar img').getAttribute('src'), '/beta/avatars/new.png');
    assert.equal(accounts.profiles[2].avatar_color, null, 'upload switches to the new photo');
    accounts.profiles[2].avatar_url = '/avatars/missing.png';
    await page.reload();
    await requireAvatar('#userAvatar', 'olive');
    assert.equal(await page.locator('#userAvatar').textContent(), '👩🏽‍🚀', 'a missing image falls back to a complete grapheme');
    await accounts.switchTo(1);
    await requireAvatar('#userAvatar', 'teal');

    await activateSettings('general');
    for (const section of ['account', 'security', 'notifications', 'personalization']) {
      await page.evaluate(section => switchSettingsSection(section), section);
    }
    assert.equal(await page.locator('.settings-panel.active').count(), 1);
    assert.equal(await page.locator('.settings-panel.leaving').count(), 0);
    assert.equal(await page.locator('[data-settings-section="personalization"]').getAttribute('aria-current'), 'true');
    if (mobile) {
      await page.locator('.settings-back-btn').press('Enter');
      await visible('.settings-content.mobile-home .settings-nav');
      assert.equal(await page.locator('.settings-main').evaluate(element => element.inert), true);
    } else {
      const nav = page.locator('[data-settings-section="general"]');
      await nav.focus();
      await nav.press('Enter');
      assert.equal(await nav.evaluate(element => element === document.activeElement), true);
    }
    await page.evaluate(() => { closeSettings(); showWelcome(); });
    await visible('#inputContainer #modelSelectCustom');
    assert.deepEqual(errors, [], 'no uncaught browser exceptions');
  } finally { await context.close(); }
}

async function databaseChecks() {
  const source = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const start = source.indexOf('const USER_AVATAR_COLORS =');
  const end = source.indexOf("app.post('/api/user/avatar'", start);
  assert.ok(start >= 0 && end > start);
  const migration = source.match(/db.run\('(ALTER TABLE users ADD COLUMN avatar_color TEXT)'/)[1];
  const db = new sqlite.Database(':memory:');
  const run = (sql, args = []) => new Promise((resolve, reject) => db.run(sql, args, function (err) { if (err) reject(err); else resolve(this); }));
  const get = (sql, args = []) => new Promise((resolve, reject) => db.get(sql, args, (err, row) => { if (err) reject(err); else resolve(row); }));
  let handler;
  try {
    await run('CREATE TABLE users (id INTEGER PRIMARY KEY, avatar_url TEXT, username TEXT)');
    await run("INSERT INTO users VALUES (1, '/avatars/old.png', 'first'), (2, NULL, 'second')");
    await run(migration);
    const pass = () => {};
    vm.runInNewContext(source.slice(start, end), { app: { patch(_route, _limiter, _auth, action) { handler = action; } }, apiLimiter: pass, authenticateToken: pass, dbRunAsync: run, console });
    const patch = async (color, userId) => {
      const result = { code: 200 };
      await handler({ body: { color, userId: 1 }, user: { userId } }, { status(code) { result.code = code; return this; }, json(data) { Object.assign(result, data); } });
      return { ...result };
    };
    assert.equal((await patch('slate', 2)).code, 200);
    assert.deepEqual(await get('SELECT * FROM users WHERE id = 1'), { id: 1, avatar_url: '/avatars/old.png', username: 'first', avatar_color: null });
    assert.equal((await patch(null, 2)).code, 409);
    assert.equal((await patch('red', 2)).code, 400);
    assert.equal((await patch(undefined, 2)).code, 400);
    assert.equal((await patch('rose', 1)).code, 200);
    assert.equal((await patch(null, 1)).code, 200);
    assert.equal((await get('SELECT avatar_color FROM users WHERE id = 2')).avatar_color, 'slate');
    console.log('PASS avatar migration, valid choices and account-bound SQLite update');
  } finally { await new Promise(resolve => db.close(resolve)); }
}

async function main() {
  await databaseChecks();
  const server = await fixtureServer();
  const engine = process.env.RAI_BROWSER_ENGINE || 'webkit';
  const browser = await playwright[engine].launch();
  try {
    for (const mobile of [false, true]) {
      await browserChecks(browser, server.url, mobile);
      console.log('PASS ' + engine + ' ' + (mobile ? '320px touch' : 'desktop') + ' composer, canvas, avatar restore and settings');
    }
  } finally { await browser.close(); await server.close(); }
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { fixtureServer, mockAccounts, pixel };
