'use strict';

const { createHash } = require('node:crypto');
const path = require('node:path');
const { validAt, signatureSize } = require('../experiments/fip1/verify');

const root = path.resolve(__dirname, '../experiments/fip1');
const testDigest = 'b0839c43d7219fbc3dc175423a57bd6a0dd289e74d976d10e3a4aad832285449';
const lifetime = 180000;

function parsePublicAudience(publicBaseUrl) {
  if (!publicBaseUrl) return null;
  let base;
  try { base = new URL(publicBaseUrl); } catch (_) { return null; }
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname);
  if (base.username || base.password || base.search || base.hash ||
      (base.protocol !== 'https:' && !(local && base.protocol === 'http:'))) return null;
  base.pathname = base.pathname.replace(/\/+$/, '') + '/';
  return { base, local };
}

// The deployment supplies an independent, bounded signer. Never sign caller-supplied bytes.
function registerFipConnection(app, { publicBaseUrl, now = Date.now }) {
  for (const asset of ['connection-worker.js', 'verify.js', 'reference/fip1-core.wasm', 'reference/LICENSE', 'reference/NOTICE']) {
    app.get('/_fip/' + asset, (req, res) => {
      if (asset === 'connection-worker.js') {
        res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'");
      }
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(asset, { root });
    });
  }

  app.get('/api/identity/fip1/status', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const signer = app.locals.fip1Signer;
    const audience = parsePublicAudience(publicBaseUrl);
    let certificateValid = false;
    if (signer?.certificate instanceof Uint8Array) {
      try { certificateValid = validAt(signer.certificate, now()); } catch (_) { }
    }
    res.type('application/json').send(JSON.stringify({
      signerReady: Boolean(signer && typeof signer.sign === 'function'),
      certificateValid,
      audienceReady: Boolean(audience && signer && signer.audience === audience.base.href)
    }));
  });

  let busy = false;
  app.post('/api/identity/fip1', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const signer = app.locals.fip1Signer;
    const audience = parsePublicAudience(publicBaseUrl);
    if (!audience || !signer || busy) return res.status(503).end();
    try {
      const { base, local } = audience;
      if (signer.audience !== base.href) return res.status(503).end();
      if (req.get('origin') !== base.origin || req.get('authorization') || req.get('cookie')) return res.status(403).end();
      const { nonce, issuedAt } = req.body || {};
      if (!req.is('application/json') || Object.keys(req.body || {}).length !== 2 ||
          typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce) ||
          !Number.isSafeInteger(issuedAt) || Math.abs(now() - issuedAt) > 30000) return res.status(400).end();
      const cert = new Uint8Array(signer.certificate);
      if (!validAt(cert, now())) return res.status(503).end();
      const digest = createHash('sha256').update(cert).digest('hex');
      if (digest === testDigest && !local) return res.status(503).end();
      const data = Buffer.from(JSON.stringify(['RAI-Web/connection/v1', base.href, digest, nonce, issuedAt, issuedAt + lifetime]));
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const timer = setTimeout(() => { controller.abort(); if (!res.headersSent) res.status(503).end(); }, 25000);
      busy = true;
      try {
        const signature = await signer.sign(data, controller.signal);
        if (controller.signal.aborted) return;
        if (signer !== app.locals.fip1Signer || !validAt(cert, now()) || now() >= issuedAt + lifetime ||
            !(signature instanceof Uint8Array) || signature.length !== signatureSize) return res.status(503).end();
        res.type('application/octet-stream').send(Buffer.from(signature));
      } finally {
        clearTimeout(timer);
        busy = false;
      }
    } catch (_) {
      if (!res.headersSent) res.status(503).end();
    }
  });
}

module.exports = { registerFipConnection };
