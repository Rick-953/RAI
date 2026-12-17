'use strict';
// Each verification gets a dedicated worker and a single message. Its response
// policy allows WASM compilation without changing the app document policy.
importScripts('verify.js');
self.addEventListener('message', async event => {
  // Dedicated worker messages can have an empty origin.
  if (event.origin !== '' && event.origin !== self.location.origin) return self.postMessage(false);
  const { data } = event;
  const valid = await self.RAIFip1.verify({ ...data, enabled: true }, data.now);
  self.postMessage(valid === true);
}, { once: true });
