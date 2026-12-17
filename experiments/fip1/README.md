# RAI Web FIP/1 verification experiment

The isolated verifier accepts a raw public certificate, the original bytes and a detached active package. Success establishes possession of the four signing keys for those bytes. The host supplies the account binding and trust decision. The experimental C and D variants and the reference implementation still require independent review. [Core trust model](https://github.com/finalidentityplan/v1-core-spec/blob/HEAD/en/01-overview.md) · [Core byte formats](https://github.com/finalidentityplan/v1-core-spec/blob/HEAD/en/02-core.md)

## RAI Web connection check

Open **Settings → Security → Advanced protection mode**. The switch defaults to off. The main app loads FIP modules only for a saved requirement, the Security panel, or the test link. A compatible browser and server may independently negotiate hybrid TLS key exchange. The switch controls the additional FIP/1 check. **Test connection** tries a fresh proof. The fragment `#fip-check` opens the same test dialog at the deployment root. Opt-in takes effect for subsequent requests in this browser, including other tabs of that deployment. A failed check pauses new RAI requests and exposes Retry and a confirmed Turn off verification action, including during startup. Requests already sent may finish.

The Web client checks possession of a site signing identity. The local trust anchor is the Web build containing `public/fip-trust.js`. Provision it independently and protect the delivery of that build. A party able to replace the Web client can also replace this check. The proof covers a challenge for the named deployment. TLS and normal account authentication remain necessary. The gate covers the main Web app API transport, activity reporting, generated-file fetches, XHR upload start and SSO start. Static shell loads, the service worker's credentialless version probe, standalone documents and native clients have separate entry points.

### Protocol

1. Provision the exact canonical HTTPS deployment URL including its trailing slash in `public/fip-trust.js`, mapped to the base64 raw certificate. Each path, including `/beta/`, needs an explicit entry. The exported map is empty. Neither URL parameters nor the proof response supply trust.
2. The browser sends a cookie-free and bearer-free JSON `POST api/identity/fip1` containing only `nonce` (32 random bytes as 64 lowercase hexadecimal characters) and `issuedAt` (Unix milliseconds). The host matches the request Origin and signer audience to the configured public URL and allows 30 seconds of initial clock skew.
3. Both sides construct the compact UTF-8 JSON array below. `digest` is lowercase SHA-256 hex over the entire pinned raw certificate. `expiresAt` equals `issuedAt + 180000`.

```text
["RAI-Web/connection/v1", audience, digest, nonce, issuedAt, expiresAt]
```

4. The host returns the raw 119,432-byte active package with `Cache-Control: no-store`. A same-origin dedicated worker runs the pinned reference verifier. Its response policy permits WASM compilation. The main document keeps its existing policy. The host allows 25 seconds to sign and the browser allows 30 seconds for the complete check.
5. Concurrent requests share one check per tab. Success lives only in memory until the earlier of certificate expiry or the three-minute deadline. Authentication invalidation, offline, page exit, manual retest and preference changes clear that result. A new check uses a new nonce. An explicit disable cancels waiting operations. Failed requests need a fresh user action or their existing app retry path.

### Provisioning and local QA

`server.js` registers `lib/fip-connection.js` with `PUBLIC_BASE_URL`. The host must provide `app.locals.fip1Signer` with an exact canonical `audience`, a raw `certificate` as `Uint8Array`, and asynchronous `sign(data, signal)` returning a `Uint8Array`. Removing the signer revokes further issuance. The handler allows one signing job at a time per process and rejects a result if the signer changed. An absent provider returns HTTP 503. Production use needs independently reviewed provisioning, key isolation, rotation, admission limits and signing capacity. The public K=0 test certificate is restricted to loopback.

Run `node --test experiments/fip1/test/connection.js` with the engine paths below. The test drives the actual page and registered route handlers through Playwright interception. It intercepts `http://127.0.0.1:43171/#fip-check` for unprovisioned recovery and `http://127.0.0.1:43171/beta/` for the provisioned test page. These addresses exist inside the fixture only. The fixture supplies the loopback pin and a worker using the published test identity. The host serves only the verifier, worker, pinned WASM and upstream notices from the experiment directory.

## Offline test

Open `index.html` directly. Choose `reference/fip1-core.wasm`, a separately trusted test certificate, the exact file and its signature package, in that order. The public K=0 fixture is valid from 2026-01-01 UTC until 2027-01-01 UTC, with the upper bound excluded. Its public test identity is reproducible by anyone. The browser page evaluates detached file evidence locally. RAI account decisions belong to the trusted host.

Run `node --test experiments/fip1/test/regression.js` at the export root with Node 24. Tests use the public K=0 identity and a fixed clock within the vector validity interval. Set `FIP_TEST_BROWSER=1` to add Playwright Chromium and WebKit. `FIP_CHROMIUM` and `FIP_WEBKIT` optionally select installed engine paths. Playwright intercepts all HTTP traffic with local test files. Only the tests invoke signing.

## Separate offline account proof contract

`createIdentityCheck` in `identity-check.js` defaults to disabled. Construct one instance per authenticated session in the trusted host. Pass `enabled: true`, a canonical HTTPS `audience` including the deployment path and its trailing slash, and a synchronous `getContext` callback. The callback reads current trusted state and returns `null` after logout, revocation or deactivation. Otherwise it returns the following fields.

- `audience` is the host-configured Web base URL, including the beta path where applicable.
- `accountId` is the authenticated positive numeric RAI user ID.
- `sessionBinding` is an opaque, non-bearer generation ID of 16–128 ASCII letters, digits, underscores or hyphens. Rotate it when the authenticated session changes.
- `trustedCertificate` is the previously registered raw certificate as a `Uint8Array`. Registration requires independent confirmation. H and certificate metadata serve as untrusted data.

`issue()` supersedes earlier requests and returns `{id, data, expiresAt}` or `null`. The external test signer signs the exact `data` bytes using the FIP/1 active-signature API. The RAI application framing is a compact UTF-8 JSON array in this order.

```text
["RAI-Web/identity-proof/v1", audience, accountId, sessionDigest, certificateDigest, id, issuedAt, expiresAt]
```

`id` contains 32 random bytes in unpadded base64url. Both digests use SHA-256 in unpadded base64url. The session digest covers UTF-8 `JSON.stringify([id, sessionBinding])`. The certificate digest covers the entire raw registered certificate because FIP/1 package H is outside the signed message. Times use Unix milliseconds. The lifetime ends at the earlier of 180 seconds or the end of certificate validity.

`await finish(id, signature)` accepts exactly 119,432 raw bytes as a `Uint8Array`. Require strict `true`. The host consumes the request synchronously, checks scope, verifies the four signatures in a bounded worker, then rechecks scope and validity. `cancel()` invalidates pending and in-flight results. Timeouts, missing dependencies, invalid input and a busy pool fail closed. Each process permits two concurrent verification workers and a five-second worker deadline.

## Dependency provenance

The unmodified 90,087-byte WebAssembly module comes from the official browser demo of the C core reference library. The adapter checks SHA-256 `2f721e2b04629bba550bd8f09faa4cb75ecd091c465f2efe021d8016d12ca873` before instantiation. `reference/LICENSE` and `reference/NOTICE` reproduce upstream Apache 2.0 materials. The upstream binary was tested as published. [Project](https://finalidentityplan.org/) · [Browser bindings](https://demo.finalidentityplan.org/fip1.js) · [WebAssembly](https://demo.finalidentityplan.org/wasm/fip1-core.wasm) · [Reference implementation](https://github.com/finalidentityplan/v1-core-reference-implementation)

`test/vector.json` selects public certificate, timing, message and digest fields from the normative vector, copyright 2026 Final Identity Plan contributors, CC BY 4.0. The original JSON SHA-256 is `17ee853b1ddc13d9f15426ad4118087f0408fff907eb268a7cb99e2442915182`. The test adapter supplies the specified deterministic PK.seed values for the reference vector, then uses fresh randomness for the RAI challenge. [Normative vector](https://github.com/finalidentityplan/v1-core-spec/blob/HEAD/vectors/fip1-vectors.json) · [Vector procedure](https://github.com/finalidentityplan/v1-core-spec/blob/HEAD/en/04-vectors.md) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
