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
const historyPhoto = index => '/avatars/' + String(1766100000000 + index) + '-012345abcdef.png';

async function fixtureServer({ avatarImage = pixel } = {}) {
  const app = express();
  app.get(['/runtime-config.js', '/beta/runtime-config.js'], (_req, res) => res.type('js').send(''));
  app.get(['/avatars/old.png', ...[1, 2, 3, 4].map(index => '/beta' + historyPhoto(index))], (_req, res) => res.type('png').send(avatarImage));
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
  let uploadCount = 0;
  const histories = { 1: [], 2: [] };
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
    if (pathname === '/api/user/avatar/history') return route.fulfill({ json: { success: true, photos: histories[id] } });
    if (pathname === '/api/sessions/manifest') return route.fulfill({ json: { sessions: [
      { id: 'round62', title: 'Synthetic conversation', messages_revision: 1, session_kind: 'chat', updated_at: '2026-12-16T00:00:00Z' }
    ] } });
    if (pathname === '/api/user/memories') return route.fulfill({ json: { success: true, enabled: true, memories: [{ id: 15, content: 'Account ' + id + ' synthetic memory' }] } });
    if (pathname === '/api/user/avatar') {
      if (request.method() === 'PATCH') {
        const { color, photo } = request.postDataJSON();
        if (writeGate) await writeGate;
        if (photo) {
          if (!histories[id].includes(photo)) return route.fulfill({ status: 404, json: { success: false, error: 'avatar_photo_unavailable' } });
          profile.avatar_url = photo;
          profile.avatar_color = null;
          return route.fulfill({ json: { success: true, avatar_url: photo, avatar_color: null } });
        }
        profile.avatar_color = color;
        return route.fulfill({ json: { success: true, avatar_color: color } });
      }
      profile.avatar_url = historyPhoto(++uploadCount);
      profile.avatar_color = null;
      histories[id] = [profile.avatar_url, ...histories[id]].slice(0, 3);
      return route.fulfill({ json: { success: true, avatar_url: profile.avatar_url, avatar_color: null, avatar_history: histories[id] } });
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
  const openAvatarDetails = async () => {
    await activateSettings('account');
    if (!mobile) await page.locator('[data-account-page="avatar"]').click();
  };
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
    const heading = page.locator('.conversation-heading:visible');
    assert.equal(await heading.count(), 0, 'home has no placeholder conversation title');
    await input.evaluate(element => { window.originalComposerInput = element; });
    assert.equal(await page.locator('#inputContainer #modelSelectCustom').count(), 1);
    assert.equal(await page.locator('#canvasToggleBtn').count(), 1);
    await page.locator('#moreBtn').click();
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
    assert.equal(await heading.textContent(), 'Synthetic conversation');
    const longTitle = 'Browser regression title '.repeat(12).trim();
    await page.evaluate(title => updateSessionInList('round62', { title }), longTitle);
    assert.equal(await heading.textContent(), longTitle);
    assert.equal(await heading.evaluate(node => {
      const rect = node.getBoundingClientRect();
      const buttons = node.closest('#mobileHeader')
        ? document.querySelectorAll('#mobileHeader button') : document.querySelectorAll('.decision-sidebar-toggle');
      return node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === 'ellipsis' &&
        Array.from(buttons).every(button => {
          const box = button.getBoundingClientRect();
          return box.right < rect.left || box.left > rect.right;
        });
    }), true, 'long conversation titles fit between the floating controls');
    if (!mobile) await page.locator('#decisionSidebarToggle').click();
    const [titleBox, firstRow] = await Promise.all([heading.boundingBox(), page.locator('#messagesList .message').first().boundingBox()]);
    assert.ok(firstRow.y >= titleBox.y + titleBox.height + 12, 'the first message clears the title with the sidebar collapsed');
    if (!mobile) await page.locator('#decisionSidebarToggle').click();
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
    if (!mobile) {
      const nav = page.locator('.settings-nav');
      await page.setViewportSize({ width: 1440, height: 695 });
      const before = await page.locator('.settings-sidebar-brand').boundingBox();
      const atEnd = await nav.evaluate(element => {
        element.scrollTop = 0;
        const box = element.getBoundingClientRect();
        const first = element.querySelector('.settings-nav-item').getBoundingClientRect();
        element.scrollTop = element.scrollHeight;
        const logout = element.querySelector('.settings-desktop-logout-link').getBoundingClientRect();
        return first.top >= box.top && first.bottom <= box.bottom && element.scrollTop > 0 &&
          logout.top >= box.top && logout.bottom <= box.bottom + 1;
      });
      assert.equal(atEnd, true, 'the last row scrolls fully into the same desktop navigation pane');
      assert.deepEqual(await page.locator('.settings-sidebar-brand').boundingBox(), before);
      await nav.evaluate(element => { element.scrollTop = 0; });
      await page.setViewportSize({ width: 1440, height: 920 });
      assert.equal(await page.locator('#settingsAvatarPreview').isVisible(), false);
      assert.equal(await page.locator('#settingsUsernameInput').isVisible(), false);
      assert.equal(await page.locator('#settingsAccountDeleteBtn').isVisible(), false);
      const nameEntry = page.locator('[data-account-page="username"]');
      await nameEntry.click();
      await visible('#settingsUsernameInput');
      assert.equal(await page.locator('#settingsEmailInput').isVisible(), false);
      await page.locator('[data-account-back]').press('Escape');
      assert.equal(await nameEntry.evaluate(button => button === document.activeElement), true);
      await page.locator('[data-account-page="avatar"]').click();
    }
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
    await openAvatarDetails();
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
    await openAvatarDetails();
    const clay = page.locator('[data-avatar-choice="clay"]');
    await clay.press('Enter');
    await requireAvatar('#userAvatar', 'clay');
    const thumbnails = page.locator('#settingsAvatarHistoryList button');
    for (let index = 1; index <= 4; index++) {
      await page.locator('#avatarInput').setInputFiles({ name: 'fixture.png', mimeType: 'image/png', buffer: pixel });
      await page.waitForFunction(url => document.querySelector('#userAvatar img')?.getAttribute('src') === url
        && !document.querySelector('#settingsAvatarChoices').hasAttribute('aria-busy'), '/beta' + historyPhoto(index));
    }
    assert.deepEqual(await thumbnails.evaluateAll(buttons => buttons.map(button => button.dataset.avatarPhoto)), [4, 3, 2].map(historyPhoto));
    assert.equal(accounts.profiles[2].avatar_color, null, 'upload switches to the new photo');
    await page.reload();
    await requireAvatar('#userAvatar');
    await openAvatarDetails();
    await page.waitForFunction(() => document.querySelectorAll('#settingsAvatarHistoryList button').length === 3);
    await thumbnails.last().click();
    await page.waitForFunction(url => document.querySelector('#userAvatar img')?.getAttribute('src') === url, '/beta' + historyPhoto(2));
    assert.equal(await thumbnails.last().getAttribute('aria-pressed'), 'true');
    // Finish the restored account's parallel API reads before immediately reloading
    // again with a missing photo. WebKit reports cancelled mock requests as errors.
    await page.reload({ waitUntil: 'networkidle' });
    await requireAvatar('#userAvatar');
    assert.equal(await page.locator('#userAvatar img').getAttribute('src'), '/beta' + historyPhoto(2));
    accounts.profiles[2].avatar_url = '/avatars/missing.png';
    await page.reload();
    await requireAvatar('#userAvatar', 'olive');
    assert.equal(await page.locator('#userAvatar').textContent(), '👩🏽‍🚀', 'a missing image falls back to a complete grapheme');
    await accounts.switchTo(1);
    await openAvatarDetails();
    assert.equal(await thumbnails.count(), 0, 'switching accounts clears the previous account photo history');
    await requireAvatar('#userAvatar', 'teal');

    await activateSettings('general');
    for (const section of ['account', 'security', 'notifications', 'personalization']) {
      await page.evaluate(section => switchSettingsSection(section), section);
    }
    assert.equal(await page.locator('.settings-panel.active').count(), 1);
    assert.equal(await page.locator('.settings-panel.leaving').count(), 0);
    assert.equal(await page.locator('[data-settings-section="personalization"]').getAttribute('aria-current'), 'true');
    if (mobile) {
      const verifyHeader = async selector => {
        const transparent = await page.locator(selector).evaluate(header => {
          const pane = header.parentElement;
          pane.scrollTop = 160;
          const style = getComputedStyle(header);
          const fade = getComputedStyle(header, '::before');
          return pane.scrollTop > 0 && Math.abs(header.getBoundingClientRect().top) < 1 &&
            style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.borderBottomWidth === '0px' &&
            fade.maskImage.includes('linear-gradient') && fade.backdropFilter.includes('blur');
        });
        assert.ok(transparent, selector + ' keeps the gradient visible when scrolled');
      };
      await page.evaluate(() => switchSettingsSection('general'));
      await verifyHeader('.settings-main-header');
      await page.locator('.settings-back-btn').press('Enter');
      await visible('.settings-content.mobile-home .settings-nav');
      await verifyHeader('.settings-mobile-chrome');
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
  const cascadeStart = source.indexOf('async function deleteUserDataCascade(');
  const cascadeEnd = source.indexOf('const avatarUpload = multer(', cascadeStart);
  const cascade = source.slice(cascadeStart, cascadeEnd);
  assert.match(cascade, /withMainDbTransaction/);
  assert.ok(cascade.indexOf('SELECT id, email, avatar_url, avatar_history') < cascade.indexOf('SELECT filename, upload_kind FROM file_uploads'));
  assert.match(cascade, /target\.rootDir === 'avatars'[\s\S]*?enqueueAvatarDeletion/);
  assert.doesNotMatch(cascade, /withSelectionExplanationTransaction/);
  const start = source.indexOf('const USER_AVATAR_COLORS =');
  const end = source.indexOf("app.get('/api/conversation-folders'", start);
  assert.ok(start >= 0 && end > start);
  const migration = source.split('\n').find(line => line.includes('db.run(') && line.includes('ALTER TABLE users ADD COLUMN avatar_color')).split("'")[1];
  const historyMigration = source.split('\n').find(line => line.includes('db.run(') && line.includes('ALTER TABLE users ADD COLUMN avatar_history')).split('"')[1];
  const db = new sqlite.Database(':memory:');
  const run = (sql, args = []) => new Promise((resolve, reject) => db.run(sql, args, function (err) { if (err) reject(err); else resolve(this); }));
  const get = (sql, args = []) => new Promise((resolve, reject) => db.get(sql, args, (err, row) => { if (err) reject(err); else resolve(row); }));
  const all = (sql, args = []) => new Promise((resolve, reject) => db.all(sql, args, (err, rows) => { if (err) reject(err); else resolve(rows); }));
  try {
    await run('CREATE TABLE users (id INTEGER PRIMARY KEY, avatar_url TEXT, username TEXT)');
    await run("INSERT INTO users VALUES (1, '/avatars/old.png', 'first'), (2, NULL, 'second')");
    await run(migration);
    await run(historyMigration);
    await run('CREATE TABLE avatar_deletions (filename TEXT PRIMARY KEY, queued_at INTEGER NOT NULL)');
    const existing = new Set();
    let failNextAvatarUpdate = false;
    let failStatFor = null;
    let failUnlink = false;
    let failQueueRead = false;
    const fixtureFs = {
      promises: {
        async stat(file) { if (failStatFor === path.basename(file)) { const error = new Error('temporary stat failure'); error.code = 'EACCES'; throw error; } if (!existing.has(path.basename(file))) { const error = new Error('Missing file'); error.code = 'ENOENT'; throw error; } return { isFile: () => true }; },
        async unlink(file) { if (failUnlink) { const error = new Error('temporary unlink failure'); error.code = 'EBUSY'; throw error; } existing.delete(path.basename(file)); }
      },
      unlink(file, done) { existing.delete(path.basename(file)); done(); }
    };
    const transaction = async operation => {
      await run('BEGIN IMMEDIATE');
      const txRun = (sql, args) => {
        if (failNextAvatarUpdate && sql.startsWith('UPDATE users SET avatar_url = ?, avatar_color = NULL, avatar_history = ?')) {
          failNextAvatarUpdate = false;
          return Promise.reject(new Error('fixture_avatar_transaction_failure'));
        }
        return run(sql, args);
      };
      try { const result = await operation({ get, all, run: txRun }); await run('COMMIT'); return result; }
      catch (error) { await run('ROLLBACK'); throw error; }
    };
    const pass = () => {};
    const handlers = {};
    const queueStart = source.indexOf('async function enqueueAvatarDeletion(');
    const queueEnd = source.indexOf('let generatedImageDeletionDrainTail', queueStart);
    const context = {
      app: Object.fromEntries(['patch', 'post', 'get'].map(method => [method, (...args) => { handlers[method] = args.at(-1); }])),
      apiLimiter: pass, authenticateToken: pass, dbRunAsync: run, dbGetAsync: get,
      dbAllAsync(sql, args) {
        if (failQueueRead) throw new Error('fixture_avatar_queue_read_failure');
        return all(sql, args);
      },
      withMainDbTransaction: transaction, avatarUpload: { single: pass },
      UPLOAD_STORAGE_ROOTS: [null, 'fixture-avatars'], path, fs: fixtureFs,
      resolveValidatedUploadedFilePath: file => path.join('fixture-avatars', file.filename), validateUploadedFileContent: pass,
      sanitizeReportContext: error => String(error), console
    };
    vm.runInNewContext(source.slice(queueStart, queueEnd) + '\n' + source.slice(start, end), context);
    const request = async (method, userId, body = {}, file) => {
      const result = { code: 200 };
      await handlers[method]({ body, user: { userId }, file }, {
        status(code) { result.code = code; return this; }, setHeader() {}, json(data) { Object.assign(result, data); }
      });
      return JSON.parse(JSON.stringify(result));
    };
    const patch = (color, userId) => request('patch', userId, { color, userId: 1 });
    assert.equal((await patch('slate', 2)).code, 200);
    assert.deepEqual(await get('SELECT * FROM users WHERE id = 1'), { id: 1, avatar_url: '/avatars/old.png', username: 'first', avatar_color: null, avatar_history: '[]' });
    assert.equal((await patch(null, 2)).code, 409);
    assert.equal((await patch('red', 2)).code, 400);
    assert.equal((await patch(undefined, 2)).code, 400);
    assert.equal((await patch('rose', 1)).code, 200);
    assert.equal((await patch(null, 1)).code, 200);
    for (let index = 1; index <= 4; index++) {
      if (index === 4) failUnlink = true;
      const filename = path.basename(historyPhoto(index));
      existing.add(filename);
      assert.equal((await request('post', 2, {}, { filename })).code, 200);
    }
    assert.equal(existing.has(path.basename(historyPhoto(1))), true, 'a failed unlink preserves the queued file for retry');
    assert.ok(await get('SELECT filename FROM avatar_deletions WHERE filename = ?', [path.basename(historyPhoto(1))]), 'failed unlink remains durably queued');
    failUnlink = false;
    await context.drainAvatarDeletionQueue();
    assert.equal(existing.has(path.basename(historyPhoto(1))), false, 'a successful retry removes the oldest retained file');
    assert.equal(await get('SELECT filename FROM avatar_deletions WHERE filename = ?', [path.basename(historyPhoto(1))]), undefined, 'successful retry removes durable queue row');
    assert.deepEqual((await request('get', 2)).photos, [4, 3, 2].map(historyPhoto));
    failStatFor = path.basename(historyPhoto(4));
    assert.equal((await request('get', 2)).code, 500, 'transient stat errors fail history reads');
    assert.equal((await get('SELECT avatar_history FROM users WHERE id = 2')).avatar_history, JSON.stringify([4, 3, 2].map(historyPhoto)), 'transient stat errors preserve history');
    failStatFor = null;
    existing.delete(path.basename(historyPhoto(3)));
    existing.add(path.basename(historyPhoto(5)));
    failQueueRead = true;
    assert.equal((await request('post', 2, {}, { filename: path.basename(historyPhoto(5)) })).code, 200);
    failQueueRead = false;
    assert.ok(existing.has(path.basename(historyPhoto(5))), 'a queue read failure preserves the committed upload');
    assert.deepEqual((await get('SELECT avatar_history FROM users WHERE id = 2')).avatar_history,
      JSON.stringify([historyPhoto(5), historyPhoto(4), historyPhoto(2)]), 'missing history entries do not consume a retention slot');
    const historyBeforeFailedUpload = await get('SELECT avatar_url, avatar_history FROM users WHERE id = 2');
    existing.add(path.basename(historyPhoto(6)));
    failNextAvatarUpdate = true;
    assert.equal((await request('post', 2, {}, { filename: path.basename(historyPhoto(6)) })).code, 500);
    assert.equal(existing.has(path.basename(historyPhoto(6))), false, 'a rolled-back upload removes its newly written file');
    assert.deepEqual(await get('SELECT avatar_url, avatar_history FROM users WHERE id = 2'), historyBeforeFailedUpload,
      'a failed avatar update preserves the existing current photo and history');
    assert.deepEqual((await request('get', 1)).photos, [], 'account histories are isolated');
    assert.equal((await request('patch', 1, { photo: historyPhoto(2) })).code, 404);
    assert.equal((await request('patch', 2, { photo: historyPhoto(1) })).code, 404);
    assert.equal((await request('patch', 2, { photo: historyPhoto(2) })).code, 200);
    assert.equal((await get('SELECT avatar_url FROM users WHERE id = 2')).avatar_url, historyPhoto(2));
    existing.delete(path.basename(historyPhoto(5)));
    existing.delete(path.basename(historyPhoto(3)));
    assert.equal((await request('patch', 2, { photo: historyPhoto(3) })).code, 404);
    assert.deepEqual((await request('get', 2)).photos, [4, 2].map(historyPhoto));
    assert.equal((await get('SELECT avatar_history FROM users WHERE id = 2')).avatar_history,
      JSON.stringify([4, 2].map(historyPhoto)), 'history reads remove missing files from persistent storage');
    existing.delete(path.basename(historyPhoto(2)));
    assert.deepEqual((await request('get', 2)).photos, [historyPhoto(4)]);
    assert.deepEqual(await get('SELECT avatar_url, avatar_history FROM users WHERE id = 2'),
      { avatar_url: null, avatar_history: JSON.stringify([historyPhoto(4)]) },
      'a missing current photo is cleared together with its expired history entry');
    console.log('PASS avatar migrations, latest three photos, upload rollback, missing-file cleanup and account-bound selection');
  } finally { await new Promise(resolve => db.close(resolve)); }
}

async function uploadThenDeleteRaceCheck() {
  const source = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const db = new sqlite.Database(':memory:');
  const run = (sql, args = []) => new Promise((resolve, reject) => db.run(sql, args, function (error) { error ? reject(error) : resolve(this); }));
  const get = (sql, args = []) => new Promise((resolve, reject) => db.get(sql, args, (error, row) => error ? reject(error) : resolve(row)));
  const all = (sql, args = []) => new Promise((resolve, reject) => db.all(sql, args, (error, rows) => error ? reject(error) : resolve(rows)));
  const filename = path.basename(historyPhoto(9));
  const files = new Set([filename]);
  let releaseDelete;
  let signalDelete;
  const deleteGate = new Promise(resolve => { releaseDelete = resolve; });
  const deleteEntered = new Promise(resolve => { signalDelete = resolve; });
  let gateNextTransaction = false;
  const transaction = async operation => {
    if (gateNextTransaction) { gateNextTransaction = false; signalDelete(); await deleteGate; }
    await run('BEGIN IMMEDIATE');
    const tx = {
      get, all,
      run: async (sql, args = []) => {
        if (/^DELETE FROM (message_feedback|stream_drafts|active_requests|selection_explanation_requests|selection_explanation_cards|selection_explanation_threads|user_selection_explanation_usage|messages|flows|sessions|user_memories|user_configs|device_fingerprints|user_task_rewards|user_chat_usage|generated_images|auth_ztx6d_codes|auth_ztx6d_rt|auth_email_codes|user_two_factor_setup_challenges|user_reauth_grants|webauthn_challenges|webauthn_credentials|webauthn_user_handles)/.test(sql)) return { changes: 0 };
        return run(sql, args);
      }
    };
    try { const result = await operation(tx); await run('COMMIT'); return result; }
    catch (error) { await run('ROLLBACK'); throw error; }
  };
  const handlers = {};
  const context = {
    path, fs: { promises: { unlink: async file => { files.delete(path.basename(file)); } } },
    UPLOAD_STORAGE_ROOTS: ['fixture-uploads', 'fixture-avatars'], dbGetAsync: get, dbAllAsync: all, dbRunAsync: run,
    withMainDbTransaction: transaction, withSelectionExplanationTransaction: transaction, selectionExplanationControllers: new Map(),
    addOwnedFileDeleteTarget(targets, rootDir, name) { targets.set(rootDir + ':' + name, { rootDir, filename: name }); },
    addAvatarDeleteTargetFromUrl(targets, url) { const match = String(url || '').match(/\/avatars\/([^/?#]+)/i); if (match) targets.set('avatars:' + match[1], { rootDir: 'avatars', filename: match[1] }); },
    enqueueGeneratedImageDeletion: async () => {}, drainQueuedGeneratedImageDeletions: async () => {},
    unlinkOwnedUserFiles: async targets => { for (const target of targets) files.delete(target.filename); return 1; },
    resolveValidatedUploadedFilePath: file => path.join('fixture-avatars', file.filename), validateUploadedFileContent: async () => {},
    sanitizeReportContext: String, console, app: Object.fromEntries(['patch', 'post', 'get'].map(method => [method, (...args) => { handlers[method] = args.at(-1); }])),
    apiLimiter() {}, authenticateToken() {}, avatarUpload: { single() {} }
  };
  try {
    await run('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, avatar_url TEXT, avatar_history TEXT, pending_referrer_id INTEGER, avatar_color TEXT)');
    await run('CREATE TABLE file_uploads (filename TEXT PRIMARY KEY, user_id INTEGER, upload_kind TEXT)');
    await run('CREATE TABLE generated_images (filename TEXT, user_id INTEGER)');
    await run('CREATE TABLE avatar_deletions (filename TEXT PRIMARY KEY, queued_at INTEGER NOT NULL)');
    await run("INSERT INTO users (id, email, avatar_url, avatar_history) VALUES (22, 'race@example.invalid', NULL, '[]')");
    const queueStart = source.indexOf('async function enqueueAvatarDeletion(');
    const queueEnd = source.indexOf('let generatedImageDeletionDrainTail', queueStart);
    const avatarStart = source.indexOf('const USER_AVATAR_COLORS =');
    const avatarEnd = source.indexOf("app.get('/api/conversation-folders'", avatarStart);
    const cascadeStart = source.indexOf('async function deleteUserDataCascade(');
    const cascadeEnd = source.indexOf('const avatarUpload = multer(', cascadeStart);
    vm.runInNewContext(source.slice(queueStart, queueEnd) + '\n' + source.slice(avatarStart, avatarEnd), context);
    vm.runInNewContext(source.slice(cascadeStart, cascadeEnd) + '\nthis.deleteUserDataCascade = deleteUserDataCascade;', context);
    gateNextTransaction = true;
    const deletion = context.deleteUserDataCascade(22, { actor: 'test' });
    await deleteEntered;
    assert.equal((await get('SELECT avatar_url FROM users WHERE id = 22')).avatar_url, null, 'cascade is paused before beginning its transaction');
    await handlers.post({ file: { filename }, user: { userId: 22 }, body: {} }, { json() {} }, () => {});
    assert.equal((await get('SELECT avatar_url FROM users WHERE id = 22')).avatar_url, '/avatars/' + filename, 'upload commits while cascade waits at the pre-BEGIN barrier');
    releaseDelete();
    assert.equal((await deletion).success, true);
    assert.equal(files.has(filename), false, 'cascade removes the avatar committed before its transaction began');
    assert.equal(await get('SELECT filename FROM avatar_deletions WHERE filename = ?', [filename]), undefined, 'successful cascade leaves no avatar deletion row');
    assert.equal(await get('SELECT id FROM users WHERE id = 22'), undefined);
    console.log('PASS deterministic avatar upload-before-account-delete race');
  } finally { await new Promise(resolve => db.close(resolve)); }
}

async function main() {
  await databaseChecks();
  await uploadThenDeleteRaceCheck();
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
