// Test-only adapter for the published K=0 vector. The verifier has no signing API.
'use strict';
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createHash, randomFillSync } = require('node:crypto');
const assert = require('node:assert/strict');
const vector = require('./vector.json');
const certificate = Buffer.from(vector.certificate_hex, 'hex');
const reference = readFileSync(join(__dirname, '../reference/fip1-core.wasm'));
const sha256 = data => createHash('sha256').update(data).digest('hex');
assert.equal(sha256(reference), '2f721e2b04629bba550bd8f09faa4cb75ecd091c465f2efe021d8016d12ca873');

function signFixture(data, vectorMode = false) {
  if (vectorMode) assert.deepEqual(Buffer.from(data), Buffer.from(vector.data_utf8));
  let slot = 0;
  const deny = () => { throw new Error('Unexpected reference-library I/O'); };
  const { exports: core } = new WebAssembly.Instance(new WebAssembly.Module(reference), {
    env: {
      __syscall_openat(dir, path) {
        assert.equal(memory.toString('ascii', path, path + 13), '/dev/urandom\0');
        return 3;
      },
      __syscall_fcntl64: () => 0, __syscall_ioctl: () => -59, emscripten_resize_heap: () => 0
    },
    wasi_snapshot_preview1: {
      fd_close: () => 0, fd_seek: deny, fd_write: deny,
      fd_read(fd, iov, count, size) {
        assert.equal(fd, 3);
        // libc may split a 32-byte request across a destination and its read buffer.
        const source = Buffer.alloc(32);
        if (vectorMode) {
          // Core spec 04-vectors uses opt_rand = PK.seed in A, B, C, D order.
          assert.ok(slot < 4);
          const start = 136 + slot++ * 64;
          certificate.copy(source, 0, start, start + 32);
        } else randomFillSync(source);
        let total = 0;
        for (let index = 0; index < count; index++) {
          const address = memory.readUInt32LE(iov + index * 8);
          const length = Math.min(memory.readUInt32LE(iov + index * 8 + 4), source.length - total);
          source.copy(memory, address, total, total + length);
          total += length;
        }
        assert.equal(total, source.length);
        memory.writeUInt32LE(total, size);
        return 0;
      }
    }
  });
  core.__wasm_call_ctors();
  const memory = Buffer.from(core.memory.buffer);
  function put(data) {
    const ptr = core.malloc(data.length);
    assert.ok(ptr);
    memory.set(data, ptr);
    return ptr;
  }
  const out = core.malloc(4);
  assert.equal(core.fip1_certificate_import(put(certificate), certificate.length, out), 0);
  const cert = memory.readUInt32LE(out);
  assert.equal(core.fip1_identity_import_entropy(put(Buffer.alloc(35)), out), 0);
  const identity = memory.readUInt32LE(out);
  try {
    const packagePtr = core.malloc(119432);
    assert.equal(core.fip1_identity_sign(identity, cert, put(data), data.length, packagePtr, 119432, out), 0);
    assert.equal(memory.readUInt32LE(out), 119432);
    const proof = new Uint8Array(memory.subarray(packagePtr, packagePtr + 119432));
    if (vectorMode) assert.equal(sha256(proof), vector.active_package_sha256);
    return proof;
  } finally {
    core.fip1_identity_destroy(identity);
    core.fip1_certificate_destroy(cert);
    memory.fill(0);
  }
}

module.exports = { signFixture, reference, vector, certificate };
