'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { chromium, webkit } = require('playwright');

const publicRoot = path.resolve(__dirname, '../public');
const engine = process.env.RAI_BROWSER_ENGINE === 'webkit' ? webkit : chromium;
function loadPublicAssets(directory = publicRoot, prefix = '') {
  const files = new Map();
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      for (const [name, contents] of loadPublicAssets(file, relative)) files.set(name, contents);
    } else if (entry.isFile()) {
      files.set(relative, fs.readFileSync(file));
    }
  }
  return files;
}
const publicAssets = loadPublicAssets();
const workerSource = fs.readFileSync(path.join(publicRoot, 'sw.js'), 'utf8');
const [, version, build] = workerSource.match(/const RAI_SW_VERSION = '([\d.]+)-([^']+)'/);
let browser, server, origin, homeUnavailable = false, missingAsset = false;
let serverBuild = build, mismatchedAsset = '', stallVersion = false, stallUpgrade = null;
const homeRequests = new Set();

const fixtureToken = 'fixture.' + Buffer.from(JSON.stringify({ sub: '17', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url') + '.signature';
const fixtureProfile = {
  id: 17, username: 'Fixture', email: 'fixture@example.invalid',
  onboardingCompletedVersion: 99, guideMascotEnabled: false, guideTapTargetEnabled: false
};
const timeline = JSON.parse(fs.readFileSync(path.join(publicRoot, 'update-timeline.json')));
const licenses = JSON.parse(fs.readFileSync(path.join(publicRoot, 'licenses/manifest.json')));
const vendor = JSON.parse(fs.readFileSync(path.join(publicRoot, 'lib/vendor-manifest.json')));
const dompurifyVersion = vendor.components.find(component => component.name === 'dompurify').version;

function serveAssetFixture(assetFixture, request, response, relative) {
  if (assetFixture.offline) return response.destroy();
  assetFixture.requests.push(request.url);
  if (relative === '/update-timeline.json' && assetFixture.failTimeline) {
    const failure = assetFixture.failTimeline;
    assetFixture.failTimeline = null;
    return failure.then(() => response.writeHead(503, { 'Cache-Control': 'no-store' }).end());
  }
  if (relative === '/runtime-config.js') {
    return response.writeHead(200, { 'Content-Type': 'text/javascript' })
      .end(`window.__RAI_RUNTIME_CONFIG = { publicBaseUrl: ${JSON.stringify(request.url.startsWith('/beta/') ? '/beta/' : '/')} };`);
  }
  if (relative.startsWith('/api/')) {
    const body = relative === '/api/version' ? { version, build: assetFixture.build || build }
      : relative === '/api/user/profile' ? { ...fixtureProfile, onboardingCompletedVersion: assetFixture.newUser ? 0 : 99 }
      : { success: true, token: fixtureToken, sessions: [], files: [], models: [], announcements: [], folders: [], data: [] };
    return response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
  }
  const assetPath = relative === '/' ? 'index.html' : relative.slice(1);
  const contents = publicAssets.get(assetPath);
  if (!contents) {
    return response.writeHead(404).end();
  }
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
    '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png' };
  response.setHeader('Content-Type', mime[path.extname(assetPath)] || 'application/octet-stream');
  response.setHeader('Cache-Control', assetPath === 'index.html' || relative === '/sw.js' ? 'no-store' : 'public, max-age=0');
  response.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:");
  if (assetFixture.build && /\.(?:js|css|html|webmanifest)$/.test(assetPath)) {
    response.setHeader('X-RAI-Build', assetFixture.build);
    return response.end(contents.toString('utf8').replaceAll(build, assetFixture.build));
  }
  if (assetFixture.staleNotice && relative === '/third-party-notices.html' && request.url.endsWith('?direct=1')) {
    response.setHeader('Cache-Control', 'public, max-age=86400');
    return response.end(contents.toString('utf8').replace(`third-party-notices.js?v=${build}`, 'third-party-notices.js'));
  }
  if (relative === '/onboarding-image.js' && assetFixture.forcePng) {
    return response.end('globalThis.createImageBitmap = undefined;\n' + contents.toString('utf8'));
  }
  if (relative.startsWith('/images/onboarding-saturn.') && assetFixture.imageGate) {
    return assetFixture.imageGate.then(() => response.end(contents));
  }
  response.end(contents);
}

async function withAssetFixture(options, run) {
  const fixture = { requests: [], ...options };
  const server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://localhost');
    serveAssetFixture(fixture, request, response, pathname.replace(/^\/beta\//, '/'));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`, fixture); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

before(async () => {
  server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://localhost');
    const relative = pathname.replace(/^\/beta\//, '/');
    response.setHeader('Cache-Control', 'no-store');
    if (relative === '/' || relative === '/index.html' || relative === '/verify') {
      if (homeUnavailable && relative !== '/verify') return response.destroy();
      if (relative !== '/verify') homeRequests.add(request.url);
      response.setHeader('Content-Type', 'text/html');
      const title = serverBuild === build ? 'RAI home' : 'RAI home updated';
      // Use the actual dependency graph, keeping scripts inert in the worker lifecycle fixture.
      const tags = publicAssets.get('index.html').toString().match(/(?:src|href)="[^"?]+\.(?:js|css|webmanifest)\?v=[^"]+"/g);
      return response.end('<title>' + (relative === '/verify' ? 'Verification' : title) + '</title><!-- ' + tags.join(' ').replaceAll(build, serverBuild) + ' -->');
    }
    if (relative === '/api/health') return response.end('online');
    if (relative === '/api/version') {
      if (stallVersion) return;
      response.setHeader('Content-Type', 'application/json');
      return response.end(JSON.stringify({ version, build: serverBuild }));
    }
    const file = path.resolve(publicRoot, '.' + relative);
    if (!file.startsWith(publicRoot + path.sep) || !fs.existsSync(file) || (missingAsset && relative === '/styles.css')) {
      response.writeHead(404); return response.end();
    }
    if (relative.endsWith('.js')) response.setHeader('Content-Type', 'text/javascript');
    if (relative.endsWith('.css')) response.setHeader('Content-Type', 'text/css');
    response.setHeader('X-RAI-Build', relative === mismatchedAsset ? 'stale' : serverBuild);
    if (relative === '/sw.js') return response.end(workerSource.replaceAll(build, serverBuild));
    if (relative === '/app.js') return response.end(publicAssets.get('app.js').toString().replaceAll(build, serverBuild));
    if (relative === '/styles.css' && stallUpgrade) return stallUpgrade.then(() => response.end(publicAssets.get('styles.css')));
    fs.createReadStream(file).pipe(response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await engine.launch();
});

test('upgrade removes only the signed-in user’s ambiguous old cache', async () => {
  const context = await browser.newContext();
  try {
    const page = await openCache(context, '/beta/');
    const remaining = await page.evaluate(async () => {
      const database = await new Promise(resolve => {
        const request = indexedDB.open('rai-conversation-cache-v1');
        request.onsuccess = () => resolve(request.result);
      });
      const keys = [17, 117].map(id => `manifest:${location.origin}|${id}`);
      await new Promise((resolve, reject) => {
        const tx = database.transaction('meta', 'readwrite');
        for (const key of keys) tx.objectStore('meta').put({ key });
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      await RAIConversationCache.openForUser(17);
      return new Promise(resolve => {
        const request = database.transaction('meta').objectStore('meta').getAllKeys();
        request.onsuccess = () => { database.close(); resolve(keys.map(key => request.result.includes(key))); };
      });
    });
    assert.deepEqual(remaining, [false, true]);
  } finally { await context.close(); }
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
});

async function openCache(context, scope) {
  const page = await context.newPage();
  await page.goto(origin + scope);
  await page.addScriptTag({ url: 'conversation-cache.js' });
  await page.evaluate(async base => {
    window.RAI_API_BASE = base + 'api';
    await RAIConversationCache.openForUser(17);
  }, scope);
  return page;
}

test('formal and beta keep separate snapshots, manifests and assets', async () => {
  const context = await engine.launchPersistentContext('');
  try {
    const formal = await openCache(context, '/');
    await formal.evaluate(async () => {
      await RAIConversationCache.putManifest({ sessions: ['regular'] }, 'formal');
      await RAIConversationCache.putConversation('same-id', ['formal'], 1, 'formal');
      await RAIConversationCache.putAsset('picture', new Blob(['formal']));
    });
    const beta = await openCache(context, '/beta/');
    const empty = await beta.evaluate(async () => [await RAIConversationCache.getManifest(),
      await RAIConversationCache.cachedConversationIds(), await RAIConversationCache.getAsset('picture')]);
    assert.deepEqual(empty, [undefined, [], null]);
    await beta.evaluate(async () => {
      await RAIConversationCache.putConversation('same-id', ['beta'], 2, 'beta');
      await RAIConversationCache.clearCurrentAccount();
    });
    assert.deepEqual(await formal.evaluate(async () => (await RAIConversationCache.getConversation('same-id')).messages), ['formal']);
    assert.equal(await formal.evaluate(async () => (await RAIConversationCache.getAsset('picture')).blob.text()), 'formal');
  } finally { await context.close(); }
});

test('foreground reads refresh recency, background reads do not, and expiry removes the asset', async () => {
  const context = await engine.launchPersistentContext('');
  try {
    const page = await openCache(context, '/');
    const result = await page.evaluate(async () => {
      const cache = RAIConversationCache;
      let now = 1000;
      Date.now = () => now;
      await cache.putConversation('recent', [], 1, '', { touch: false, lastOpenedAt: 7 });
      await cache.putAsset('picture', new Blob(['png']), { expiresAt: 3000 });
      const background = await cache.getConversation('recent', { touch: false });
      now = 2000;
      await cache.getConversation('recent');
      const persisted = await cache.getConversation('recent', { touch: false });
      const asset = await cache.getAsset('picture');
      now = 3000;
      const expired = await cache.getAsset('picture');
      return [background.lastOpenedAt, persisted.lastOpenedAt, asset.lastUsedAt, expired, await cache.usage()];
    });
    assert.deepEqual(result, [7, 2000, 2000, null, 2]);
  } finally { await context.close(); }
});

test('an unavailable optional image cache does not reject the downloaded image', async () => {
  const context = await browser.newContext();
  try {
    const page = await openCache(context, '/');
    const result = await page.evaluate(async () => {
      const blob = new Blob(['preview']);
      const cached = await RAIConversationCache.putAsset('original', blob);
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'assets') throw new DOMException('Storage full', 'QuotaExceededError');
        return put.apply(this, args);
      };
      return [typeof cached, await RAIConversationCache.putAsset('unavailable', blob), await blob.text()];
    });
    assert.deepEqual(result, ['boolean', false, 'preview']);
  } finally { await context.close(); }
});

test('both tabs see atomic size, recency and eviction without scanning private payloads', async () => {
  const context = await engine.launchPersistentContext('');
  try {
    const page = await openCache(context, '/');
    const peer = await openCache(context, '/');
    await page.evaluate(async () => {
      const blob = new Blob([new Uint8Array(25 * 1024 * 1024)]);
      for (let index = 0; index < 10; index++) {
        Date.now = () => 10 + index;
        await RAIConversationCache.putAsset('image-' + index, blob);
      }
      Date.now = () => 100;
      await RAIConversationCache.getAsset('image-0');
    });
    await Promise.all([page, peer].map((tab, index) => tab.evaluate(async id => {
      const getAll = IDBObjectStore.prototype.getAll;
      IDBObjectStore.prototype.getAll = function (...args) {
        if (['messages', 'assets'].includes(this.name)) throw new Error('payload scan');
        return getAll.apply(this, args);
      };
      await RAIConversationCache.putConversation(id, ['test'], 1, '');
      await RAIConversationCache.putConversation(id, [], 2, '');
    }, String(index))));
    const result = await peer.evaluate(async () => {
      const cache = RAIConversationCache;
      const entries = await cache.cachedConversationRevisions();
      const oldestGone = await cache.getAsset('image-1') === null;
      const recent = (await cache.getAsset('image-0')).size;
      await cache.deleteAsset('image-0');
      await cache.deleteConversation('1');
      return [entries, oldestGone, recent, await cache.usage(), await cache.cachedConversationIds()];
    });
    assert.deepEqual(result, [[{ sessionId: '0', revision: 2 }, { sessionId: '1', revision: 2 }], true, 25 * 1024 * 1024, 200 * 1024 * 1024 + 2, ['0']]);
  } finally { await context.close(); }
});

test('only an installed app shell serves an offline home navigation', async () => {
  const context = await browser.newContext();
  try {
    for (const scope of ['/', '/beta/']) {
      const page = await context.newPage();
      await page.goto(origin + scope);
      await page.evaluate(async () => { await navigator.serviceWorker.register('sw.js'); });
      await page.waitForFunction(() => navigator.serviceWorker.controller?.scriptURL === new URL('sw.js', location.href).href);
      const assets = await page.evaluate(async () => {
        const peerHealth = location.pathname === '/' ? '/beta/api/health' : '/api/health';
        await (await fetch(peerHealth)).text();
        const keys = await caches.keys();
        const cache = await caches.open(keys.find(key => key.startsWith(`rai-static-${location.pathname === '/' ? 'root' : 'beta'}-`)));
        return [(await cache.keys()).some(request => new URL(request.url).pathname.endsWith('/conversation-cache.js')), !!await cache.match(peerHealth)];
      });
      assert.deepEqual(assets, [true, false]);
      await page.goto(origin + scope + 'verify');
      assert.equal(await page.title(), 'Verification');
      homeUnavailable = true;
      await page.goto(origin + scope + '?offline=1');
      assert.equal(await page.title(), 'RAI home');
      homeUnavailable = false;
      await page.close();
    }
  } finally { homeUnavailable = false; await context.close(); }
});

test('online navigation reuses the same build and fetches changed builds without reloading an open tab', async () => {
  const context = await browser.newContext();
  try {
    const openChat = await context.newPage();
    await openChat.goto(origin);
    await openChat.evaluate(() => navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }));
    await openChat.waitForFunction(() => navigator.serviceWorker.controller);
    await openChat.evaluate(() => { window.originalShellWorker = navigator.serviceWorker.controller; });
    await openChat.evaluate(() => caches.open('rai-static-beta-test'));

    const visitor = await context.newPage();
    stallVersion = true;
    const elapsed = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      await visitor.goto(origin + '/?conversation=same-build', { timeout: 2000 });
      elapsed.push(Math.round(performance.now() - start));
      assert.equal(await visitor.title(), 'RAI home');
    }
    console.log('cached navigation ms with version stalled', elapsed);
    assert.ok(!homeRequests.has('/?conversation=same-build'));
    stallVersion = false;
    for (const broken of ['missing', 'mismatch']) {
      serverBuild = build + '-' + broken;
      missingAsset = broken === 'missing';
      mismatchedAsset = broken === 'mismatch' ? '/styles.css' : '';
      const outcome = await openChat.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration();
        const installing = new Promise(resolve => registration.addEventListener('updatefound', () => {
          const worker = registration.installing;
          worker.addEventListener('statechange', () => {
            if (['activated', 'redundant'].includes(worker.state)) resolve(worker.state);
          });
        }, { once: true }));
        await registration.update();
        return installing;
      });
      assert.equal(outcome, 'redundant');
      await visitor.goto(origin + '/?rai_refresh=' + broken);
      assert.equal(await visitor.title(), 'RAI home');
      assert.ok(await openChat.evaluate(() => window.originalShellWorker === navigator.serviceWorker.controller));
    }
    missingAsset = false;
    mismatchedAsset = '';
    const gate = Promise.withResolvers();
    stallUpgrade = gate.promise;
    serverBuild = build + '-updated';
    await visitor.goto(origin + '/?conversation=new-build');
    assert.equal(await visitor.title(), 'RAI home');
    assert.ok(!homeRequests.has('/?conversation=new-build'));
    assert.equal(await openChat.title(), 'RAI home');
    gate.resolve();
    await visitor.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
    await openChat.waitForFunction(() => {
      const controller = navigator.serviceWorker.controller;
      return controller !== window.originalShellWorker && controller?.state === 'activated';
    });
    const cachesAfterUpdate = await openChat.evaluate(() => caches.keys());
    assert.ok(cachesAfterUpdate.includes(`rai-static-root-${version}-${serverBuild}`));
    assert.ok(cachesAfterUpdate.includes(`rai-static-root-${version}-${build}`));
    const oldScript = await openChat.evaluate(async build => (await fetch('/app.js?v=' + build)).text(), build);
    assert.ok(oldScript.includes(`const RAI_BUILD_ID = '${build}'`));
    assert.ok(cachesAfterUpdate.includes('rai-static-beta-test'));

    const staleModule = await openChat.evaluate(async build => {
      try { return (await fetch('/admin.js?v=' + build)).ok; } catch { return false; }
    }, build);
    assert.equal(staleModule, false, 'old tabs cannot execute a new release under their previous module URLs');
    await visitor.goto(origin + '/?conversation=same-new-build');
    assert.equal(await visitor.title(), 'RAI home updated');
    assert.ok(!homeRequests.has('/?conversation=same-new-build'));
    await visitor.goto(origin + '/?rai_refresh=123');
    assert.equal(await visitor.title(), 'RAI home updated');
    assert.ok(!homeRequests.has('/?rai_refresh=123'));
  } finally {
    serverBuild = build;
    stallVersion = false;
    stallUpgrade = null;
    missingAsset = false;
    mismatchedAsset = '';
    await context.close();
  }
});

test('a worker with a missing shell dependency never activates', async () => {
  const context = await browser.newContext();
  try {
    missingAsset = true;
    const page = await context.newPage();
    await page.goto(origin + '/');
    const state = await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.register('sw.js');
      const worker = registration.installing || registration.waiting || registration.active;
      return new Promise(resolve => {
        const observe = () => { if (['redundant', 'activated'].includes(worker.state)) resolve(worker.state); };
        worker.addEventListener('statechange', observe);
        observe();
      });
    });
    assert.equal(state, 'redundant');
  } finally { missingAsset = false; await context.close(); }
});

async function openAssetApp(context, url) {
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.addInitScript(token => {
    localStorage.setItem('rai_token', token);
    localStorage.setItem('rai_language', 'zh-CN');
  }, fixtureToken);
  await page.goto(url);
  await page.waitForFunction(() => document.documentElement.dataset.raiAuthState === 'authenticated');
  return page;
}

async function openAbout(page) {
  await page.locator('#sidebarSettingsBtn').click();
  await page.locator('button[data-settings-section="about"]:visible, .settings-mobile-info-btn:visible').click();
}

async function checkStandaloneLicenses(context, url) {
  const page = await context.newPage();
  try {
    await page.goto(url + 'third-party-notices.html?direct=1');
    assert.equal(await page.locator('script[src^="third-party-notices.js"]').getAttribute('src'), `third-party-notices.js?v=${build}`);
    const project = licenses.components.find(component => component.name === 'express');
    const component = page.locator('#' + project.id);
    await component.locator(':scope > summary').click({ timeout: 10000 });
    const notice = component.locator('.third-party-license').first();
    await notice.locator('summary').click({ timeout: 10000 });
    assert.equal(await notice.locator('pre').textContent(), fs.readFileSync(path.join(publicRoot, 'licenses', project.notices[0].path), 'utf8'));
    assert.equal(await page.locator('.third-party-project').count(), licenses.components.length);
  } finally { await page.close(); }
}

test('About loads on demand and retries with the current language', () => {
  const waiting = Promise.withResolvers();
  return withAssetFixture({ failTimeline: waiting.promise }, async (assetOrigin, assetFixture) => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    try {
      const page = await openAssetApp(context, assetOrigin + '/');
      const timelineRequests = () => assetFixture.requests.filter(url => url.startsWith('/update-timeline.json?'));
      assert.deepEqual(timelineRequests(), []);
      await openAbout(page);
      await page.waitForFunction(() => document.getElementById('settingsTimelineStatus').textContent === '正在加载更新记录…');
      await page.evaluate(() => { loadSettingsTimeline(); setLanguage('zh-TW'); });
      assert.equal(await page.locator('#settingsTimelineStatus').textContent(), '正在載入更新記錄…');
      waiting.resolve();
      const retry = page.locator('#settingsTimelineRetry');
      await retry.waitFor({ state: 'visible' });
      assert.equal(await retry.textContent(), '重試');
      await page.evaluate(() => setLanguage('en'));
      assert.equal(await retry.textContent(), 'Retry');
      await retry.click();
      const first = page.locator('.settings-timeline-item').first();
      await first.waitFor();
      assert.equal(await page.locator('.settings-timeline-item').count(), timeline.length);
      assert.equal(await first.locator('p').textContent(), timeline[0].en.summary);
      assert.equal(await retry.isVisible(), false);
      await first.locator('summary').click();
      const firstSummary = first.locator('summary');
      await page.waitForFunction(() => document.querySelector('.settings-timeline-details summary')?.textContent === 'Collapse full update');
      // Exercise the app's own anchor restoration when language-specific fonts reflow the introduction.
      await page.addStyleTag({ content:
        '.settings-main { overflow-anchor: none; } html[lang="zh-CN"] .settings-about-timeline-intro { font-size: 18px; }' });
      const firstItemTop = await page.evaluate(() => {
        document.querySelector('.settings-main').scrollTop = 600;
        return document.querySelector('.settings-timeline-item').getBoundingClientRect().top;
      });
      await page.evaluate(() => setLanguage('zh-CN'));
      assert.equal(await first.locator('p').textContent(), timeline[0].zh.summary);
      assert.equal(await first.locator('details').getAttribute('open'), '');
      assert.equal(await firstSummary.textContent(), '收起完整更新');
      const firstItemTopAfterLanguageChange = await first.evaluate(item => item.getBoundingClientRect().top);
      assert.ok(Math.abs(firstItemTopAfterLanguageChange - firstItemTop) <= 5,
        `language switch moved the visible history entry by ${firstItemTopAfterLanguageChange - firstItemTop}px`);
      await page.evaluate(() => setLanguage('zh-TW'));
      assert.equal(await first.locator('p').textContent(), await page.evaluate(text => toTraditionalText(text), timeline[0].zh.summary));
      assert.deepEqual(timelineRequests(), Array(2).fill(`/update-timeline.json?v=${build}`));
      for (const scope of ['/', '/beta/']) await checkStandaloneLicenses(context, assetOrigin + scope);
    } finally { waiting.resolve(); await context.close(); }
  });
});

test('root and beta cache history, notices and one image format on first use for offline reopening', async () => {
  for (const [scope, format] of [['/', 'webp'], ['/beta/', 'png']]) {
    const image = Promise.withResolvers();
    await withAssetFixture({ forcePng: format === 'png', newUser: true, imageGate: image.promise }, async (assetOrigin, assetFixture) => {
      const context = await browser.newContext();
      try {
        const page = await openAssetApp(context, assetOrigin + scope);
        const hero = page.locator('.onboarding-hero');
        await hero.waitFor();
        image.resolve();
        await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
        assert.equal(await page.evaluate(() => window.DOMPurify?.version), dompurifyVersion);
        const imagePath = `${scope}images/onboarding-saturn.${format}`;
        const historyPath = `${scope}update-timeline.json?v=${build}`;
        const background = `url("${assetOrigin}${imagePath}")`;
        await page.waitForFunction(value => getComputedStyle(document.querySelector('.onboarding-hero')).backgroundImage === value, background);
        assert.equal(await page.evaluate(() => raiOnboardingImage), imagePath.slice(scope.length));
        assert.deepEqual(await page.evaluate(async url => {
          const image = new Image();
          image.src = url;
          await image.decode();
          return [image.naturalWidth, image.naturalHeight];
        }, assetOrigin + imagePath), [2172, 724]);
        assert.deepEqual(assetFixture.requests.filter(url => url.includes('onboarding-saturn.')), [imagePath]);
        assert.deepEqual(assetFixture.requests.filter(url => url.startsWith(`${scope}update-timeline.json`)), []);
        assert.ok(!assetFixture.requests.some(url => /licenses\/manifest|jsQR|katex|highlight|admin\.js|chatflow-canvas|chat-send|cx-remote|selection-explainer/.test(url)));
        assert.equal(await page.locator('.settings-timeline-item').count(), 0);

        const keys = await page.evaluate(async key => (await (await caches.open(key)).keys())
          .map(request => request.url.slice(location.origin.length)), `rai-static-${scope === '/' ? 'root' : 'beta'}-${version}-${build}`);
        assert.deepEqual(keys.filter(url => url.includes('onboarding-saturn.')), [imagePath]);
        assert.ok(!keys.includes(historyPath));
        assert.ok(!keys.some(key => /third-party-notices|licenses\/manifest|pet-quotes/.test(key)));
        for (const asset of ['locale.js', 'lib/purify.min.js']) {
          assert.deepEqual(keys.filter(url => url.startsWith(scope + asset)), [`${scope}${asset}?v=${build}`]);
        }

        await page.locator('#onboardingSkipBtn').click();
        await openAbout(page);
        await page.locator('.settings-timeline-item').first().waitFor();
        await page.evaluate(() => closeSettings({ skipHistory: true }));
        await checkStandaloneLicenses(context, assetOrigin + scope);
        assetFixture.staleNotice = true;
        const stalePage = await context.newPage();
        await stalePage.goto(assetOrigin + scope + 'third-party-notices.html?direct=1');
        assert.equal(await stalePage.locator('script[src^="third-party-notices.js"]').getAttribute('src'), 'third-party-notices.js');
        await stalePage.close();
        await page.evaluate(() => { settingsTimelineEntries = null; document.getElementById('settingsTimelineList').replaceChildren(); });
        assetFixture.offline = true;
        await openAbout(page);
        await page.locator('.settings-timeline-item').first().waitFor();
        assert.equal(await page.locator('.settings-timeline-item').count(), timeline.length);
        const card = page.locator('.settings-about-card');
        assert.equal(await card.evaluate(element => getComputedStyle(element).backgroundImage), background);
        await page.locator('[data-rai-click="replayOnboarding()"]').click();
        await hero.waitFor();
        assert.equal(await hero.evaluate(element => getComputedStyle(element).backgroundImage), background);
        for (let step = 1; step <= 2; step++) {
          await page.locator('#onboardingNextBtn').click();
          assert.equal(await page.locator('.onboarding-card').getAttribute('data-step'), String(step));
        }
        await page.locator('#onboardingStartBtn').click();
        await hero.waitFor({ state: 'hidden' });
        await checkStandaloneLicenses(context, assetOrigin + scope);
      } finally { image.resolve(); await context.close(); }
    });
  }
});

test('an authenticated old page can keep working while the next page boots the new build', async () => {
  const previous = build + '-previous';
  await withAssetFixture({ build: previous }, async (assetOrigin, fixture) => {
    const context = await browser.newContext();
    try {
      const old = await openAssetApp(context, assetOrigin + '/');
      await old.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
      assert.equal(await old.evaluate(() => RAI_BUILD_ID), previous);
      await old.evaluate(async () => {
        window.previousController = navigator.serviceWorker.controller;
        document.getElementById('messageInput').value = 'draft on old build';
        await loadFeature('composer');
      });
      await old.waitForFunction(async () => !!await caches.match('chat-send.js?v=' + RAI_BUILD_ID));
      fixture.build = build;
      await old.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
      await old.waitForFunction(() => navigator.serviceWorker.controller !== window.previousController
        && navigator.serviceWorker.controller?.state === 'activated');
      const current = await openAssetApp(context, assetOrigin + '/');
      assert.equal(await current.evaluate(() => RAI_BUILD_ID), build);
      assert.equal(await old.locator('#messageInput').inputValue(), 'draft on old build');
      assert.equal(await old.evaluate(async () => (await fetch('chat-send.js?v=' + RAI_BUILD_ID)).headers.get('X-RAI-Build')), previous);
      await current.evaluate(() => loadFeature('composer'));
      assert.equal(await current.evaluate(async () => (await fetch('chat-send.js?v=' + RAI_BUILD_ID)).headers.get('X-RAI-Build')), build);
    } finally { await context.close(); }
  });
});

test('the active shell matches the HTML dependencies and optional features stay off the cold path', async () => {
  const { gzipSync } = require('node:zlib');
  const index = publicAssets.get('index.html').toString('utf8');
  const entries = [...index.matchAll(/(?:src|href)="([^"?]+\.(?:js|css))\?v=([^"]+)"/g)];
  const required = entries.map(([, path]) => path);
  const list = name => [...workerSource.split('const ' + name + ' = [')[1].split('].map(appPath)')[0]
    .matchAll(/'([^']+)'/g)].map(match => match[1]);
  const shell = list('RAI_STATIC_ASSETS');
  const optional = list('RAI_OPTIONAL_ASSETS');
  for (const [, path, marker] of entries) {
    assert.equal(marker, build);
    assert.ok(shell.includes(path + '?v=' + build), path);
  }
  for (const asset of optional) {
    assert.ok(!shell.includes(asset));
    assert.ok(publicAssets.has(asset.split('?')[0]), asset);
  }
  const total = (names, compress = false) => names.reduce((sum, path) => {
    const bytes = publicAssets.get(path.split('?')[0]);
    return sum + (compress ? gzipSync(bytes).length : bytes.length);
  }, 0);
  console.log('Startup assets', { count: required.length, raw: total(required), gzip: total(required, true),
    html: publicAssets.get('index.html').length, precacheCount: shell.length, precacheBytes: total(shell) });
  await withAssetFixture({}, async (assetOrigin, fixture) => {
    const context = await browser.newContext();
    try {
      await context.addInitScript(() => {
        const metrics = window.bootMetrics = { longTasks: 0, longTaskMs: 0, layoutShift: 0 };
        for (const type of ['largest-contentful-paint', 'longtask', 'layout-shift']) {
          if (!PerformanceObserver.supportedEntryTypes?.includes(type)) continue;
          new PerformanceObserver(list => {
            for (const event of list.getEntries()) {
              if (type === 'longtask') { metrics.longTasks++; metrics.longTaskMs += event.duration; }
              if (type === 'layout-shift' && !event.hadRecentInput) metrics.layoutShift += event.value;
              if (type === 'largest-contentful-paint') metrics.lcpMs = event.startTime;
            }
          }).observe({ type, buffered: true });
        }
        let store;
        Object.defineProperty(window, 'RAIConversationCache', {
          configurable: true, get: () => store,
          set(value) {
            store = value;
            store.usage = () => { window.usageCalled = true; return new Promise(() => {}); };
          }
        });
      });
      const page = await openAssetApp(context, assetOrigin + '/');
      await page.waitForFunction(() => navigator.serviceWorker.controller && appState.confirmedCacheUserId && !appState.syncInFlight);
      await page.waitForFunction(() => window.usageCalled);
      const cold = await page.evaluate(() => ({
        assets: Object.values(featureAssets).flat(),
        metrics: {
          ...window.bootMetrics,
          fcpMs: performance.getEntriesByName('first-contentful-paint')[0]?.startTime,
          jsCssTransfer: performance.getEntriesByType('resource').filter(entry => /\.(?:css|js)\?v=/.test(entry.name))
            .reduce((sum, entry) => sum + entry.transferSize, 0)
        },
        resources: performance.getEntriesByType('resource').filter(entry => /\.(?:css|js)\?v=/.test(entry.name)).map(entry => new URL(entry.name).pathname.slice(1))
      }));
      console.log('Local authenticated startup through worker activation and idle usage callback', cold.metrics);
      assert.deepEqual([...new Set(cold.resources)].sort(), [...required].sort());
      for (const path of cold.assets) {
        assert.ok(optional.includes(path + '?v=' + build));
        assert.ok(!fixture.requests.some(url => url.startsWith('/' + path + '?')), path + ' was loaded eagerly');
      }
      await page.evaluate(() => { openSettings(); });
      await page.waitForFunction(() => Array.from(document.styleSheets).some(sheet => sheet.href?.includes('/settings.css?')));
      await page.evaluate(() => loadFeature('composer'));
      await page.waitForFunction(async build => !!await caches.match('chat-send.js?v=' + build), build);
      fixture.offline = true;
      await page.reload();
      await page.waitForFunction(() => typeof loadFeature === 'function');
      await page.evaluate(() => loadFeature('composer'));
      assert.ok(await page.evaluate(() => typeof sendChatMessage === 'function'));
    } finally { await context.close(); }
  });
});
