'use strict';

const raiOnboardingPng = 'images/onboarding-saturn.png';
const raiOnboardingWebp = 'images/onboarding-saturn.webp';
const raiOnboardingImage = (async () => {
  try {
    // Decode a 2 × 2 lossless WebP locally with the same probe in the page and worker.
    const pixels = Uint8Array.from(atob('UklGRkAAAABXRUJQVlA4TDMAAAAvAUAAEB9AJEDSQZP/T7pGSEBMcdlQ0QCBADGgw3+XCUICorptnUlqlPlOOAs3YIjofwgA'), char => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([pixels], { type: 'image/webp' }));
    bitmap.close();
    return raiOnboardingWebp;
  } catch {
    return raiOnboardingPng;
  }
})();

if (typeof document !== 'undefined') {
  raiOnboardingImage.then(async path => {
    // A first visit can show the guide while the worker is downloading this image.
    if (!navigator.serviceWorker?.controller) {
      const registration = await globalThis.raiServiceWorkerRegistration;
      const worker = registration?.installing || registration?.waiting || registration?.active;
      if (worker) {
        await new Promise(resolve => {
          const settle = () => {
            if (worker.state !== 'activated' && worker.state !== 'redundant') return;
            worker.removeEventListener('statechange', settle);
            resolve();
          };
          worker.addEventListener('statechange', settle);
          settle();
        });
      }
    }
    let url = new URL(path, document.baseURI).href;
    if (navigator.serviceWorker?.controller) {
      // The page and worker can expose different image APIs. Use the cached format.
      const otherPath = path === raiOnboardingWebp ? raiOnboardingPng : raiOnboardingWebp;
      for (const cachedPath of [path, otherPath]) {
        const cachedUrl = new URL(cachedPath, document.baseURI).href;
        if (await globalThis.caches?.match(cachedUrl).catch(() => null)) {
          url = cachedUrl;
          break;
        }
      }
    }
    document.documentElement.style.setProperty('--rai-onboarding-image', `url("${url}")`);
  });
}
