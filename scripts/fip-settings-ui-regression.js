'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium, webkit } = require('playwright');

const root = path.resolve(__dirname, '../public');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
let readiness = 'available';
const provisioning = {
  available: { signerReady: true, certificateValid: true, audienceReady: true },
  unprovisioned: { signerReady: false, certificateValid: false, audienceReady: false },
  missingSigner: { signerReady: false, certificateValid: true, audienceReady: true },
  invalidCertificate: { signerReady: true, certificateValid: false, audienceReady: true },
  audienceMismatch: { signerReady: true, certificateValid: true, audienceReady: false }
};
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/fip-trust.js') {
    response.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
    response.end(trust ? 'window.RaiFipTrust = { [new URL("./", location.href).href]: "fixture-only" };' : 'window.RaiFipTrust = {};');
    return;
  }
  if (url.pathname.endsWith('/api/identity/fip1/status')) {
    response.setHeader('Cache-Control', 'no-store');
    if (readiness === 'unavailable') { response.writeHead(503); response.end(); return; }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(provisioning[readiness]));
    return;
  }
  if (url.pathname.startsWith('/api/')) { response.writeHead(401); response.end('{}'); return; }
  const file = path.resolve(root, '.' + (url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)));
  if (!file.startsWith(root + path.sep)) { response.writeHead(404); response.end(); return; }
  response.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
  fs.createReadStream(file).on('error', () => { response.writeHead(404); response.end(); }).pipe(response);
});

let trust = false;
async function openSettings(page, trustedCertificate) {
  trust = trustedCertificate;
  await page.evaluate(async () => {
    setLanguage('en');
    await openSettings();
    switchSettingsSection('security');
  });
  await page.locator('#fipTest').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.getElementById('fipTest').disabled === false);
}

async function assertDisabled(page, expectedState, text) {
  assert.equal(await page.locator('#fipToggle').isDisabled(), true);
  assert.equal(await page.locator('#fipToggle').getAttribute('aria-checked'), 'false');
  assert.equal(await page.locator('#fipStatus').getAttribute('data-state'), expectedState);
  assert.match(await page.locator('#fipStatus').textContent(), text);
  assert.equal(await page.evaluate(() => RaiFipConnection.required), false);
}

async function assertProvisioningFlagBlocks(page, flag) {
  readiness = flag;
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.raiAuthState === 'anonymous');
  await openSettings(page, true);
  await assertDisabled(page, 'unprovisioned', /trusted site certificate/);
}

async function run(engine) {
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port + '/');
    await page.waitForFunction(() => typeof loadFeature === 'function' && document.documentElement.dataset.raiAuthState === 'anonymous');

    readiness = 'available';
    await openSettings(page, false);
    await assertDisabled(page, 'unprovisioned', /trusted site certificate/);

    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.raiAuthState === 'anonymous');
    readiness = 'unprovisioned';
    await openSettings(page, true);
    await assertDisabled(page, 'unprovisioned', /trusted site certificate/);

    readiness = 'available';
    await page.locator('#fipTest').click();
    await page.waitForFunction(() => document.getElementById('fipToggle').disabled === false);
    assert.equal(await page.locator('#fipToggle').isDisabled(), false);
    assert.equal(await page.locator('#fipToggle').getAttribute('aria-checked'), 'false');
    assert.equal(await page.evaluate(() => RaiFipConnection.required), false);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), 'rai.connection.fip1:/'), null,
      'availability probing does not enable FIP/1 or persist an opt-in');
    for (const readinessFlag of ['missingSigner', 'invalidCertificate', 'audienceMismatch']) {
      await assertProvisioningFlagBlocks(page, readinessFlag);
    }

    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.raiAuthState === 'anonymous');
    readiness = 'unavailable';
    await openSettings(page, true);
    await assertDisabled(page, 'unavailable', /Could not confirm FIP\/1 availability/);

    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.raiAuthState === 'anonymous');
    await page.evaluate(() => localStorage.setItem('rai.connection.fip1:/', '1'));
    trust = false;
    readiness = 'unprovisioned';
    await page.reload();
    await page.waitForFunction(() => document.getElementById('fipDialog').open);
    assert.equal(await page.locator('#fipToggle').isDisabled(), false,
      'an existing opt-in remains reversible when availability is lost');
    assert.equal(await page.locator('#fipToggle').getAttribute('aria-checked'), 'true');
    await page.evaluate(() => { window.confirm = () => true; });
    await page.locator('#fipExit').click();
    await page.waitForFunction(() => !document.getElementById('fipDialog').open);
    assert.equal(await page.evaluate(() => RaiFipConnection.required), false);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), 'rai.connection.fip1:/'), '0');
    await context.close();
  } finally {
    await browser.close();
  }
  console.log('FIP settings readiness PASS', engine === chromium ? 'Chromium' : 'WebKit',
    'unprovisioned trust/server, available opt-in, unavailable endpoint; no signing identity used');
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(chromium);
    await run(webkit);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
