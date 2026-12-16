'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createIdentityCheck } = require('../identity-check');
const { verify, signatureSize, dataLimit } = require('../verify');
const { vector, signFixture, reference, certificate } = require('./sign-fixture');
const start = vector.not_before * 1000;
const end = vector.not_after * 1000;

function changed(bytes, offset) {
  const copy = new Uint8Array(bytes);
  copy[offset] ^= 1;
  return copy;
}

test('Published FIP/1 K=0 vector and strict failure cases', async () => {
  const data = Buffer.from(vector.data_utf8);
  const signature = signFixture(data, true);
  const input = { enabled: true, trustedCertificate: certificate, reference, data, signature };
  console.time('Verify four signatures');
  assert.equal(await verify(input, start), true);
  console.timeEnd('Verify four signatures');
  assert.equal(await verify(null), false);
  assert.equal(await verify(input, end - 1), true);
  assert.equal(await verify(input, end), false);
  assert.equal(await verify(input, start - 1), false);
  for (const offset of [0, 8, 136, 264, 264 + 29792, 264 + 2 * 29792, 264 + 3 * 29792, signatureSize - 1]) {
    assert.equal(await verify({ ...input, signature: changed(signature, offset) }, start), false, `package byte ${offset}`);
  }
  for (const option of [
    { enabled: false }, { enabled: 'true' }, { reference: null }, { reference: changed(reference, 0) },
    { signature: signature.subarray(0, -1) }, { signature: new Uint8Array(signatureSize + 1) },
    { data: changed(data, 0) }, { data: new Uint8Array(dataLimit + 1) }, { data: null },
    { trustedCertificate: null }, { trustedCertificate: certificate.subarray(1) },
    ...[0, 8, 136, 408, certificate.length - 1].map(offset => ({ trustedCertificate: changed(certificate, offset) }))
  ]) assert.equal(await verify({ ...input, ...option }, start), false);
  if (process.env.FIP_TEST_BROWSER === '1') await require('./browser')(input, start);
});

test('Offline test identity and an application challenge', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start + 3600000 });
  const audience = 'https://rai.example/beta/';
  const fixture = { audience, accountId: 7, sessionBinding: 'test-generation-01', trustedCertificate: certificate };
  const options = { audience, getContext: () => fixture };
  assert.equal(createIdentityCheck(options).issue(), null);
  const check = createIdentityCheck({ ...options, enabled: true });
  assert.equal(createIdentityCheck({ ...options, enabled: true, audience: 'https://rai.example/' }).issue(), null);
  assert.equal(createIdentityCheck({ ...options, enabled: true, getContext: () => null }).issue(), null);
  const request = check.issue();
  const wire = Buffer.from(request.data).toString('utf8');
  const fields = JSON.parse(wire);
  assert.deepEqual(fields.slice(0, 3), ['RAI-Web/identity-proof/v1', audience, 7]);
  assert.equal(fields[5], request.id);
  assert.equal(wire.includes(fixture.sessionBinding), false);
  assert.equal(request.expiresAt - Date.now(), 180000);
  const signed = signFixture(request.data);
  request.data.fill(0);
  const first = check.finish(request.id, signed);
  const duplicate = check.finish(request.id, signed);
  assert.deepEqual(await Promise.all([first, duplicate]), [true, false]);
  const next = check.issue();
  assert.notEqual(next.id, request.id);
  check.cancel();
  assert.equal(await check.finish(next.id, signed), false);
  const inProgress = check.issue();
  const fresh = signFixture(inProgress.data);
  const result = check.finish(inProgress.id, fresh);
  fixture.sessionBinding = 'test-generation-02';
  assert.equal(await result, false, 'discard a completed result after the scope changes');
  t.mock.timers.setTime(end - 1500);
  assert.equal(check.issue().expiresAt, end);
  t.mock.timers.tick(1500);
  assert.equal(check.issue(), null);
});
