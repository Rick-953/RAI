'use strict';
const assert = require('node:assert/strict');
const { createQrLoginStore } = require('../lib/qr-login');
let now = 1000000;
const store = createQrLoginStore({ now: () => now, maxEntries: 2 });
let session = store.create('Test browser');
assert.match(session.id, /^[A-Za-z0-9_-]{43}$/);
assert.notEqual(session.scanToken, session.ownerSecret);
assert.equal(session.rotateAfterMs, 3000);
assert.throws(() => store.poll(session.id, session.scanToken), /qr_not_found/);
const old = session.scanToken;
now += 3000;
assert.throws(() => store.claim(session.id, old, 1, 'session-a', 7), /qr_scan_expired/);
const rotated = store.poll(session.id, session.ownerSecret);
assert.notEqual(rotated.scanToken, old);
assert.throws(() => store.claim(session.id, old, 1, 'session-a', 7), /qr_scan_expired/);
const claim = store.claim(session.id, rotated.scanToken, 1, 'session-a', 7);
assert.equal(claim.code, session.code);
assert.equal(claim.ownerSecret, undefined);
assert.throws(() => store.claim(session.id, rotated.scanToken, 2, 'session-b', 7), /qr_scan_expired/);
assert.throws(() => store.consume(session.id, session.ownerSecret), /qr_not_approved/);
assert.throws(() => store.decide(session.id, claim.approvalSecret, 2, 'session-a', true), /qr_invalid_confirmation/);
assert.throws(() => store.decide(session.id, claim.approvalSecret, 1, 'session-b', true), /qr_invalid_confirmation/);
assert.throws(() => store.decide(session.id, 'wrong', 1, 'session-a', true), /qr_invalid_confirmation/);
store.decide(session.id, claim.approvalSecret, 1, 'session-a', true);
assert.deepEqual(store.consume(session.id, session.ownerSecret), { userId: 1, sessionId: 'session-a', sessionVersion: 7 });
assert.throws(() => store.consume(session.id, session.ownerSecret), /qr_expired/);
session = store.create('Test');
const denied = store.claim(session.id, session.scanToken, 1, 'a', 7);
store.decide(session.id, denied.approvalSecret, 1, 'a', false);
assert.throws(() => store.consume(session.id, session.ownerSecret), /qr_not_approved/);
store.cancel(session.id, session.ownerSecret);
assert.throws(() => store.poll(session.id, session.ownerSecret), /qr_expired/);
session = store.create('Expiry'); now += 120001;
assert.throws(() => store.poll(session.id, session.ownerSecret), /qr_expired/);
store.create('one');store.create('two');assert.throws(() => store.create('three'), /qr_busy/);
console.log('QR login regression PASS: rotation, expiry, owner isolation, explicit confirmation, session binding, replay, deny, cancel, bounded store');

async function cameraTimingAndRaces() {
  let clock = 1000000;
  const camera = createQrLoginStore({ now: () => clock });
  const create = () => camera.create('Browser', {}, 'rai.test');
  const start = qr => camera.startPasskey(qr.id, qr.scanToken, 'rai.test', 'browser', 'challenge');
  const verified = { userId: 5, sessionVersion: 3, credentialId: 1, twoFactorEnabled: 0, rpID: 'rai.test' };
  const oldFrame = create();
  for (let i = 0; i < 5; i++) {
    clock += 3000;
    camera.poll(oldFrame.id, oldFrame.ownerSecret);
  }
  clock += 2999;
  assert.throws(() => camera.claim(oldFrame.id, oldFrame.scanToken, 5, 'old', 3), /qr_scan_expired/);
  const phone = start(oldFrame);
  assert.equal(phone.expiresAt, clock + 90000);
  assert.throws(() => camera.decide(phone.id, phone.approvalSecret, 5, 'old', true), /qr_invalid_confirmation/);
  assert.throws(() => start(oldFrame), /qr_scan_expired/);
  const late = create();
  clock += 18000;
  assert.throws(() => start(late), /qr_scan_expired/);
  clock = phone.expiresAt;
  assert.throws(() => camera.retryPasskey(phone.id, phone.approvalSecret, 'browser', 'retry'), /qr_expired/);

  const last = create();
  clock += 119000;
  const frame = camera.poll(last.id, last.ownerSecret);
  assert.equal(frame.rotateAfterMs, 1000);
  const finalPhone = start(frame);
  clock += 89000;
  const proof = [last.id, finalPhone.approvalSecret, 'browser'];
  camera.retryPasskey(...proof, 'fresh');
  assert.equal(camera.poll(last.id, last.ownerSecret).expiresAt, finalPhone.expiresAt, 'retry cannot extend the deadline');
  await camera.verifyPasskey(...proof, challenge => {
    assert.equal(challenge, 'fresh');
    return verified;
  });
  assert.throws(() => camera.consume(last.id, last.ownerSecret, 'another.test'), /qr_origin_not_allowed/);
  assert.equal(camera.poll(last.id, last.ownerSecret).expiresAt, clock + 20000);
  clock += 20000;
  assert.throws(() => camera.consume(last.id, last.ownerSecret, 'rai.test'), /qr_expired/);

  for (const stage of ['assertion', 'totp']) {
    for (const action of ['deny', 'cancel', 'expire']) {
      const qr = create();
      const args = [qr.id, start(qr).approvalSecret, 'browser'];
      let finish;
      const delayed = () => new Promise(resolve => { finish = resolve; });
      if (stage === 'totp') await camera.verifyPasskey(...args, () => ({ ...verified, twoFactorEnabled: 1 }));
      const attempt = stage === 'totp' ? camera.verifyFactor(...args, delayed) : camera.verifyPasskey(...args, delayed);
      assert.throws(() => camera.retryPasskey(...args, 'replace'), /qr_invalid_stage/);
      if (action === 'deny') camera.denyPasskey(...args);
      if (action === 'cancel') camera.cancel(qr.id, qr.ownerSecret);
      if (action === 'expire') clock += 90000;
      finish(stage === 'totp' ? true : verified);
      await assert.rejects(attempt, /qr_expired|qr_invalid_confirmation/);
      assert.throws(() => camera.consume(qr.id, qr.ownerSecret, 'rai.test'), /qr_expired|qr_not_approved/);
    }
  }
  console.log('Camera QR PASS: bounded grace, distinct deadlines, strict legacy claim, cancellation/denial/expiry during both verification stages');
}
cameraTimingAndRaces().catch(error => { console.error(error); process.exitCode = 1; });
