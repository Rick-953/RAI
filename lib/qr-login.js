'use strict';
const crypto = require('crypto');
const random = () => crypto.randomBytes(32).toString('base64url');
const digest = value => crypto.createHash('sha256').update(value).digest();
const equal = (a, b) => typeof b === 'string' && b.length === 43 && crypto.timingSafeEqual(digest(a), digest(b));
const ROTATION_MS = 3000;
const CAMERA_GRACE_MS = 15000;
const CAMERA_AUTH_MS = 90000;
const GRANT_MS = 20000;

class QrError extends Error {
  constructor(code, statusCode = 400) {
    super(code);
    this.code = code;
    this.statusCode = statusCode;
  }
}

// Called in the transaction that consumes a TOTP or creates the target session.
async function getQrPasskeyAccount(tx, grant) {
  const user = await tx.get(
    `SELECT u.id, u.two_factor_secret FROM users u
     JOIN webauthn_credentials c ON c.user_id = u.id
     WHERE u.id = ? AND u.session_version = ? AND u.email_verified = 1
       AND COALESCE(u.two_factor_enabled, 0) = ? AND c.id = ? AND c.rp_id = ? AND c.enabled = 1`,
    [grant.userId, grant.sessionVersion, grant.twoFactorEnabled, grant.credentialId, grant.rpID]
  );
  if (!user) throw new QrError('qr_approval_revoked', 403);
  return user;
}

// The invitation, phone proof and owner secret are separate capabilities. Only
// the owner can consume a grant, and no phone response contains a login token.
function createQrLoginStore({ now = Date.now, maxEntries = 1000 } = {}) {
  const entries = new Map();
  function prune() {
    for (const [id, r] of entries) if (r.expiresAt <= now()) entries.delete(id);
  }
  function get(id) {
    prune();
    const r = entries.get(id);
    if (!r) throw new QrError('qr_expired', 410);
    return r;
  }
  function owned(id, secret) {
    const r = get(id);
    if (!equal(r.owner, secret)) throw new QrError('qr_not_found', 404);
    return r;
  }
  function view(r) {
    const time = now();
    if (r.status === 'pending' && time >= r.qrExpiresAt) {
      // Keep only a bounded history of camera digests. Legacy /claim still
      // accepts exactly the frame that is currently on screen.
      r.frames = r.frames.filter(frame => time < frame.until);
      r.scan = random();
      r.qrExpiresAt = Math.min(r.expiresAt, time + ROTATION_MS);
      r.frames.push({ hash: digest(r.scan), until: r.qrExpiresAt + CAMERA_GRACE_MS });
    }
    return { id: r.id, status: r.status, code: r.code, expiresAt: r.expiresAt,
      scanToken: r.status === 'pending' ? r.scan : undefined, qrExpiresAt: r.qrExpiresAt,
      rotateAfterMs: Math.max(0, r.qrExpiresAt - time), device: r.device };
  }
  function claim(r, expiresAt) {
    r.status = 'scanned';
    r.approval = random();
    r.scan = '';
    r.frames = [];
    r.qrExpiresAt = 0;
    r.expiresAt = expiresAt;
    return { id: r.id, code: r.code, device: r.device, ip: r.ip, location: r.location,
      locationApproximate: true, approvalSecret: r.approval, expiresAt: r.expiresAt, expiresInMs: r.expiresAt - now() };
  }
  function decide(r, approve) {
    r.status = approve === true ? 'approved' : 'denied';
    r.approval = '';
    r.camera = null;
    return { status: r.status };
  }
  function cameraClaim(id, proof, binding) {
    const r = get(id);
    if (r.status !== 'scanned' || !r.camera || !equal(r.approval, proof) || r.camera.binding !== binding) {
      throw new QrError('qr_invalid_confirmation', 403);
    }
    return r;
  }
  function approvePasskey(r) {
    r.expiresAt = now() + GRANT_MS;
    return decide(r, true);
  }
  return {
    create(device, network = {}, host = '') {
      prune();
      if (entries.size >= maxEntries) throw new QrError('qr_busy', 429);
      const r = { id: random(), owner: random(), scan: '', frames: [], qrExpiresAt: 0, expiresAt: now() + 120000,
        status: 'pending', code: String(crypto.randomInt(100000, 1000000)), device, host,
        ip: String(network.ip || '').slice(0, 64), location: String(network.location || '无法确定位置').slice(0, 240) };
      entries.set(r.id, r);
      return { ...view(r), ownerSecret: r.owner };
    },
    poll(id, secret) { return view(owned(id, secret)); },
    claim(id, scanToken, userId, sessionId, sessionVersion) {
      const r = get(id);
      if (r.status !== 'pending' || now() >= r.qrExpiresAt || !equal(r.scan, scanToken)) throw new QrError('qr_scan_expired', 410);
      r.session = { userId, sessionId, sessionVersion };
      return claim(r, Math.min(r.expiresAt, now() + 60000));
    },
    decide(id, proof, userId, sessionId, approve) {
      const r = get(id);
      if (r.status !== 'scanned' || !r.session || r.session.userId !== userId || r.session.sessionId !== sessionId || !equal(r.approval, proof)) {
        throw new QrError('qr_invalid_confirmation', 403);
      }
      return decide(r, approve);
    },
    startPasskey(id, scanToken, host, binding, challenge, selectedUserId) {
      const r = get(id);
      const time = now();
      const hash = typeof scanToken === 'string' && scanToken.length === 43 && digest(scanToken);
      if (r.status !== 'pending' || r.host !== host || !hash ||
          !r.frames.some(frame => time < frame.until && crypto.timingSafeEqual(frame.hash, hash))) {
        throw new QrError('qr_scan_expired', 410);
      }
      r.camera = { binding, challenge, selectedUserId, busy: false, attempts: 0 };
      return claim(r, time + CAMERA_AUTH_MS);
    },
    retryPasskey(id, proof, binding, challenge) {
      const r = cameraClaim(id, proof, binding);
      if (r.camera.busy || r.passkey) throw new QrError('qr_invalid_stage', 409);
      r.camera.challenge = challenge;
      return { expiresAt: r.expiresAt };
    },
    async verifyPasskey(id, proof, binding, verify) {
      const r = cameraClaim(id, proof, binding);
      const camera = r.camera;
      if (!camera.challenge || camera.busy || r.passkey) throw new QrError('qr_invalid_stage', 409);
      const challenge = camera.challenge;
      // Reserve synchronously before crypto/SQLite, even for a bad assertion.
      camera.challenge = null;
      camera.busy = true;
      try {
        const grant = await verify(challenge);
        cameraClaim(id, proof, binding); // Cancellation, denial or expiry wins during verification.
        if (camera.selectedUserId !== undefined && camera.selectedUserId !== grant.userId) {
          throw new QrError('qr_account_mismatch', 401);
        }
        r.passkey = grant;
        if (grant.twoFactorEnabled) return { requiresTwoFactor: true, expiresAt: r.expiresAt };
        return approvePasskey(r);
      } finally {
        camera.busy = false;
      }
    },
    async verifyFactor(id, proof, binding, verify) {
      const r = cameraClaim(id, proof, binding);
      const camera = r.camera;
      if (!r.passkey?.twoFactorEnabled || camera.busy) throw new QrError('qr_invalid_stage', 409);
      camera.busy = true;
      try {
        const valid = await verify(r.passkey);
        cameraClaim(id, proof, binding);
        if (valid) return approvePasskey(r);
        if (++camera.attempts >= 5) return decide(r, false);
        throw new QrError('qr_factor_invalid', 401);
      } finally {
        camera.busy = false;
      }
    },
    denyPasskey(id, proof, binding) {
      return decide(cameraClaim(id, proof, binding), false);
    },
    consume(id, secret, host = '') {
      const r = owned(id, secret);
      if (r.status !== 'approved') throw new QrError('qr_not_approved', 409);
      if (r.passkey && r.host !== host) throw new QrError('qr_origin_not_allowed', 403);
      entries.delete(r.id);
      if (r.passkey) return { userId: r.passkey.userId, passkey: { ...r.passkey, expiresAt: r.expiresAt } };
      return r.session;
    },
    cancel(id, secret) { owned(id, secret); entries.delete(id); }
  };
}
module.exports = { createQrLoginStore, getQrPasskeyAccount, QrError };
