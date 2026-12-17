const RAI_SW_VERSION = '0.13.65-20261218-rai-web-65-focus';
const RAI_SCOPE_PATH = new URL(self.registration.scope).pathname.replace(/\/+$/, '') || '';
const RAI_SCOPE_KEY = RAI_SCOPE_PATH ? RAI_SCOPE_PATH.slice(1).replace(/[^a-z0-9]+/gi, '-') : 'root';
const RAI_STATIC_CACHE_PREFIX = `rai-static-${RAI_SCOPE_KEY}-`;
const RAI_AVATAR_CACHE_PREFIX = `rai-avatar-${RAI_SCOPE_KEY}-`;
const RAI_FONT_CACHE_NAME = `rai-fonts-${RAI_SCOPE_KEY}-v1`;
const appPath = (relativePath = '') => {
  const suffix = String(relativePath || '').replace(/^\/+/, '');
  return RAI_SCOPE_PATH ? `${RAI_SCOPE_PATH}/${suffix}` : `/${suffix}`;
};
const RAI_CACHE_NAME = `${RAI_STATIC_CACHE_PREFIX}${RAI_SW_VERSION}`;
const RAI_AVATAR_CACHE_NAME = `${RAI_AVATAR_CACHE_PREFIX}${RAI_SW_VERSION}`;
const RAI_NAVIGATION_FALLBACK = appPath('index.html');
const RAI_SHELL_BUILD_ID = RAI_SW_VERSION.slice(RAI_SW_VERSION.indexOf('-') + 1);
const RAI_AVATAR_CACHE_MAX_ENTRIES = 80;
const RAI_STATIC_ASSETS = [
  'index.html',
  'locale.js?v=20261218-rai-web-65-focus',
  'runtime-brand.js?v=20261218-rai-web-65-focus',
  'site.webmanifest?v=20261218-rai-web-65-focus',
  'lib/marked.min.js?v=20261218-rai-web-65-focus',
  'lib/purify.min.js?v=20261218-rai-web-65-focus',
  'rai-system-prompt.js?v=20261218-rai-web-65-focus',
  'event-bindings.js?v=20261218-rai-web-65-focus',
  'styles.css?v=20261218-rai-web-65-focus',
  'secure-sharing.css?v=20261218-rai-web-65-focus',
  'web-skills.css?v=20261218-rai-web-65-focus',
  'interactive-visuals.css?v=20261218-rai-web-65-focus',
  'decision-workbench.css?v=20261218-rai-web-65-focus',
  'message-details.css?v=20261218-rai-web-65-focus',
  'conversation-cache.js?v=20261218-rai-web-65-focus',
  'token-billing.js?v=20261218-rai-web-65-focus',
  'user-activity.js?v=20261218-rai-web-65-focus',
  'diagnostics.js?v=20261218-rai-web-65-focus',
  'markdown-tables.js?v=20261218-rai-web-65-focus',
  'interactive-visual-schema.js?v=20261218-rai-web-65-focus',
  'interactive-controls.js?v=20261218-rai-web-65-focus',
  'interactive-visuals.js?v=20261218-rai-web-65-focus',
  'message-details.js?v=20261218-rai-web-65-focus',
  'decision-workbench.js?v=20261218-rai-web-65-focus',
  'onboarding-image.js?v=20261218-rai-web-65-focus',
  'app.js?v=20261218-rai-web-65-focus',
  'web-skills.js?v=20261218-rai-web-65-focus',
  'crf-ui.js?v=20261218-rai-web-65-focus',
  'qr-scanner.js?v=20261218-rai-web-65-focus',
  'secure-sharing.js?v=20261218-rai-web-65-focus',
  'icons/settings/notifications.svg',
  'icons/rai-app-icon.svg',
  'icons/rai-app-icon-dark.svg',
  'icons/rai-wordmark.svg',
  'icons/rai-wordmark-dark.svg',
  'icons/rai-favicon.png',
  'icons/rai-apple-touch.png',
  'icons/rai-maskable-192.png',
  'icons/rai-maskable-512.png',
  'icons/rai-app-icon-192.png',
  'icons/rai-app-icon-512.png'
].map(appPath);
const RAI_OPTIONAL_ASSETS = [
  'fip-trust.js?v=20261218-rai-web-65-focus', 'fip-connection.js?v=20261218-rai-web-65-focus',
  'fip-settings.css?v=20261218-rai-web-65-focus', 'fip-settings.js?v=20261218-rai-web-65-focus',
  'diagram-viewer.js?v=20261218-rai-web-65-focus',
  'diagram-viewer.css?v=20261218-rai-web-65-focus',
  'third-party-notices.css?v=20261218-rai-web-65-focus',
  'third-party-notices.js?v=20261218-rai-web-65-focus',
  'pet-quotes.js?v=20261218-rai-web-65-focus',
  'lib/katex/katex.min.css?v=20261218-rai-web-65-focus',
  'lib/katex/katex.min.js?v=20261218-rai-web-65-focus',
  'lib/highlight/styles/github-dark.min.css?v=20261218-rai-web-65-focus',
  'lib/highlight/highlight.min.js?v=20261218-rai-web-65-focus',
  'lib/jsQR.js?v=20261218-rai-web-65-focus',
  'chatflow-canvas.css?v=20261218-rai-web-65-focus',
  'chatflow-canvas.js?v=20261218-rai-web-65-focus',
  'admin.css?v=20261218-rai-web-65-focus',
  'admin.js?v=20261218-rai-web-65-focus',
  'chat-send.js?v=20261218-rai-web-65-focus',
  'attachment-upload.js?v=20261218-rai-web-65-focus',
  'settings.css?v=20261218-rai-web-65-focus',
  'selection-explainer.css?v=20261218-rai-web-65-focus',
  'selection-explainer.js?v=20261218-rai-web-65-focus',
  'local-agent.css?v=20261218-rai-web-65-focus',
  'cx-remote.js?v=20261218-rai-web-65-focus',
  'third-party-notices.html',
  'licenses/manifest.json',
  'update-timeline.json?v=20261218-rai-web-65-focus'
].map(appPath);
const knownAssets = new Set([...RAI_STATIC_ASSETS, ...RAI_OPTIONAL_ASSETS]);

function isAvatarRequest(url) {
  return url.pathname.startsWith(appPath('avatars/')) && /\.(?:png|jpe?g|webp|gif)$/i.test(url.pathname);
}

function isFontRequest(url) {
  return url.pathname.startsWith(appPath('fonts/')) && /\.(?:ttf|otf|woff2?|eot)$/i.test(url.pathname);
}

// A navigation sees one completely installed generation. The browser's update
// algorithm serializes competing registrations and only activates a successful install.
async function getAppShell(request) {
  const cached = await caches.match(RAI_NAVIGATION_FALLBACK, { cacheName: RAI_CACHE_NAME }).catch(() => null);
  if (cached) return cached;
  return fetch(request, { cache: 'no-store' });
}

function matchesBuild(response, build) {
  const advertised = response.headers.get('X-RAI-Build');
  return !advertised || advertised === build;
}

async function fetchShellAsset(path) {
  // Revalidate the browser's initial downloads with ETags during first install.
  const response = await fetch(path, { cache: 'no-cache', credentials: 'omit', redirect: 'error' });
  const type = response.headers.get('Content-Type') || '';
  const name = path.split('?')[0];
  if (response.status !== 200 || !matchesBuild(response, RAI_SHELL_BUILD_ID)
      || /\bprivate\b/i.test(response.headers.get('Cache-Control') || '')
      || (name.endsWith('.js') && !/javascript|ecmascript/i.test(type))
      || (name.endsWith('.css') && !/^text\/css\b/i.test(type))) {
    throw new Error('Invalid shell asset: ' + path);
  }
  if (name === RAI_NAVIGATION_FALLBACK) {
    const html = await response.clone().text();
    const urls = Array.from(html.matchAll(/(?:src|href)="([^"?]+\.(?:css|js|webmanifest)\?v=[^"]+)"/g), match => appPath(match[1]));
    if (!/^text\/html\b/i.test(type) || urls.some(url => !RAI_STATIC_ASSETS.includes(url))
        || RAI_STATIC_ASSETS.some(asset => asset.includes('?v=') && !urls.includes(asset))) {
      throw new Error('HTML dependencies do not match the worker');
    }
  } else if (name === appPath('app.js')) {
    const script = await response.clone().text();
    if (!script.includes("const RAI_BUILD_ID = '" + RAI_SHELL_BUILD_ID + "';")) throw new Error('Incorrect app build');
  }
  return [path, response];
}

async function installShell() {
  // Cache names are immutable release IDs. A failed candidate must never damage
  // an active tab's cache, including when the identical worker is reinstalled.
  const index = await fetchShellAsset(RAI_NAVIGATION_FALLBACK);
  const cache = await caches.open(RAI_CACHE_NAME);
  const installed = await cache.match(RAI_NAVIGATION_FALLBACK);
  if (installed) {
    // Never rewrite a published generation in place. Reusing an ID for a
    // different graph would otherwise mix files in tabs on that generation.
    if (await installed.text() !== await index[1].clone().text()) throw new Error('Shell build ID reused');
    const complete = await Promise.all(RAI_STATIC_ASSETS.map(path => cache.match(path)));
    if (complete.every(Boolean)) return self.skipWaiting();
  }
  // Consume bodies as they arrive: browsers limit simultaneous install fetches.
  // Do not publish the navigation response or activate until all writes finish.
  const dependencies = RAI_STATIC_ASSETS.filter(path => path !== RAI_NAVIGATION_FALLBACK);
  try {
    await Promise.all(dependencies.map(async path => {
      const [, response] = await fetchShellAsset(path);
      await cache.put(path, response);
    }));
    await cache.put(...index);
  } catch (error) {
    if (!installed) await caches.delete(RAI_CACHE_NAME);
    throw error;
  }
  await self.skipWaiting();
}

async function trimCache(cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length <= maxEntries) return;
  await Promise.all(keys.slice(0, keys.length - maxEntries).map((key) => cache.delete(key)));
}

async function getCachedAvatarResponse(request) {
  const cache = await caches.open(RAI_AVATAR_CACHE_NAME);
  const cached = await cache.match(request);
  const refresh = fetch(request, { cache: 'no-cache' }).then((response) => {
    if (response && response.status === 200) {
      cache.put(request, response.clone()).then(() => trimCache(RAI_AVATAR_CACHE_NAME, RAI_AVATAR_CACHE_MAX_ENTRIES)).catch(() => null);
    }
    return response;
  });

  if (cached) {
    refresh.catch(() => null);
    return cached;
  }

  return refresh;
}

async function getCachedFontResponse(request) {
  const cache = await caches.open(RAI_FONT_CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;

  const response = await fetch(request, { cache: 'force-cache' });
  if (response && response.status === 200) {
    cache.put(request, response.clone()).catch(() => null);
  }
  return response;
}

self.addEventListener('install', event => event.waitUntil(installShell()));

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    // An open tab can still request its previous build while a new tab boots.
    const previous = keys.filter(key => key.startsWith(RAI_STATIC_CACHE_PREFIX) && key !== RAI_CACHE_NAME);
    let retained = false;
    for (const cacheName of previous.reverse()) {
      if (!retained && await caches.match(RAI_NAVIGATION_FALLBACK, { cacheName })) retained = true;
      else await caches.delete(cacheName);
    }
    await Promise.all(keys.filter(key => key.startsWith(RAI_AVATAR_CACHE_PREFIX) && key !== RAI_AVATAR_CACHE_NAME)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function staticResponse(event, url) {
  const request = event.request;
  const build = knownAssets.has(url.pathname + '?v=' + RAI_SHELL_BUILD_ID) ? url.searchParams.get('v') : null;
  let cacheName = RAI_CACHE_NAME;
  if (build && build !== RAI_SHELL_BUILD_ID) {
    cacheName = (await caches.keys()).find(key => key.startsWith(RAI_STATIC_CACHE_PREFIX) && key.endsWith('-' + build));
    if (!cacheName) {
      const historical = await fetch(request);
      return historical.headers.get('X-RAI-Build') === build ? historical : Response.error();
    }
  }
  const cached = await caches.match(request, { cacheName }).catch(() => null);
  if (cached) return cached;
  const response = await fetch(request);
  if (build && (!matchesBuild(response, build) || (cacheName !== RAI_CACHE_NAME && !response.headers.has('X-RAI-Build')))) {
    return Response.error();
  }
  if (response.status === 200 && !response.redirected && !/\b(?:no-store|private)\b/i.test(response.headers.get('Cache-Control') || '')) {
    const copy = response.clone();
    event.waitUntil(caches.open(cacheName).then(cache => cache.put(request, copy)).catch(() => null));
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (isAvatarRequest(url)) {
    event.respondWith(getCachedAvatarResponse(request));
    return;
  }

  if (isFontRequest(url)) {
    event.respondWith(getCachedFontResponse(request));
    return;
  }

  if (url.pathname.startsWith(appPath('api/')) || url.pathname.startsWith(appPath('uploads/')) || url.pathname.startsWith(appPath('generated-images/')) || url.pathname.startsWith(appPath('downloads/'))) {
    return;
  }

  if (url.pathname === appPath('runtime-config.js')) return;
  // Standalone login/share pages must never replace the cached application shell.
  if (url.pathname === appPath('share.html') || url.pathname === appPath('qr-login.html')) return;
  if (url.pathname === appPath('third-party-notices.html')) {
    // Online legal pages may be updated independently. Never overwrite the
    // canonical offline copy with a legacy unversioned document.
    event.respondWith(fetch(request, { cache: 'no-cache' }).then(async response => {
      if (response.ok && !response.redirected && !/\b(?:no-store|private)\b/i.test(response.headers.get('Cache-Control') || '')) {
        const html = await response.clone().text();
        if (html.includes('third-party-notices.js?v=' + RAI_SHELL_BUILD_ID + '"')) {
          const copy = response.clone();
          event.waitUntil(caches.open(RAI_CACHE_NAME).then(cache => cache.put(url.pathname, copy)).catch(() => null));
        }
      }
      return response;
    }).catch(() => caches.match(url.pathname, { cacheName: RAI_CACHE_NAME })));
    return;
  }
  if (url.pathname === appPath('') || url.pathname === RAI_NAVIGATION_FALLBACK) {
    if (request.mode === 'navigate') {
      event.respondWith(getAppShell(request));
      event.waitUntil(self.registration.update().catch(() => null));
    }
    return;
  }
  if (request.mode === 'navigate') return;
  const versioned = url.searchParams.has('v') && knownAssets.has(url.pathname + '?v=' + RAI_SHELL_BUILD_ID);
  if (!versioned && !knownAssets.has(url.pathname + url.search) &&
      !['icons/', 'images/', 'licenses/', 'lib/katex/fonts/'].some(prefix => url.pathname.startsWith(appPath(prefix)))) return;
  event.respondWith(staticResponse(event, url));
});
