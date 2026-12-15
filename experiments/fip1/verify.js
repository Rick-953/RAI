// Public-data-only adapter for the official FIP/1 core WebAssembly build.
(function (root) {
  'use strict';

  const coreHash = '2f721e2b04629bba550bd8f09faa4cb75ecd091c465f2efe021d8016d12ca873';
  const coreSize = 90087;
  const signatureSize = 119432;
  const dataLimit = 1024 * 1024;

  function validAt(certificate, now) {
    if (!(certificate instanceof Uint8Array) || certificate.length < 410 || certificate.length > 922 ||
        !Number.isSafeInteger(now) || now < 0) return false;
    // FIP/1 §6.2. The core checks the certificate and its hash, the host enforces time.
    const fields = new DataView(certificate.buffer, certificate.byteOffset, certificate.byteLength);
    const seconds = BigInt(Math.floor(now / 1000));
    return fields.getBigUint64(392, true) <= seconds && seconds < fields.getBigUint64(400, true);
  }

  function denyIO() { throw new Error('FIP verification requires no I/O'); }

  async function verify(input, now = Date.now()) {
    try {
      const { enabled, reference, trustedCertificate, data, signature } = input;
      if (enabled !== true || !(reference instanceof Uint8Array) || reference.length !== coreSize ||
          !(signature instanceof Uint8Array) || signature.length !== signatureSize ||
          !(data instanceof Uint8Array) || !data.length || data.length > dataLimit ||
          !validAt(trustedCertificate, now)) return false;
      // Pin exactly the bytes instantiated, even if the caller later reuses its buffers.
      const wasm = new Uint8Array(reference);
      const cert = new Uint8Array(trustedCertificate);
      const message = new Uint8Array(data);
      const proof = new Uint8Array(signature);
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', wasm));
      if (Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') !== coreHash) return false;
      if (!validAt(cert, now)) return false;

      const { instance } = await WebAssembly.instantiate(wasm, {
        env: {
          __syscall_openat: denyIO, __syscall_fcntl64: denyIO, __syscall_ioctl: denyIO,
          emscripten_resize_heap: () => 0
        },
        wasi_snapshot_preview1: { fd_read: denyIO, fd_write: denyIO, fd_close: denyIO, fd_seek: denyIO }
      });
      const api = instance.exports;
      api.__wasm_call_ctors();
      const bytes = new Uint8Array(api.memory.buffer);
      const allocations = [];
      function put(value) {
        const address = api.malloc(value.length);
        if (!address) throw new Error('FIP allocation failed');
        allocations.push(address);
        bytes.set(value, address);
        return address;
      }
      let handle = 0;
      try {
        const output = put(new Uint8Array(4));
        if (api.fip1_certificate_import(put(cert), cert.length, output) !== 0) return false;
        handle = new DataView(bytes.buffer).getUint32(output, true);
        if (!handle) return false;
        const valid = put(new Uint8Array(1));
        // The public API can return FIP1_OK with valid=false. Require both outputs.
        const status = api.fip1_certificate_verify_signature(handle, put(message), message.length,
          put(proof), proof.length, valid);
        return status === 0 && bytes[valid] === 1;
      } finally {
        if (handle) api.fip1_certificate_destroy(handle);
        for (const address of allocations) api.free(address);
      }
    } catch (_) {
      return false;
    }
  }

  const api = Object.freeze({ verify, validAt, coreSize, signatureSize, dataLimit });
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RAIFip1 = api;
})(globalThis);
