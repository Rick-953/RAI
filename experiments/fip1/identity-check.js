// Host-side experiment. One instance per authenticated session, owned by its host.
'use strict';
const { createHash, randomBytes } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { signatureSize, validAt } = require('./verify');

const lifetime = 180000;
const maxWorkers = 2;
let workers = 0;
const digest = bytes => createHash('sha256').update(bytes).digest('base64url');

function verifyOnce(data, signature, certificate, now) {
  if (workers >= maxWorkers) return false;
  const job = new Worker(require.resolve('./verify-worker'), {
    workerData: { data, signature, certificate, now }, env: {}, execArgv: []
  });
  workers++;
  return new Promise(resolve => {
    let verified = false;
    let failed = false;
    const timer = setTimeout(() => {
      failed = true;
      job.terminate().catch(() => {});
    }, 5000);
    job.once('message', result => {
      verified = result === true;
    });
    job.once('error', () => { failed = true; });
    job.once('exit', code => {
      workers--;
      clearTimeout(timer);
      resolve(code === 0 && !failed && verified);
    });
  });
}

// A trusted host supplies current account, non-bearer session binding and the
// registered raw certificate. Removal/revocation returns null. Never use POST
// fields, certificate metadata or package H as the source of this binding.
function createIdentityCheck({ enabled = false, audience, getContext } = {}) {
  let pending = null;
  let generation = 0;
  function cancel() {
    pending = null;
    generation++;
  }

  function snapshot(nonce, now) {
    if (enabled !== true || typeof audience !== 'string' || audience.length > 512) return null;
    const url = new URL(audience);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        url.href !== audience || !/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(url.pathname)) return null;
    const context = getContext();
    if (!context || context.audience !== audience || !Number.isSafeInteger(context.accountId) || context.accountId <= 0 ||
        typeof context.sessionBinding !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(context.sessionBinding) ||
        !validAt(context.trustedCertificate, now)) return null;
    const certificate = new Uint8Array(context.trustedCertificate);
    const session = digest(JSON.stringify([nonce, context.sessionBinding]));
    return { certificate, accountId: context.accountId, session, pin: digest(certificate) };
  }

  function issue() {
    cancel();
    try {
      const issuedAt = Date.now();
      const id = randomBytes(32).toString('base64url');
      const principal = snapshot(id, issuedAt);
      if (!principal) return null;
      const end = new DataView(principal.certificate.buffer).getBigUint64(400, true);
      const expiresAt = Math.min(issuedAt + lifetime, Number(end * 1000n));
      const data = Buffer.from(JSON.stringify(['RAI-Web/identity-proof/v1', audience, principal.accountId,
        principal.session, principal.pin, id, issuedAt, expiresAt]), 'utf8');
      pending = { id, data, principal, generation, issuedAt, expiresAt, started: performance.now() };
      return { id, data: new Uint8Array(data), expiresAt };
    } catch (_) {
      return null;
    }
  }

  function current(challenge, now) {
    if (challenge.generation !== generation || now < challenge.issuedAt || now >= challenge.expiresAt ||
        performance.now() - challenge.started >= lifetime) return false;
    const active = snapshot(challenge.id, now);
    return !!active && active.accountId === challenge.principal.accountId &&
      active.session === challenge.principal.session && active.pin === challenge.principal.pin;
  }

  async function finish(id, signature) {
    const challenge = pending;
    if (!challenge || challenge.id !== id) return false;
    // Claim before the first await. Every matched attempt consumes the challenge.
    pending = null;
    try {
      const now = Date.now();
      if (!(signature instanceof Uint8Array) || signature.length !== signatureSize || !current(challenge, now)) return false;
      const verified = await verifyOnce(challenge.data, new Uint8Array(signature), challenge.principal.certificate, now);
      return verified === true && current(challenge, Date.now());
    } catch (_) {
      return false;
    }
  }

  return Object.freeze({ issue, finish, cancel });
}

module.exports = { createIdentityCheck };
