// The app supplies the original transport so proof requests never enter session handling.
window.createRaiFipConnection = function createRaiFipConnection(transport, key) {
  'use strict';
  const base = new URL('./', location.href);
  const api = new URL('api', base);
  const certificate = window.RaiFipTrust?.[base.href];
  const testDigest = 'b0839c43d7219fbc3dc175423a57bd6a0dd289e74d976d10e3a4aad832285449';
  const lifetime = 180000;
  const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  let state = 'idle';
  let required = readPreference();
  let provisioned = false;
  let availabilityCheck = null;
  let pending = null;
  let grant = null;
  let expiryTimer;
  let generation = 0;
  let suspended = false;

  function readPreference() {
    try {
      const value = localStorage.getItem(key);
      return value !== null && value !== '0';
    } catch (_) { return true; }
  }

  function update(next) {
    state = next;
    window.dispatchEvent(new Event('rai-fip-change'));
  }

  function reset() {
    generation++;
    clearTimeout(expiryTimer);
    grant = null;
    pending?.controller.abort();
    pending = null;
    update('idle');
  }

  function setRequired(value) {
    try {
      localStorage.setItem(key, value ? '1' : '0');
    } catch (_) {
      reset();
      update('storage');
      return;
    }
    required = value;
    reset();
    if (required) void check();
  }

  function syncPreference() {
    const value = readPreference();
    if (value === required) return;
    required = value;
    reset();
    if (required) void check();
  }

  async function fetchBytes(path, length, signal, body) {
    const url = new URL(path, base);
    const response = await transport(url, {
      signal, mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error',
      referrerPolicy: 'origin', method: body ? 'POST' : 'GET', body,
      headers: body ? { 'Content-Type': 'application/json' } : {}
    });
    if (response.status !== 200 || response.redirected || response.url !== url.href || !response.body) throw new Error('FIP response');
    const reader = response.body.getReader();
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > length) {
        void reader.cancel();
        throw new Error('FIP length');
      }
      bytes.set(value, offset);
      offset += value.length;
    }
    if (offset !== length) throw new Error('FIP length');
    return bytes;
  }

  async function verify(input, signal) {
    if (signal.aborted) return false;
    const worker = new Worker(new URL('_fip/connection-worker.js', base));
    try {
      return await new Promise(resolve => {
        signal.addEventListener('abort', () => resolve(false), { once: true });
        worker.addEventListener('error', () => resolve(false));
        worker.addEventListener('messageerror', () => resolve(false));
        worker.addEventListener('message', event => resolve(event.data === true));
        worker.postMessage(input);
      });
    } finally { worker.terminate(); }
  }

  function current(proof) {
    const now = Date.now();
    return proof && proof.issuedAt <= now && now < proof.expiresAt &&
      performance.now() - proof.started < lifetime && new URL('./', location.href).href === base.href &&
      new URL(window.RAI_API_BASE, location.href).href === api.href;
  }

  async function prove(signal) {
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname);
    if (!certificate || !isSecureContext || (base.protocol !== 'https:' && !local) ||
        new URL(window.RAI_API_BASE, location.href).href !== api.href) return null;
    const trustedCertificate = Uint8Array.from(atob(certificate), c => c.charCodeAt(0));
    if (trustedCertificate.length < 410 || trustedCertificate.length > 922) return null;
    const digest = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', trustedCertificate)));
    if (digest === testDigest && !local) return null;
    const times = new DataView(trustedCertificate.buffer);
    const issuedAt = Date.now();
    const started = performance.now();
    const expiresAt = Math.min(issuedAt + lifetime, 1000 * Number(times.getBigUint64(400, true)));
    if (issuedAt < 1000 * Number(times.getBigUint64(392, true)) || issuedAt >= expiresAt) return null;
    const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
    const data = new TextEncoder().encode(JSON.stringify([
      'RAI-Web/connection/v1', base.href, digest, nonce, issuedAt, issuedAt + lifetime
    ]));
    const [reference, signature] = await Promise.all([
      fetchBytes('_fip/reference/fip1-core.wasm', 90087, signal),
      fetchBytes('api/identity/fip1', 119432, signal, JSON.stringify({ nonce, issuedAt }))
    ]);
    const valid = await verify({ trustedCertificate, data, reference, signature, now: Date.now() }, signal);
    return valid ? { issuedAt, expiresAt, started } : null;
  }

  // This probe controls the opt-in UI only. An existing opt-in always needs a proof.
  async function checkProvisioning() {
    if (availabilityCheck) return availabilityCheck;
    if (!certificate) {
      update('unprovisioned');
      return false;
    }
    const url = new URL('api/identity/fip1/status', base);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    availabilityCheck = (async () => {
      try {
        const response = await transport(url, {
          mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error',
          signal: controller.signal, headers: { Accept: 'application/json' }
        });
        if (!response.ok || response.redirected || response.url !== url.href) throw new Error('FIP status unavailable');
        const result = await response.json();
        const flags = [result?.signerReady, result?.certificateValid, result?.audienceReady];
        if (flags.some(flag => typeof flag !== 'boolean')) throw new Error('FIP status response');
        provisioned = flags.every(Boolean);
        if (!required) update(provisioned ? 'idle' : 'unprovisioned');
      } catch (_) {
        provisioned = false;
        if (!required) update('unavailable');
      } finally {
        clearTimeout(timer);
        availabilityCheck = null;
      }
      return provisioned;
    })();
    return availabilityCheck;
  }

  function check() {
    if (suspended) return Promise.resolve(false);
    if (pending) return pending.result;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    const result = prove(controller.signal).catch(() => null).then(proof => {
      if (pending?.controller !== controller) return false;
      pending = null;
      if (controller.signal.aborted || !current(proof)) {
        update(certificate ? 'failed' : 'unprovisioned');
        return false;
      }
      grant = proof;
      expiryTimer = setTimeout(reset, grant.expiresAt - Date.now());
      update('verified');
      return true;
    }).finally(() => {
      clearTimeout(timer);
      controller.abort();
    });
    pending = { controller, result };
    update('checking');
    return result;
  }

  async function ready() {
    syncPreference();
    if (!required) return true;
    if (current(grant)) return true;
    if (grant) reset();
    if (state !== 'idle' && !pending) return false;
    const epoch = generation;
    const ok = await check();
    syncPreference();
    return Boolean(ok && epoch === generation && current(grant));
  }

  async function connectionFetch(resource, init) {
    syncPreference();
    if (!required) return transport(resource, init);
    const url = new URL(resource instanceof Request ? resource.url : resource, document.baseURI);
    if (!/^https?:$/.test(url.protocol) || !/\/(?:api|generated-images|uploads)(?:\/|$)/i.test(url.pathname)) {
      return transport(resource, init);
    }
    const scopedPath = url.pathname.slice(base.pathname.length);
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname) ||
        !/^(?:api|generated-images|uploads)(?:\/|$)/.test(scopedPath)) throw new Error('FIP scope');
    const request = new Request(resource, { ...init, redirect: 'error' });
    if (request.url !== url.href) throw new Error('FIP scope');
    if (request.signal.aborted) throw request.signal.reason;
    if (!await ready() || !current(grant)) throw new Error('FIP verification required');
    return transport(request);
  }

  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) syncPreference();
  });
  window.addEventListener('offline', reset);
  // The lazy gate registers after activity reporting. Capture first so its
  // pagehide flush cannot send or start a new check from the departing tab.
  window.addEventListener('pagehide', () => { suspended = true; reset(); }, { capture: true });
  window.addEventListener('pageshow', () => { suspended = false; syncPreference(); });
  return Object.freeze({
    fetch: connectionFetch,
    checkProvisioning,
    get provisioned() { return provisioned; },
    get required() { return required; },
    get state() { return state; },
    audience: base.href, ready, reset, setRequired,
    retry() { reset(); return check(); }
  });
};
