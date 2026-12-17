'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const playwright = require('playwright');

const engine = process.env.RAI_BROWSER_ENGINE || 'chromium';
const artifacts = process.env.RAI_LOGIN_UI_ARTIFACTS;
const sampleEmail = ['Review+UI', 'example.uk'].join('@');
const otherEmail = ['other', 'example.test'].join('@');
const factorToken = attempt => 'offline-factor-' + attempt;
const dummyPassword = 'offline-fixture-only';

async function openLogin(browser, base, mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 320, height: 780 } : { width: 1440, height: 900 },
    locale: 'en-US', hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block', reducedMotion: 'reduce'
  });
  const page = await context.newPage();
  const errors = [];
  const authCalls = [];
  let optionsRequests = 0;
  let emailCodeResponseGate;
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: class {} });
    let attempts = 0;
    window.fixturePasswordOffers = 0;
    window.PasswordCredential = class {};
    Object.defineProperty(navigator, 'credentials', { configurable: true, value: {
      async store() { window.fixturePasswordOffers++; },
      async get() {
        if (++attempts === 1) throw new DOMException('Fixture cancelled', 'NotAllowedError');
        const bytes = new Uint8Array([1, 2, 3]).buffer;
        return { id: 'fixture-key', type: 'public-key', rawId: bytes, response: {
          clientDataJSON: bytes, authenticatorData: bytes, signature: bytes, userHandle: bytes
        } };
      }
    } });
  });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== base) return route.abort();
    const endpoint = url.pathname.replace(/^\/beta/, '');
    if (!endpoint.startsWith('/api/')) return route.continue();
    if (endpoint === '/api/auth/refresh') return route.fulfill({ status: 401, json: { success: false } });
    if (endpoint === '/api/auth/ztx6d/status' && request.method() === 'GET') return route.fulfill({ json: { enabled: false } });
    if (endpoint.startsWith('/api/auth/')) authCalls.push({ method: request.method(), endpoint, data: request.postDataJSON() });
    switch (endpoint) {
      case '/api/auth/login':
        return route.fulfill({ status: 401, json: { success: false, error: '邮箱或密码错误' } });
      case '/api/auth/passkeys/authentication/options':
        optionsRequests++;
        return route.fulfill({ json: { success: true, options: { challenge: 'AQID', userVerification: 'required' }, rpId: url.hostname } });
      case '/api/auth/passkeys/authentication/verify':
        return route.fulfill({ json: { success: true, requiresTwoFactor: true, twoFactorToken: factorToken(optionsRequests) } });
      case '/api/auth/login/2fa':
        if (optionsRequests === 3) return route.fulfill({ json: { success: true, token: 'offline-session' } });
        return route.fulfill({ status: 401, json: { success: false, error: 'Authenticator 验证码无效' } });
      case '/api/auth/login/email-code/request':
        await emailCodeResponseGate;
        return route.fulfill({ json: { success: true } });
      case '/api/auth/qr/create':
        return route.fulfill({ status: 503, json: { success: false } });
      default:
        return route.fulfill({ json: { success: false, models: [], announcements: [], sessions: [], data: [] } });
    }
  });
  await page.goto(base + (mobile ? '/beta/' : '/'));
  await page.locator('#authContainer.active').waitFor({ state: 'visible' });
  return { context, page, errors, authCalls, holdEmailCode: gate => { emailCodeResponseGate = gate; } };
}

async function checkNarrowRecoveryRow(page, qrName, passkeyName) {
  const row = page.locator('.auth-alternative-row');
  assert.equal(await row.getByRole('button', { name: qrName, exact: true }).getAttribute('id'), 'qrLoginButton');
  assert.equal(await row.getByRole('button', { name: passkeyName, exact: true }).getAttribute('id'), 'authPasskeyBtn');
  const geometry = await row.evaluate(element => {
    const buttons = [...element.querySelectorAll('button')];
    const [qr, passkey] = buttons.map(button => button.getBoundingClientRect());
    const rowRect = element.getBoundingClientRect();
    return {
      sideBySide: Math.abs(qr.top - passkey.top) <= 1 && Math.abs(qr.width - passkey.width) <= 1
        && qr.right < passkey.left && qr.left >= rowRect.left && passkey.right <= rowRect.right,
      touchTargets: buttons.every(button => {
        const { width, height } = button.getBoundingClientRect();
        return width >= 44 && height >= 44 && !button.disabled;
      }),
      readable: buttons.every(button => {
        const bounds = button.getBoundingClientRect();
        const style = getComputedStyle(button);
        const range = document.createRange();
        range.selectNodeContents(button);
        const lines = [...range.getClientRects()];
        return parseFloat(style.fontSize) >= 14 && lines.length > 0 && lines.every(line =>
          line.left >= bounds.left && line.right <= bounds.right
          && line.top >= bounds.top && line.bottom <= bounds.bottom);
      })
    };
  });
  assert.deepEqual(geometry, { sideBySide: true, touchTargets: true, readable: true },
    '320px recovery row: balanced columns, touch targets, and unclipped labels');
}

async function checkLogin(browser, base, mobile) {
  const { context, page, errors, authCalls, holdEmailCode } = await openLogin(browser, base, mobile);
  const email = page.getByRole('textbox', { name: 'Email', exact: true });
  const label = page.locator('#authEmailLabel');
  const password = page.locator('#authPassword');
  const submit = page.locator('#authSubmitBtn');
  const passkey = page.locator('#authPasskeyBtn');
  const qr = page.locator('#qrLoginButton');
  const error = page.locator('#authError');
  const secondFactor = page.locator('#authTwoFactorCode');
  const activateRecovery = button => mobile ? button.tap() : button.click();
  const screenshot = async stage => {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'the login stage fits the viewport');
    if (artifacts) await page.screenshot({ path: path.join(artifacts, [engine, mobile ? 'mobile' : 'desktop', stage].join('-') + '.png') });
  };
  try {
    assert.equal(await email.inputValue(), '', 'the email field starts blank and is named for assistive technology');
    assert.equal(await email.getAttribute('placeholder'), 'Enter your email');
    assert.equal(await email.getAttribute('autocomplete'), 'username');
    assert.match(await label.getAttribute('class'), /\bsr-only\b/);
    assert.equal(await password.isVisible(), false);
    assert.equal(await submit.isVisible(), false);
    assert.ok(await passkey.isVisible() && await qr.isVisible());
    if (mobile) {
      await page.locator('[data-lang="zh-CN"]').click();
      assert.equal(await page.locator('#authEmail').getAttribute('placeholder'), '输入邮箱');
      await checkNarrowRecoveryRow(page, '扫码登录', '通行密钥登录');
      await page.locator('[data-lang="zh-TW"]').click();
      assert.equal(await page.locator('#authEmail').getAttribute('placeholder'), '輸入電子郵件');
      await checkNarrowRecoveryRow(page, '掃碼登入', '通行密鑰登入');
      await page.locator('[data-lang="en"]').click();
      await checkNarrowRecoveryRow(page, 'Scan QR code', 'Passkey login');
    }
    await screenshot('email');

    await email.fill('draft@example');
    await email.press('Enter');
    assert.equal(await email.getAttribute('aria-invalid'), 'true');
    assert.equal(await password.isVisible(), false);
    assert.equal(await submit.isVisible(), false);
    await email.fill('invalid..domain@example..uk');
    assert.equal(await password.isVisible(), false, 'browser validity rejects a malformed domain');
    await email.fill('');
    await page.keyboard.insertText(sampleEmail);
    await password.waitFor({ state: 'visible' });
    assert.equal(await email.inputValue(), sampleEmail, 'preserve casing, plus and two-character TLD');
    assert.doesNotMatch(await label.getAttribute('class'), /\bsr-only\b/);
    assert.equal(await submit.isVisible(), false);
    assert.ok(await email.evaluate(input => document.activeElement === input), 'pasting leaves focus in email');
    await page.evaluate(() => {
      const handle = window.handleEmailKeydown;
      window.handleEmailKeydown = function (event) {
        window.loginKeyTarget = event.currentTarget?.id;
        return handle(event);
      };
    });
    await email.press('Enter');
    assert.equal(await page.evaluate(() => window.loginKeyTarget), 'authEmail', 'the binder passes a native keydown with the email input as currentTarget');
    assert.ok(await password.evaluate(input => document.activeElement === input), 'Enter focuses the revealed password');
    await screenshot('revealed');
    await password.press('Enter');
    assert.deepEqual(authCalls, [], 'neither email entry nor empty-password Enter sends an auth request');
    await password.evaluate((input, value) => {
      input.value = value;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, dummyPassword);
    await submit.waitFor({ state: 'visible' });
    assert.deepEqual(authCalls, [], 'autofill-style changes do not submit');
    if (mobile) await checkNarrowRecoveryRow(page, 'Scan QR code', 'Passkey login');
    await screenshot('password');
    await password.fill('');
    assert.equal(await submit.isVisible(), false);
    await password.fill(dummyPassword);
    await password.press('Enter');
    await error.waitFor({ state: 'visible' });
    assert.deepEqual(authCalls.splice(0), [{ method: 'POST', endpoint: '/api/auth/login', data: { email: sampleEmail, password: dummyPassword } }]);

    await activateRecovery(passkey);
    await page.waitForFunction(() => document.getElementById('authError').textContent.includes('cancelled'), null, { polling: 50, timeout: 5000 }).catch(async () => {
      assert.fail('Passkey cancel result: ' + await error.innerText() + ' / ' + await passkey.innerText());
    });
    assert.ok(await passkey.isEnabled(), 'cancelling Passkey leaves it ready to retry');
    assert.ok(await qr.isVisible(), 'cancelling Passkey preserves the QR recovery entry');
    assert.deepEqual(authCalls.splice(0).map(call => call.endpoint), ['/api/auth/passkeys/authentication/options']);

    await email.fill('');
    await activateRecovery(passkey);
    await secondFactor.waitFor({ state: 'visible', timeout: 5000 }).catch(async () => {
      assert.fail('Passkey retry result: ' + await error.textContent() + ' / ' + authCalls.map(call => call.endpoint).join(', '));
    });
    assert.equal(await password.isVisible(), false, 'a Passkey challenge does not reveal a password');
    assert.equal(await email.inputValue(), '', 'Passkey does not require an email');
    assert.equal(await submit.innerText(), 'Verify and log in');
    await secondFactor.fill('654321');
    await secondFactor.press('Enter');
    await error.waitFor({ state: 'visible' });
    assert.deepEqual(authCalls.splice(0).map(({ endpoint, data }) => ({ endpoint, ...(endpoint.endsWith('/2fa') ? { data } : {}) })), [
      { endpoint: '/api/auth/passkeys/authentication/options' },
      { endpoint: '/api/auth/passkeys/authentication/verify' },
      { endpoint: '/api/auth/login/2fa', data: { twoFactorToken: factorToken(2), code: '654321' } }
    ]);

    await email.evaluate((input, value) => {
      input.value = value;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, otherEmail);
    assert.equal(await secondFactor.isVisible(), false);
    assert.equal(await secondFactor.inputValue(), '', 'editing the address drops the old challenge code');
    assert.ok(await passkey.isVisible());
    await activateRecovery(passkey);
    await secondFactor.waitFor({ state: 'visible' });
    await page.evaluate(() => { window.enterAuthenticatedApp = async () => { window.fixtureLoginCompleted = true; }; });
    await secondFactor.fill('123456');
    await submit.click();
    await page.waitForFunction(() => window.fixtureLoginCompleted && !document.getElementById('authSubmitBtn').disabled, null, { polling: 50 });
    assert.equal(await page.evaluate(() => window.fixturePasswordOffers), 0, 'Passkey with 2FA does not offer the earlier failed password to the browser manager');
    assert.deepEqual(authCalls.splice(0).at(-1).data, { twoFactorToken: factorToken(3), code: '123456' });

    await email.fill(sampleEmail);
    await page.locator('#forgotPasswordRow button').click();
    await page.locator('#forgotPasswordModal [role="dialog"]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#forgotPasswordEmail').inputValue(), sampleEmail);
    await page.locator('#forgotPasswordModal .forgot-password-close').click();
    await page.locator('#authEmailCodeMethodBtn').click();
    assert.equal(await password.isVisible(), false);
    assert.equal(await submit.innerText(), 'Send code');
    await submit.click();
    await page.waitForFunction(() => document.getElementById('authSubmitBtn').textContent === 'Log in with code', null, { polling: 50 });
    assert.deepEqual(authCalls.splice(0), [{ method: 'POST', endpoint: '/api/auth/login/email-code/request', data: { email: sampleEmail } }]);
    await page.waitForFunction(() => document.activeElement?.id === 'authEmailCode', null, { polling: 25 });
    await page.locator('#authEmailCode').fill('123456');
    await email.fill(otherEmail);
    assert.equal(await email.inputValue(), otherEmail, 'the replacement address was entered');
    assert.equal(await page.locator('#authEmailCode').inputValue(), '', 'switching email drops the old email verification code');
    assert.equal(await submit.innerText(), 'Send code');
    const delayedCode = Promise.withResolvers();
    holdEmailCode(delayedCode.promise);
    const codeRequest = page.waitForRequest(request => request.url().endsWith('/auth/login/email-code/request'));
    try {
      await submit.click();
      await codeRequest;
      await email.fill(sampleEmail);
    } finally {
      delayedCode.resolve();
    }
    await page.waitForFunction(() => !document.getElementById('authSubmitBtn').disabled, null, { polling: 50 });
    assert.equal(await submit.innerText(), 'Send code', 'a late response cannot adopt the old email verification stage');
    assert.deepEqual(authCalls.splice(0), [{ method: 'POST', endpoint: '/api/auth/login/email-code/request', data: { email: otherEmail } }]);
    await page.locator('#authPasswordMethodBtn').click();
    await activateRecovery(qr);
    const qrDialog = page.locator('dialog.rai-secure-dialog');
    await qrDialog.getByText('Cannot create a QR. Please try again later.').waitFor({ state: 'visible' });
    await qrDialog.getByRole('button', { name: 'Cancel' }).click();
    assert.deepEqual(authCalls.splice(0), [{ method: 'POST', endpoint: '/api/auth/qr/create', data: {} }]);
    assert.deepEqual(errors, []);
    console.log('PASS ' + engine + ' ' + (mobile ? 'mobile Beta path' : 'desktop root') + ': progressive login, fallback recovery and challenge isolation');
  } finally {
    await context.close();
  }
}

async function main() {
  const app = express();
  const root = path.resolve(__dirname, '../public');
  app.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', "script-src 'self'; script-src-attr 'none'");
    next();
  });
  app.get(['/runtime-config.js', '/beta/runtime-config.js'], (_req, res) => res.type('js').send(''));
  app.use('/beta', express.static(root));
  app.use(express.static(root));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await playwright[engine].launch();
    await checkLogin(browser, base, false);
    await checkLogin(browser, base, true);
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
