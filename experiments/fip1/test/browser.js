'use strict';
const { chromium, webkit } = require('playwright');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { readFileSync } = require('node:fs');
const { pathToFileURL } = require('node:url');
const folder = join(__dirname, '..');

module.exports = async function checkBrowser(input, start) {
  for (const engine of [chromium, webkit]) {
    const executablePath = process.env['FIP_' + engine.name().toUpperCase()];
    const browser = await engine.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
      page.setDefaultTimeout(5000);
      const origin = 'https://rai.example';
      const unexpected = [];
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.protocol === 'file:') return route.continue();
        const name = url.pathname.slice(1);
        if (url.origin !== origin || !['index.html','lab.css','verify.js','lab.js'].includes(name)) {
          unexpected.push(url.origin);
          return route.abort();
        }
        const headers = { 'Content-Security-Policy': "default-src 'self'; script-src 'self'" };
        const contentType = name.endsWith('html') ? 'text/html' : name.endsWith('js') ? 'text/javascript' : 'text/css';
        return route.fulfill({ headers, contentType, body: readFileSync(join(folder, name)) });
      });
      await page.clock.setFixedTime(new Date(start + 3600000));
      const button = page.getByRole('button', { name: 'Verify signature' });
      const upload = (id, bytes) => page.locator('#' + id).setInputFiles({
        name: id === 'core' ? 'fip1-core.wasm' : id + '.bin', mimeType: 'application/octet-stream', buffer: Buffer.from(bytes)
      });
      const select = async () => {
        assert.ok(await button.isDisabled());
        await upload('core', input.reference);
        await upload('certificate', input.trustedCertificate);
        await upload('data', input.data);
        await upload('proof', input.signature);
      };
      const check = async result => {
        await button.click();
        await page.locator(`output[data-result="${result}"]`).waitFor();
      };
      await page.goto(pathToFileURL(join(folder, 'index.html')).href);
      await select();
      await check('verified');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await upload('data', Buffer.from('different test file'));
      assert.equal(await page.locator('output').getAttribute('data-result'), 'idle');
      await check('rejected');
      await upload('data', input.data);
      await upload('core', Buffer.alloc(input.reference.length));
      await check('rejected');
      await page.goto(origin + '/index.html');
      await select();
      await check('rejected');
      assert.deepEqual(unexpected, []);
      console.log('PASS', engine.name(), 'offline file, 390px, changed data, binary pin, restrictive CSP');
    } finally { await browser.close(); }
  }
};
