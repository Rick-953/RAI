'use strict';
// Each verification gets a dedicated worker and a single message. Its response
// policy allows WASM compilation without changing the app document policy.
importScripts('verify.js');
self.addEventListener('message', async ({ data }) => {
  const valid = await self.RAIFip1.verify({ ...data, enabled: true }, data.now);
  self.postMessage(valid === true);
}, { once: true });
