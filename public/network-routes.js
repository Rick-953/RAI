'use strict';

// The server can remove routes, never supply a new bearer destination.
(() => {
  const origin = 'https://rai.rick.sarl';
  const routes = Object.freeze([
    ['us1', 1, 0], ['us2', 1, 25], ['us3', 2, 0], ['jp', 3, 0], ['hk', 4, 0]
  ].map(([name, tier, penalty]) => Object.freeze({
    name, tier, penalty, health: '/api/health',
    base: 'https://rai-' + name + '.rick.sarl' + (name === 'jp' ? ':50505' : '')
  })));
  const businessPath = /^\/(?:chat(?:\/|$)|sessions(?:\/|$)|messages(?:\/|$)|models(?:\/|$)|agent\/(?:tool-results?|command-review)$)/;
  const anonymous = { cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' };

  function score(route) {
    const times = route.samples.filter(t => t !== null).sort((a, b) => a - b);
    if (!times.length) return Infinity;
    const middle = Math.floor(times.length / 2);
    const median = (times[middle] + times[Math.floor((times.length - 1) / 2)]) / 2;
    const loss = 1 - times.length / route.samples.length;
    return median + (times[times.length - 1] - times[0]) * 0.25 + 2000 * loss + route.penalty;
  }

  function create(fetchRaw, prefix, page = window, now = Date.now) {
    if (page.location.origin !== origin || !['', '/beta'].includes(prefix)) return null;
    const pool = routes.map(route => ({ ...route, samples: [], enabled: true, blocked: 0, failures: 0 }));
    const api = prefix + '/api';
    let active, switched = 0, generation = 0, manifestAt = -Infinity, inFlight, timer;

    async function timedFetch(url, method) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      try {
        const response = await fetchRaw(url, { ...anonymous, method, signal: controller.signal });
        if (response.status !== 200 || !response.headers.get('content-type')?.includes('application/json')) return false;
        return method === 'HEAD' ? true : await response.json();
      } catch { return false; }
      finally { clearTimeout(timeout); }
    }

    async function configure(round) {
      if (now() - manifestAt < 600000) return;
      const manifest = await timedFetch(origin + api + '/network/endpoints?v=2', 'GET');
      if (round !== generation || manifest?.version !== 2 || !Array.isArray(manifest.endpoints)) return;
      for (const route of pool) {
        route.enabled = manifest.endpoints.some(item => item?.name === route.name && item.base === route.base);
      }
      if (!active?.enabled) active = null;
      manifestAt = now();
    }

    function record(route, ms) {
      route.samples.push(ms);
      if (route.samples.length > 6) route.samples.shift();
      route.failures = ms === null ? route.failures + 1 : 0;
      route.blocked = ms === null ? now() + Math.min(60000, 5000 * 2 ** route.failures) : 0;
    }

    async function measure(round) {
      await configure(round);
      for (let tier = 1; tier <= 4 && round === generation; tier++) {
        const group = pool.filter(route => route.tier === tier && route.enabled && now() >= route.blocked);
        await Promise.all(group.map(async route => {
          const start = now();
          const ok = await timedFetch(route.base + prefix + route.health, 'HEAD');
          if (round === generation && route.blocked <= start) record(route, ok ? now() - start : null);
        }));
        if (round !== generation) return;
        const best = group.filter(route => !route.blocked).sort((a, b) => score(a) - score(b))[0];
        if (!best) continue;
        if (active && !active.blocked && active.tier === best.tier
            && (now() - switched < 90000 || score(best) >= score(active) * 0.8)) return;
        active = best;
        switched = now();
        return;
      }
      if (round === generation) active = null;
    }

    function refresh() {
      if (inFlight) return inFlight;
      page.clearTimeout(timer);
      const round = generation;
      inFlight = measure(round).finally(() => {
        inFlight = null;
        if (round !== generation) return void refresh();
        timer = page.setTimeout(refresh, active?.tier === 1 ? 60000 : 15000);
      });
      return inFlight;
    }

    function reset() {
      generation++;
      active = null;
      for (const route of pool) {
        route.samples = [];
        route.failures = route.blocked = 0;
      }
      void refresh();
    }

    function failed(route, round) {
      if (round !== generation || route !== active) return;
      record(route, null);
      active = pool.find(item => item.enabled && item.tier === 1 && !item.blocked && item.samples.length);
      void refresh();
    }

    async function send(resource, init) {
      const route = active;
      if (!route || route.blocked) return fetchRaw(resource, init);
      const request = resource instanceof Request ? resource : null;
      const url = new URL(request ? request.url : resource, page.document.baseURI);
      const mode = init?.mode ?? request?.mode;
      if (url.origin !== origin || url.username || url.password || !url.pathname.startsWith(api + '/')
          || !businessPath.test(url.pathname.slice(api.length)) || /%2f|%5c/i.test(url.pathname)
          || (mode && mode !== 'cors') || request?.body || init?.signal?.aborted) return fetchRaw(resource, init);
      const headers = new Headers(init?.headers ?? request?.headers);
      if (!/^Bearer\s+\S+$/i.test(headers.get('Authorization') || '')) return fetchRaw(resource, init);
      const options = { ...init, headers, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' };
      const outbound = request ? new Request(request, options) : options;
      const round = generation;
      try {
        const response = await fetchRaw(route.base + url.pathname + url.search, outbound);
        if ([502, 503, 504, 521, 522, 523, 524].includes(response.status)) failed(route, round);
        return response;
      } catch (error) {
        if (!outbound.signal?.aborted && error.name !== 'AbortError') failed(route, round);
        throw error; // Never replay a POST or a stream after a transport failure.
      }
    }

    page.addEventListener('online', reset);
    page.navigator.connection?.addEventListener('change', reset);
    const ready = refresh();
    return { fetch: send, ready, refresh, get current() { return active?.name || 'direct'; } };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { routes, create };
  else window.RaiNetworkRoutes = { create };
})();
