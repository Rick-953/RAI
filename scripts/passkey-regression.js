#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const sqlite3 = require('sqlite3').verbose();

const PROJECT_ROOT = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(PROJECT_ROOT, 'server.js');
const USER_AGENT = 'rai-passkey-regression/1.0';
const DEFAULT_TEST_IP = '198.51.100.10';
const SECURITY_PASSKEY_TASK = 'security_passkey';
const SECURITY_TOTP_TASK = 'security_2fa';

let serverProcess = null;
let serverOutput = '';
let baseUrl = '';
let origin = '';
let rpID = '';

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function randomSecret(bytes = 48) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function encodeBase64URL(value) {
  return Buffer.from(value).toString('base64url');
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest();
}

function encodeCborLength(majorType, length) {
  assert.ok(Number.isSafeInteger(length) && length >= 0, 'CBOR length must be a non-negative integer');
  if (length < 24) return Buffer.from([(majorType << 5) | length]);
  if (length <= 0xff) return Buffer.from([(majorType << 5) | 24, length]);
  if (length <= 0xffff) {
    const output = Buffer.alloc(3);
    output[0] = (majorType << 5) | 25;
    output.writeUInt16BE(length, 1);
    return output;
  }
  const output = Buffer.alloc(5);
  output[0] = (majorType << 5) | 26;
  output.writeUInt32BE(length, 1);
  return output;
}

function encodeCbor(value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    return Buffer.concat([encodeCborLength(2, bytes.length), bytes]);
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([encodeCborLength(3, bytes.length), bytes]);
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return value >= 0
      ? encodeCborLength(0, value)
      : encodeCborLength(1, -1 - value);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([
      encodeCborLength(4, value.length),
      ...value.map((item) => encodeCbor(item))
    ]);
  }
  if (value instanceof Map) {
    const encodedEntries = [];
    for (const [key, entryValue] of value.entries()) {
      encodedEntries.push(encodeCbor(key), encodeCbor(entryValue));
    }
    return Buffer.concat([encodeCborLength(5, value.size), ...encodedEntries]);
  }
  if (value && typeof value === 'object') {
    return encodeCbor(new Map(Object.entries(value)));
  }
  throw new TypeError(`Unsupported minimal CBOR value type: ${typeof value}`);
}

function buildClientData({ type, challenge, responseOrigin = origin, crossOrigin = false, topOrigin }) {
  const payload = { type, challenge, origin: responseOrigin, crossOrigin };
  if (topOrigin !== undefined) payload.topOrigin = topOrigin;
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

function buildCounter(counter) {
  const output = Buffer.alloc(4);
  output.writeUInt32BE(counter >>> 0, 0);
  return output;
}

class SoftwarePasskeyAuthenticator {
  constructor() {
    const keyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    this.privateKey = keyPair.privateKey;
    this.publicKey = keyPair.publicKey;
    this.credentialID = crypto.randomBytes(32);
    this.aaguid = crypto.randomBytes(16);
    this.userHandle = '';
    this.rpID = '';
    this.counter = 0;
  }

  buildCosePublicKey() {
    const jwk = this.publicKey.export({ format: 'jwk' });
    const x = Buffer.from(jwk.x, 'base64url');
    const y = Buffer.from(jwk.y, 'base64url');
    assert.equal(x.length, 32, 'P-256 x coordinate should be 32 bytes');
    assert.equal(y.length, 32, 'P-256 y coordinate should be 32 bytes');
    return encodeCbor(new Map([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, x],
      [-3, y]
    ]));
  }

  registrationResponse(options) {
    this.userHandle = String(options?.user?.id || '');
    this.rpID = String(options?.rp?.id || '');
    assert.ok(this.userHandle, 'registration options should include a user handle');
    assert.ok(this.rpID, 'registration options should include an RP ID');

    const clientDataJSON = buildClientData({
      type: 'webauthn.create',
      challenge: String(options.challenge)
    });
    const credentialIdLength = Buffer.alloc(2);
    credentialIdLength.writeUInt16BE(this.credentialID.length, 0);
    const authenticatorData = Buffer.concat([
      sha256(this.rpID),
      Buffer.from([0x45]), // UP + UV + AT; single-device credential
      buildCounter(0),
      this.aaguid,
      credentialIdLength,
      this.credentialID,
      this.buildCosePublicKey()
    ]);
    const attestationObject = encodeCbor(new Map([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authenticatorData]
    ]));
    const credentialID = encodeBase64URL(this.credentialID);
    return {
      id: credentialID,
      rawId: credentialID,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: { credProps: { rk: true } },
      response: {
        clientDataJSON: encodeBase64URL(clientDataJSON),
        attestationObject: encodeBase64URL(attestationObject),
        transports: ['internal']
      }
    };
  }

  assertionResponse(options, overrides = {}) {
    const responseOrigin = overrides.origin || origin;
    const responseRpID = overrides.rpID || this.rpID;
    const userHandle = overrides.userHandle === undefined
      ? this.userHandle
      : String(overrides.userHandle || '');
    const hasForcedCounter = Number.isInteger(overrides.counter);
    const assertionCounter = hasForcedCounter
      ? Math.max(0, Number(overrides.counter))
      : this.counter + 1;
    if (!hasForcedCounter || overrides.persistCounter === true) {
      this.counter = assertionCounter;
    }
    const assertionFlags = Number.isInteger(overrides.flags)
      ? (Number(overrides.flags) & 0xff)
      : 0x05;

    const clientDataJSON = buildClientData({
      type: 'webauthn.get',
      challenge: String(options.challenge),
      responseOrigin,
      crossOrigin: overrides.crossOrigin === true,
      topOrigin: overrides.topOrigin
    });
    const authenticatorData = Buffer.concat([
      sha256(responseRpID),
      Buffer.from([assertionFlags]), // Defaults to UP + UV
      buildCounter(assertionCounter)
    ]);
    const signedData = Buffer.concat([authenticatorData, sha256(clientDataJSON)]);
    let signature = crypto.sign('sha256', signedData, this.privateKey);
    if (overrides.badSignature) {
      signature = Buffer.from(signature);
      signature[signature.length - 1] ^= 0x01;
    }
    const credentialID = encodeBase64URL(this.credentialID);
    return {
      id: credentialID,
      rawId: credentialID,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: {
        clientDataJSON: encodeBase64URL(clientDataJSON),
        authenticatorData: encodeBase64URL(authenticatorData),
        signature: encodeBase64URL(signature),
        userHandle
      }
    };
  }
}

function extractCookie(headers) {
  const setCookie = headers.get('set-cookie') || '';
  return setCookie ? setCookie.split(';', 1)[0] : '';
}

function extractSetCookie(headers) {
  return headers.get('set-cookie') || '';
}

function responseSummary(result) {
  const code = result?.body && typeof result.body === 'object' ? result.body.code : '';
  const error = result?.body && typeof result.body === 'object' ? result.body.error : '';
  return `status=${result?.status} code=${String(code || '')} error=${String(error || '')}`;
}

function expectStatus(result, status, label) {
  assert.equal(result.status, status, `${label}: expected ${status}; ${responseSummary(result)}`);
}

async function request(pathname, options = {}) {
  const headers = {
    Accept: 'application/json',
    Origin: options.requestOrigin || origin,
    'User-Agent': USER_AGENT,
    'X-Forwarded-For': options.testIP || DEFAULT_TEST_IP,
    ...(options.headers || {})
  };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.cookie) headers.Cookie = options.cookie;
  let body;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: options.method || (body === undefined ? 'GET' : 'POST'),
    headers,
    body
  });
  const contentType = response.headers.get('content-type') || '';
  const parsedBody = contentType.includes('application/json')
    ? await response.json().catch(() => null)
    : await response.text().catch(() => '');
  return {
    status: response.status,
    body: parsedBody,
    headers: response.headers,
    cookie: extractCookie(response.headers),
    setCookie: extractSetCookie(response.headers)
  };
}

function openDatabase(filename) {
  return new Promise((resolve, reject) => {
    const database = new sqlite3.Database(filename, (error) => {
      if (error) {
        reject(error);
        return;
      }
      database.run('PRAGMA busy_timeout=5000;', (pragmaError) => {
        if (pragmaError) reject(pragmaError);
        else resolve(database);
      });
    });
  });
}

function dbGet(database, sql, params = []) {
  return new Promise((resolve, reject) => {
    database.get(sql, params, (error, row) => {
      if (error) reject(error);
      else resolve(row || null);
    });
  });
}

function dbAll(database, sql, params = []) {
  return new Promise((resolve, reject) => {
    database.all(sql, params, (error, rows) => {
      if (error) reject(error);
      else resolve(rows || []);
    });
  });
}

function dbRun(database, sql, params = []) {
  return new Promise((resolve, reject) => {
    database.run(sql, params, function onRun(error) {
      if (error) reject(error);
      else resolve({ changes: this.changes, lastID: this.lastID });
    });
  });
}

function closeDatabase(database) {
  if (!database) return Promise.resolve();
  return new Promise((resolve) => database.close(() => resolve()));
}

async function reservePort() {
  const server = net.createServer();
  server.unref();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = address.port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function appendServerOutput(chunk) {
  serverOutput = `${serverOutput}${String(chunk || '')}`.slice(-20000);
}

async function waitForServer() {
  const deadline = Date.now() + 20000;
  let lastError = null;
  while (Date.now() < deadline) {
    if (serverProcess?.exitCode !== null) {
      throw new Error(`temporary server exited before readiness with code ${serverProcess.exitCode}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/version`, {
        headers: { 'User-Agent': USER_AGENT }
      });
      if (response.status === 200) return;
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  throw new Error(`temporary server readiness timed out${lastError ? `: ${lastError.message}` : ''}`);
}

async function waitForSchema(database) {
  const requiredTables = new Set([
    'users',
    'user_task_rewards',
    'webauthn_user_handles',
    'webauthn_credentials',
    'webauthn_challenges',
    'user_reauth_grants'
  ]);
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const tables = await dbAll(database, "SELECT name FROM sqlite_master WHERE type = 'table'");
      const names = new Set(tables.map((row) => row.name));
      const columns = await dbAll(database, 'PRAGMA table_info(users)');
      if (
        [...requiredTables].every((name) => names.has(name))
        && columns.some((column) => column.name === 'points')
      ) {
        return;
      }
    } catch (error) {
      // Schema initialization can briefly hold SQLite locks; retry until the deadline.
    }
    await delay(100);
  }
  throw new Error('temporary database schema readiness timed out');
}

async function stopServer() {
  if (!serverProcess || serverProcess.exitCode !== null) return;
  const exitPromise = once(serverProcess, 'exit').catch(() => null);
  serverProcess.kill('SIGTERM');
  await Promise.race([exitPromise, delay(3000)]);
  if (serverProcess.exitCode === null) {
    serverProcess.kill('SIGKILL');
    await Promise.race([exitPromise, delay(1000)]);
  }
}

const TOTP_BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function decodeBase32Secret(secret) {
  const normalized = String(secret || '').replace(/[\s=:-]/g, '').toUpperCase();
  let bits = '';
  for (const character of normalized) {
    const value = TOTP_BASE32_ALPHABET.indexOf(character);
    assert.ok(value >= 0, 'TOTP secret should use base32');
    bits += value.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) {
    bytes.push(parseInt(bits.slice(index, index + 8), 2));
  }
  return Buffer.from(bytes);
}

function currentTotp(secret, counterOffset = 0) {
  const key = decodeBase32Secret(secret);
  const counter = Math.floor(Date.now() / 1000 / 30) + Number(counterOffset || 0);
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  counterBuffer.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(counterBuffer).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return String(binary % 1000000).padStart(6, '0');
}

function decodeJwtPayload(token) {
  const payload = String(token || '').split('.')[1] || '';
  assert.ok(payload, 'JWT payload should be present');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
}

async function beginPasskeyAuthentication(testIP = DEFAULT_TEST_IP) {
  const result = await request('/api/auth/passkeys/authentication/options', {
    method: 'POST',
    body: {},
    testIP
  });
  expectStatus(result, 200, 'passkey authentication options');
  assert.ok(result.body?.options?.challenge, 'authentication options should include a challenge');
  assert.ok(result.cookie.startsWith('rai_passkey_login='), 'authentication options should set the HTTP-only challenge cookie');
  assert.match(
    result.setCookie,
    /(?:^|;\s*)Path=\/beta\/api\/auth\/passkeys(?:;|$)/,
    'passkey challenge cookie should be scoped to the configured beta base path'
  );
  return result;
}

async function verifyPasskeyAuthentication(authenticator, optionsResult, overrides = {}, testIP = DEFAULT_TEST_IP) {
  const response = authenticator.assertionResponse(optionsResult.body.options, overrides);
  const result = await request('/api/auth/passkeys/authentication/verify', {
    method: 'POST',
    body: { response },
    cookie: optionsResult.cookie,
    testIP
  });
  return { result, response };
}

async function enableTotp(token, currentPassword) {
  const setup = await request('/api/user/2fa/setup', {
    method: 'POST',
    token,
    body: { currentPassword }
  });
  expectStatus(setup, 200, '2FA setup');
  assert.ok(setup.body?.secret, '2FA setup should return a secret');
  assert.ok(setup.body?.setupToken, '2FA setup should return a setup token');
  const enabled = await request('/api/user/2fa/enable', {
    method: 'POST',
    token,
    body: {
      setupToken: setup.body.setupToken,
      code: currentTotp(setup.body.secret)
    }
  });
  expectStatus(enabled, 200, '2FA enable');
  assert.equal(enabled.body?.two_factor_enabled, true, '2FA should be enabled');
  return { secret: setup.body.secret, enabled };
}

async function assertUserPoints(database, userId, expected, label) {
  const row = await dbGet(database, 'SELECT COALESCE(points, 0) AS points FROM users WHERE id = ?', [userId]);
  assert.equal(Number(row?.points || 0), expected, label);
}

async function assertRewardCount(database, userId, taskKey, expected, label) {
  const row = await dbGet(
    database,
    'SELECT COUNT(*) AS count FROM user_task_rewards WHERE user_id = ? AND task_key = ?',
    [userId, taskKey]
  );
  assert.equal(Number(row?.count || 0), expected, label);
}

// Run against the same isolated server, enrolled ES256 credential and SQLite
// account as the ordinary Passkey regression, including real signature checks.
let qrClient = 50;
async function qrInvitation() {
  const testIP = `198.51.100.${qrClient++}`;
  const post = (action, body, headers = {}) => request('/api/auth/qr/' + action, { testIP, headers, body });
  const created = await post('create', {}, { 'User-Agent': 'Windows NT 10.0; WindowsBuild/10.0.22631.0 CX-RAI/1.8.58' });
  expectStatus(created, 200, 'create QR');
  const { id, ownerSecret, scanPath, code } = created.body;
  assert.match(scanPath, /^\/beta\/qr-login\.html#[\w-]{43}\.[\w-]{43}$/);
  const owner = { id, ownerSecret };
  const scan = { id, scanToken: scanPath.split('.').pop() };
  async function camera(action, body, headers = {}) {
    const result = await post('passkey/' + action, body, { 'X-RAI-QR-Path': '/beta/qr-login.html', ...headers });
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal(result.headers.get('set-cookie'), null, 'phone received a cookie');
    for (const field of ['token', 'twoFactorToken', 'refreshToken', 'ownerSecret', 'user', 'userId']) {
      assert.equal(result.body?.[field], undefined, `phone received ${field}`);
    }
    return result;
  }
  async function start() {
    const result = await camera('start', scan);
    expectStatus(result, 200, 'camera exchange');
    assert.equal(result.body.code, code);
    assert.equal(result.body.device, 'Windows 11 / CX RAI');
    assert.ok(result.body.ip && result.body.location);
    assert.equal(result.body.options.rpId, rpID);
    assert.equal(result.body.options.userVerification, 'required');
    return { proof: { id, approvalSecret: result.body.approvalSecret }, options: result.body.options };
  }
  return { post, camera, start, owner, scan, scanPath };
}

// Opt-in locally where Chromium is installed. The loopback proxy strips the
// configured /beta prefix, just as the production reverse proxy does.
async function checkQrInBrowser(authenticator) {
  const browser = await require('playwright').chromium.launch({
    headless: true, executablePath: process.env.RAI_QR_BROWSER_EXECUTABLE
  });
  try {
    const qr = await qrInvitation();
    const context = await browser.newContext({ locale: 'en-US', isMobile: true, hasTouch: true, viewport: { width: 375, height: 812 } });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true
    } });
    await cdp.send('WebAuthn.addCredential', { authenticatorId, credential: {
      credentialId: authenticator.credentialID.toString('base64'), isResidentCredential: true, rpId: rpID,
      privateKey: authenticator.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
      userHandle: Buffer.from(authenticator.userHandle, 'base64url').toString('base64'), signCount: authenticator.counter
    } });
    const calls = [], errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin || !url.pathname.startsWith('/beta/')) return route.abort();
      url.pathname = url.pathname.slice('/beta'.length);
      const response = await route.fetch({ url: url.href });
      if (url.pathname.startsWith('/api/')) calls.push([url.pathname, response.status()]);
      await route.fulfill({ response });
    });
    await page.goto(origin + qr.scanPath);
    await page.waitForFunction(() => !document.querySelector('#qrStatus').textContent.startsWith('Checking'));
    assert.deepEqual(calls, [['/api/auth/qr/passkey/start', 200]]);
    assert.equal(await page.evaluate(() => location.hash), '');
    assert.match(await page.locator('#qrDevice').innerText(), /Windows 11 \/ CX RAI/);
    assert.ok((await page.locator('#qrCode').innerText()).endsWith((await qr.post('poll', qr.owner)).body.code));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole('button', { name: 'Confirm with a passkey' }).tap();
    await page.waitForFunction(() => !document.querySelector('#qrStatus').textContent.startsWith('Verifying'), null, { timeout: 8000 });
    assert.deepEqual(calls.slice(1), [['/api/auth/qr/passkey/verify', 200]]);
    assert.match(await page.locator('#qrStatus').innerText(), /^Authorized/);
    assert.deepEqual(await context.cookies(), []);
    assert.equal(await page.evaluate(() => localStorage.getItem('rai_token')), null);
    assert.deepEqual(errors, []);
    expectStatus(await qr.post('consume', qr.owner), 200, 'owner receives virtual authenticator approval');
    const credentials = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
    authenticator.counter = credentials.credentials[0].signCount;
    console.log('QR browser PASS: mobile viewport, beta path, virtual CTAP2 authenticator, signed tap-to-approve and no phone cookies');
  } finally {
    await browser.close();
  }
}

async function checkQrPasskeys(database, userId, authenticator, password) {
  const sessions = () => dbGet(database, 'SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id = ?', [userId]);
  const before = await sessions();
  const qr = await qrInvitation();
  expectStatus(await qr.camera('start', qr.scan, { 'X-RAI-QR-Path': '/qr-login.html' }), 403, 'wrong deployment');
  expectStatus(await qr.camera('start', qr.scan, { Origin: 'http://localhost:3009' }), 403, 'other allowed origin');
  await delay(3100);
  const rotated = await qr.post('poll', qr.owner);
  assert.notEqual(rotated.body.scanPath, qr.scanPath);
  const { proof, options } = await qr.start();
  expectStatus(await qr.camera('start', qr.scan), 410, 'single camera exchange');
  const scanned = await qr.post('poll', qr.owner);
  assert.equal(scanned.body.status, 'scanned');
  assert.equal(scanned.body.scanPath, undefined);
  assert.equal(scanned.body.approvalSecret, undefined);
  expectStatus(await qr.post('consume', qr.owner), 409, 'claim alone');
  expectStatus(await qr.camera('totp', { ...proof, code: '123456' }), 409, 'no factor before assertion');
  expectStatus(await qr.camera('options', proof, { 'User-Agent': 'different-browser' }), 403, 'browser binding');
  expectStatus(await qr.camera('options', { ...proof, approvalSecret: qr.owner.ownerSecret }), 403, 'owner cannot act for phone');
  const response = authenticator.assertionResponse(options);
  expectStatus(await qr.camera('verify', { ...proof, response }), 400, 'missing confirmation');
  const normal = await beginPasskeyAuthentication('198.51.100.91');
  const swapped = await request('/api/auth/passkeys/authentication/verify', {
    testIP: '198.51.100.91', cookie: normal.cookie, body: { response }
  });
  expectStatus(swapped, 401, 'QR assertion cannot authenticate a browser');
  const verify = () => qr.camera('verify', { ...proof, approve: true, response, userId: userId + 1 });
  const results = await Promise.all([verify(), verify()]);
  assert.equal(results.filter(r => r.body.status === 'approved').length, 1);
  assert.ok(results.some(r => [403, 409].includes(r.status)));
  assert.deepEqual(await sessions(), before, 'phone has no login session');
  expectStatus(await qr.post('consume', { ...qr.owner, ownerSecret: proof.approvalSecret }), 404, 'phone cannot consume');
  const consume = () => qr.post('consume', { ...qr.owner, browserSession: true, auth_method: 'passkey', userId: userId + 1 });
  const consumed = await Promise.all([consume(), consume()]);
  assert.deepEqual(consumed.map(r => r.status).sort(), [200, 410]);
  const winner = consumed.find(r => r.status === 200);
  const claims = decodeJwtPayload(winner.body.token);
  assert.equal(claims.auth_method, 'qr_browser');
  assert.equal(winner.body.user.id, userId);
  assert.ok(winner.cookie.startsWith('rai_qr_refresh_' + claims.sid + '='));
  assert.equal((await sessions()).n, before.n + 1);
  const escalated = await request('/api/user/passkeys/reauth', {
    token: winner.body.token, testIP: '198.51.100.92', body: { scope: 'passkey:create' }
  });
  expectStatus(escalated, 401, 'QR is not recent passkey reauthentication');

  const denied = await qrInvitation();
  const deniedClaim = await denied.start();
  const fresh = await denied.camera('options', deniedClaim.proof);
  assert.notEqual(fresh.body.options.challenge, deniedClaim.options.challenge);
  expectStatus(await denied.camera('verify', {
    ...deniedClaim.proof, approve: true, response: authenticator.assertionResponse(deniedClaim.options)
  }), 401, 'superseded challenge');
  expectStatus(await denied.camera('verify', {
    ...deniedClaim.proof, approve: true, response: authenticator.assertionResponse(fresh.body.options)
  }), 409, 'failed verification burns challenge');
  for (const overrides of [{ flags: 1 }, { badSignature: true }, { userHandle: 'another-user' }, { crossOrigin: true }]) {
    const next = await denied.camera('options', deniedClaim.proof);
    const bad = authenticator.assertionResponse(next.body.options, overrides);
    expectStatus(await denied.camera('verify', { ...deniedClaim.proof, approve: true, response: bad }), 401, 'invalid signed assertion');
  }
  const rejection = await denied.camera('deny', deniedClaim.proof);
  assert.equal(rejection.body.status, 'denied');
  expectStatus(await denied.post('consume', denied.owner), 409, 'denied QR');
  const cancelled = await qrInvitation();
  const cancelledClaim = await cancelled.start();
  expectStatus(await cancelled.post('cancel', cancelled.owner), 200, 'owner cancellation');
  expectStatus(await cancelled.camera('options', cancelledClaim.proof), 410, 'cancelled proof');

  // A signed-in browser that misses the 3s claim window must not switch
  // accounts silently when it changes to Passkey verification.
  const email = 'qr-other@local.test';
  await dbRun(database, 'INSERT INTO users (email, password_hash, email_verified) SELECT ?, password_hash, 1 FROM users WHERE id = ?', [email, userId]);
  const other = await request('/api/auth/login', { body: { email, password }, testIP: '198.51.100.93' });
  expectStatus(other, 200, 'second account');
  const pinned = await qrInvitation();
  const pin = await pinned.camera('start', pinned.scan, { Authorization: 'Bearer ' + other.body.token });
  expectStatus(pin, 200, 'pinned camera start');
  const mismatch = await pinned.camera('verify', {
    id: pinned.owner.id, approvalSecret: pin.body.approvalSecret,
    approve: true, response: authenticator.assertionResponse(pin.body.options)
  });
  expectStatus(mismatch, 401, 'different signed account');
  assert.equal(mismatch.body.error, 'qr_account_mismatch');
  expectStatus(await pinned.post('consume', pinned.owner), 409, 'account mismatch cannot authorize');

  const stale = await qrInvitation();
  const pending = await stale.start();
  const verified = await stale.camera('verify', { ...pending.proof, approve: true, response: authenticator.assertionResponse(pending.options) });
  assert.equal(verified.body.status, 'approved');
  return stale;
}

async function checkQrTotp(database, userId, authenticator, secret) {
  const qr = await qrInvitation();
  const { proof, options } = await qr.start();
  const assertion = authenticator.assertionResponse(options);
  const result = await qr.camera('verify', { ...proof, approve: true, response: assertion });
  assert.equal(result.body.requiresTwoFactor, true);
  assert.equal((await qr.post('poll', qr.owner)).body.status, 'scanned');
  expectStatus(await qr.post('consume', qr.owner), 409, 'TOTP required');
  expectStatus(await qr.camera('options', proof), 409, 'cannot change accounts after assertion');
  const wrong = await qr.camera('totp', { ...proof, code: currentTotp(secret, -1) });
  expectStatus(wrong, 401, 'already consumed TOTP counter');
  const code = currentTotp(secret, 1);
  const attempt = () => qr.camera('totp', { ...proof, code, userId: userId + 1 });
  const results = await Promise.all([attempt(), attempt()]);
  assert.equal(results.filter(r => r.body.status === 'approved').length, 1);
  const consumed = await qr.post('consume', qr.owner);
  expectStatus(consumed, 200, 'native QR plus TOTP');
  assert.match(consumed.cookie, /^rai_refresh=/);
  assert.equal(decodeJwtPayload(consumed.body.token).auth_method, 'qr');
  assert.equal(consumed.body.user.id, userId);
  const replay = await qrInvitation();
  const other = await replay.start();
  await replay.camera('verify', { ...other.proof, approve: true, response: authenticator.assertionResponse(other.options) });
  expectStatus(await replay.camera('totp', { ...other.proof, code }), 401, 'no TOTP replay across QR logins');
  await dbRun(database, 'UPDATE webauthn_credentials SET enabled = 0 WHERE user_id = ?', [userId]);
  expectStatus(await replay.camera('totp', { ...other.proof, code }), 403, 'credential revocation during TOTP');
  await dbRun(database, 'UPDATE webauthn_credentials SET enabled = 1 WHERE user_id = ?', [userId]);
  console.log('QR Passkey runtime PASS: signed ES256, rotation, MFA, replay, revocation, scope, origin and single owner issuance');
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rai-passkey-regression-'));
  const dbPath = path.join(tempDir, 'passkey-regression.sqlite');
  const port = await reservePort();
  baseUrl = `http://localhost:${port}`;
  origin = `http://localhost:${port}`;
  rpID = 'localhost';

  const jwtSecret = randomSecret();
  const password = randomSecret(32);
  const email = `passkey-${crypto.randomBytes(8).toString('hex')}@local.test`;
  const childEnv = {
    HOME: process.env.HOME || tempDir,
    LANG: process.env.LANG || 'C.UTF-8',
    PATH: process.env.PATH,
    TMPDIR: tempDir,
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: String(port),
    TRUST_PROXY: '1',
    RAI_DB_PATH: dbPath,
    PUBLIC_BASE_URL: `${origin}/beta`,
    CORS_ORIGINS: origin,
    JWT_SECRET: jwtSecret,
    ADMIN_JWT_SECRET: randomSecret(),
    ADMIN_PASSWORD_HASH: randomSecret(64),
    ZTX6D_FORCE_DISABLED: 'true',
    RAI_ALLOW_RESEND_TEST_MODE_EMAIL_BYPASS: 'false'
  };

  let database = null;
  try {
    serverProcess = spawn(process.execPath, [SERVER_PATH], {
      cwd: PROJECT_ROOT,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    serverProcess.stdout.on('data', appendServerOutput);
    serverProcess.stderr.on('data', appendServerOutput);

    await waitForServer();
    database = await openDatabase(dbPath);
    await waitForSchema(database);

    const passwordHash = await bcrypt.hash(password, 10);
    const seed = await dbRun(
      database,
      `INSERT INTO users
       (email, password_hash, email_verified, email_verified_at, username, points, created_at, last_login)
       VALUES (?, ?, 1, CURRENT_TIMESTAMP, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [email, passwordHash, 'Passkey Regression']
    );
    const userId = Number(seed.lastID);
    assert.ok(userId > 0, 'verified user seed should return an id');

    const login = await request('/api/auth/login', {
      method: 'POST',
      body: { email, password }
    });
    expectStatus(login, 200, 'seeded user login');
    assert.ok(login.body?.token, 'seeded user login should return a user session');
    let sessionToken = login.body.token;

    const concurrentGrantIP = '198.51.100.31';
    const concurrentCreateReauth = await request('/api/user/passkeys/reauth', {
      method: 'POST',
      token: sessionToken,
      testIP: concurrentGrantIP,
      body: { scope: 'passkey:create', currentPassword: password }
    });
    expectStatus(concurrentCreateReauth, 200, 'concurrent grant create reauthentication');
    assert.ok(concurrentCreateReauth.body?.grant, 'concurrent grant test should receive a grant');
    const concurrentGrantResults = await Promise.all([
      request('/api/user/passkeys/registration/options', {
        method: 'POST',
        token: sessionToken,
        testIP: concurrentGrantIP,
        body: { grant: concurrentCreateReauth.body.grant }
      }),
      request('/api/user/passkeys/registration/options', {
        method: 'POST',
        token: sessionToken,
        testIP: concurrentGrantIP,
        body: { grant: concurrentCreateReauth.body.grant }
      })
    ]);
    assert.deepEqual(
      concurrentGrantResults.map((result) => result.status).sort((left, right) => left - right),
      [200, 401],
      'a one-time reauthentication grant should have exactly one concurrent winner'
    );
    const concurrentGrantWinner = concurrentGrantResults.find((result) => result.status === 200);
    const concurrentGrantLoser = concurrentGrantResults.find((result) => result.status === 401);
    assert.ok(concurrentGrantWinner?.body?.options?.challenge, 'concurrent grant winner should receive registration options');
    assert.equal(
      concurrentGrantLoser?.body?.code,
      'passkey_reauth_grant_invalid',
      'concurrent grant loser should be rejected as an already-consumed grant'
    );

    const createReauth = await request('/api/user/passkeys/reauth', {
      method: 'POST',
      token: sessionToken,
      body: { scope: 'passkey:create', currentPassword: password }
    });
    expectStatus(createReauth, 200, 'passkey create reauthentication');
    assert.ok(createReauth.body?.grant, 'passkey create reauthentication should return a grant');

    const registrationOptions = await request('/api/user/passkeys/registration/options', {
      method: 'POST',
      token: sessionToken,
      body: { grant: createReauth.body.grant }
    });
    expectStatus(registrationOptions, 200, 'passkey registration options');
    assert.equal(registrationOptions.body?.options?.rp?.id, rpID, 'registration RP ID should match localhost');
    assert.equal(registrationOptions.body?.options?.authenticatorSelection?.residentKey, 'required');
    assert.equal(registrationOptions.body?.options?.authenticatorSelection?.userVerification, 'required');

    const authenticator = new SoftwarePasskeyAuthenticator();
    const registrationResponse = authenticator.registrationResponse(registrationOptions.body.options);
    const registrationVerify = await request('/api/user/passkeys/registration/verify', {
      method: 'POST',
      token: sessionToken,
      body: {
        token: registrationOptions.body.token,
        label: 'Regression Passkey',
        response: registrationResponse
      }
    });
    expectStatus(registrationVerify, 200, 'passkey fmt=none registration verification');
    assert.equal(registrationVerify.body?.requiresActivation, true, 'new passkey should require a second assertion');
    const passkeyId = Number(registrationVerify.body?.passkeyId || 0);
    assert.ok(passkeyId > 0, 'registration should return a pending passkey id');
    await assertUserPoints(database, userId, 0, 'pending registration must not award points');

    const pendingOptions = await beginPasskeyAuthentication();
    const pendingAttempt = await verifyPasskeyAuthentication(authenticator, pendingOptions);
    expectStatus(pendingAttempt.result, 401, 'pending passkey login');
    assert.equal(Boolean(pendingAttempt.result.body?.token), false, 'pending passkey must not create a session');

    const activationOptions = await request(`/api/user/passkeys/${passkeyId}/activation/options`, {
      method: 'POST',
      token: sessionToken,
      body: {}
    });
    expectStatus(activationOptions, 200, 'passkey activation options');
    const activationResponse = authenticator.assertionResponse(activationOptions.body.options);
    const activationBody = {
      token: activationOptions.body.token,
      response: activationResponse
    };
    const activationVerify = await request(`/api/user/passkeys/${passkeyId}/activation/verify`, {
      method: 'POST',
      token: sessionToken,
      body: activationBody
    });
    expectStatus(activationVerify, 200, 'passkey second-assertion activation');
    assert.equal(activationVerify.body?.passkey?.enabled, true, 'activated passkey should be enabled');
    assert.equal(Number(activationVerify.body?.rewardPoints || 0), 200, 'first passkey activation should award 200 points');
    assert.ok(activationVerify.body?.token, 'passkey activation should replace the revoked session');
    sessionToken = activationVerify.body.token;
    await assertUserPoints(database, userId, 200, 'passkey activation should add exactly 200 points');
    await assertRewardCount(database, userId, SECURITY_PASSKEY_TASK, 1, 'passkey reward should have one ledger row');

    const replayActivation = await request(`/api/user/passkeys/${passkeyId}/activation/verify`, {
      method: 'POST',
      token: sessionToken,
      body: activationBody
    });
    expectStatus(replayActivation, 401, 'activation challenge replay');

    const reactivate = await request(`/api/user/passkeys/${passkeyId}/activation/options`, {
      method: 'POST',
      token: sessionToken,
      body: {}
    });
    expectStatus(reactivate, 404, 'already active passkey reactivation');
    await assertUserPoints(database, userId, 200, 'reactivation attempt must not duplicate the reward');

    const firstLoginIP = '198.51.100.27';
    const firstLoginOptions = await beginPasskeyAuthentication(firstLoginIP);
    const firstPasskeyLogin = await verifyPasskeyAuthentication(
      authenticator,
      firstLoginOptions,
      {},
      firstLoginIP
    );
    expectStatus(firstPasskeyLogin.result, 200, 'active passkey login');
    assert.ok(firstPasskeyLogin.result.body?.token, 'active passkey login should return a session');
    assert.equal(decodeJwtPayload(firstPasskeyLogin.result.body.token).auth_method, 'passkey');
    sessionToken = firstPasskeyLogin.result.body.token;

    const replayAuthentication = await request('/api/auth/passkeys/authentication/verify', {
      method: 'POST',
      body: { response: firstPasskeyLogin.response },
      cookie: firstLoginOptions.cookie,
      testIP: firstLoginIP
    });
    expectStatus(replayAuthentication, 401, 'authentication challenge replay');
    assert.equal(Boolean(replayAuthentication.body?.token), false, 'challenge replay must not issue a session');
    assert.equal(Boolean(replayAuthentication.body?.twoFactorToken), false, 'challenge replay must not issue a 2FA challenge');

    const concurrentAuthenticationIP = '198.51.100.28';
    const concurrentAuthenticationOptions = await beginPasskeyAuthentication(concurrentAuthenticationIP);
    const concurrentAuthenticationResponse = authenticator.assertionResponse(
      concurrentAuthenticationOptions.body.options
    );
    const concurrentAuthenticationResults = await Promise.all([
      request('/api/auth/passkeys/authentication/verify', {
        method: 'POST',
        body: { response: concurrentAuthenticationResponse },
        cookie: concurrentAuthenticationOptions.cookie,
        testIP: concurrentAuthenticationIP
      }),
      request('/api/auth/passkeys/authentication/verify', {
        method: 'POST',
        body: { response: concurrentAuthenticationResponse },
        cookie: concurrentAuthenticationOptions.cookie,
        testIP: concurrentAuthenticationIP
      })
    ]);
    assert.deepEqual(
      concurrentAuthenticationResults.map((result) => result.status).sort((left, right) => left - right),
      [200, 401],
      'an authentication challenge should have exactly one concurrent winner'
    );
    const concurrentAuthenticationWinner = concurrentAuthenticationResults.find((result) => result.status === 200);
    const concurrentAuthenticationLoser = concurrentAuthenticationResults.find((result) => result.status === 401);
    assert.ok(concurrentAuthenticationWinner?.body?.token, 'concurrent authentication winner should receive a session');
    assert.equal(Boolean(concurrentAuthenticationLoser?.body?.token), false, 'concurrent authentication loser must not receive a session');
    assert.equal(Boolean(concurrentAuthenticationLoser?.body?.twoFactorToken), false, 'concurrent authentication loser must not receive a 2FA challenge');

    const counterReplayIP = '198.51.100.29';
    const counterReplayOptions = await beginPasskeyAuthentication(counterReplayIP);
    const counterReplay = await verifyPasskeyAuthentication(
      authenticator,
      counterReplayOptions,
      { counter: authenticator.counter },
      counterReplayIP
    );
    expectStatus(counterReplay.result, 401, 'Passkey signature counter replay');
    assert.equal(Boolean(counterReplay.result.body?.token), false, 'counter replay must not issue a session');
    assert.equal(Boolean(counterReplay.result.body?.twoFactorToken), false, 'counter replay must not issue a 2FA challenge');

    const deviceTypeChangeIP = '198.51.100.30';
    const deviceTypeChangeOptions = await beginPasskeyAuthentication(deviceTypeChangeIP);
    const deviceTypeChange = await verifyPasskeyAuthentication(
      authenticator,
      deviceTypeChangeOptions,
      { flags: 0x0d }, // UP + UV + BE reports a multi-device credential.
      deviceTypeChangeIP
    );
    expectStatus(deviceTypeChange.result, 401, 'Passkey device-type change');
    assert.equal(Boolean(deviceTypeChange.result.body?.token), false, 'device-type change must not issue a session');
    assert.equal(Boolean(deviceTypeChange.result.body?.twoFactorToken), false, 'device-type change must not issue a 2FA challenge');

    if (process.env.RAI_QR_BROWSER_EXECUTABLE) await checkQrInBrowser(authenticator);
    const staleQr = await checkQrPasskeys(database, userId, authenticator, password);
    const firstTotp = await enableTotp(sessionToken, password);
    expectStatus(await staleQr.post('consume', staleQr.owner), 403, 'TOTP enrollment invalidates an approved QR');
    assert.equal(Number(firstTotp.enabled.body?.rewardPoints || 0), 200, 'first TOTP enable should award 200 points');
    assert.ok(firstTotp.enabled.body?.token, 'TOTP enable should replace the revoked session');
    assert.ok(firstTotp.enabled.body?.recoveryCodes?.length >= 4, 'TOTP enable should issue one-time recovery codes');
    sessionToken = firstTotp.enabled.body.token;
    await assertUserPoints(database, userId, 400, 'Passkey and TOTP rewards should total 400 points');
    await assertRewardCount(database, userId, SECURITY_TOTP_TASK, 1, 'TOTP reward should have one ledger row');

    const twoFactorLoginOptions = await beginPasskeyAuthentication();
    const twoFactorPasskeyLogin = await verifyPasskeyAuthentication(authenticator, twoFactorLoginOptions);
    expectStatus(twoFactorPasskeyLogin.result, 200, 'Passkey login with TOTP enabled');
    assert.equal(twoFactorPasskeyLogin.result.body?.requiresTwoFactor, true, 'Passkey login should continue into TOTP');
    assert.ok(twoFactorPasskeyLogin.result.body?.twoFactorToken, 'Passkey login should return a two-factor challenge');
    assert.equal(Boolean(twoFactorPasskeyLogin.result.body?.token), false, 'pre-TOTP response must not return a user session');

    const completedTwoFactorLogin = await request('/api/auth/login/2fa', {
      method: 'POST',
      body: {
        twoFactorToken: twoFactorPasskeyLogin.result.body.twoFactorToken,
        code: currentTotp(firstTotp.secret, 1)
      }
    });
    expectStatus(completedTwoFactorLogin, 200, 'Passkey primary authentication TOTP completion');
    assert.ok(completedTwoFactorLogin.body?.token, 'completed Passkey plus TOTP should return a session');
    assert.equal(decodeJwtPayload(completedTwoFactorLogin.body.token).auth_method, 'passkey');
    sessionToken = completedTwoFactorLogin.body.token;

    const negativeCases = [
      {
        label: 'wrong origin',
        testIP: '198.51.100.21',
        overrides: { origin: `http://127.0.0.1:${port}` }
      },
      {
        label: 'wrong RP ID hash',
        testIP: '198.51.100.22',
        overrides: { rpID: 'wrong.localhost' }
      },
      {
        label: 'cross-origin client data',
        testIP: '198.51.100.23',
        overrides: { crossOrigin: true }
      },
      {
        label: 'invalid assertion signature',
        testIP: '198.51.100.24',
        overrides: { badSignature: true }
      },
      {
        label: 'wrong user handle',
        testIP: '198.51.100.25',
        overrides: { userHandle: crypto.randomBytes(32).toString('base64url') }
      },
      {
        label: 'unexpected top origin',
        testIP: '198.51.100.36',
        overrides: { topOrigin: 'https://evil.test' }
      }
    ];
    for (const negative of negativeCases) {
      const optionsResult = await beginPasskeyAuthentication(negative.testIP);
      const attempt = await verifyPasskeyAuthentication(
        authenticator,
        optionsResult,
        negative.overrides,
        negative.testIP
      );
      expectStatus(attempt.result, 401, negative.label);
      assert.equal(Boolean(attempt.result.body?.token), false, `${negative.label} must not issue a session`);
      assert.equal(Boolean(attempt.result.body?.twoFactorToken), false, `${negative.label} must not issue a 2FA challenge`);
    }

    const rename = await request(`/api/user/passkeys/${passkeyId}`, {
      method: 'PATCH',
      token: sessionToken,
      body: { label: 'Renamed Regression Passkey' }
    });
    expectStatus(rename, 200, 'passkey rename');
    assert.equal(rename.body?.passkey?.label, 'Renamed Regression Passkey');

    const deleteWithoutGrant = await request(`/api/user/passkeys/${passkeyId}`, {
      method: 'DELETE',
      token: sessionToken,
      body: {}
    });
    expectStatus(deleteWithoutGrant, 401, 'passkey delete without reauth grant');

    const deleteReauth = await request('/api/user/passkeys/reauth', {
      method: 'POST',
      token: sessionToken,
      body: {
        scope: 'passkey:delete',
        currentPassword: password,
        twoFactorCode: firstTotp.enabled.body.recoveryCodes[0]
      }
    });
    expectStatus(deleteReauth, 200, 'passkey delete reauthentication');
    assert.ok(deleteReauth.body?.grant, 'passkey delete reauthentication should return a grant');

    const missingPasskeyDelete = await request(`/api/user/passkeys/${passkeyId + 999999}`, {
      method: 'DELETE',
      token: sessionToken,
      body: { grant: deleteReauth.body.grant }
    });
    expectStatus(missingPasskeyDelete, 404, 'missing passkey deletion should roll back grant consumption');

    const deleted = await request(`/api/user/passkeys/${passkeyId}`, {
      method: 'DELETE',
      token: sessionToken,
      body: { grant: deleteReauth.body.grant }
    });
    expectStatus(deleted, 200, 'passkey deletion should reuse the rolled-back one-time grant');
    assert.ok(deleted.body?.token, 'passkey deletion should replace the revoked session');
    sessionToken = deleted.body.token;

    const reusedDeleteGrant = await request(`/api/user/passkeys/${passkeyId}`, {
      method: 'DELETE',
      token: sessionToken,
      body: { grant: deleteReauth.body.grant }
    });
    expectStatus(reusedDeleteGrant, 401, 'passkey delete grant replay');

    const deletedLoginIP = '198.51.100.26';
    const deletedLoginOptions = await beginPasskeyAuthentication(deletedLoginIP);
    const deletedPasskeyLogin = await verifyPasskeyAuthentication(
      authenticator,
      deletedLoginOptions,
      {},
      deletedLoginIP
    );
    expectStatus(deletedPasskeyLogin.result, 401, 'deleted passkey login');

    const replacementIP = '198.51.100.37';
    const replacementReauth = await request('/api/user/passkeys/reauth', {
      method: 'POST',
      token: sessionToken,
      testIP: replacementIP,
      body: {
        scope: 'passkey:create',
        currentPassword: password,
        twoFactorCode: firstTotp.enabled.body.recoveryCodes[1]
      }
    });
    expectStatus(replacementReauth, 200, 'replacement passkey create reauthentication');
    assert.ok(replacementReauth.body?.grant, 'replacement passkey reauthentication should return a grant');

    const replacementRegistrationOptions = await request('/api/user/passkeys/registration/options', {
      method: 'POST',
      token: sessionToken,
      testIP: replacementIP,
      body: { grant: replacementReauth.body.grant }
    });
    expectStatus(replacementRegistrationOptions, 200, 'replacement passkey registration options');
    const replacementAuthenticator = new SoftwarePasskeyAuthenticator();
    const replacementRegistrationResponse = replacementAuthenticator.registrationResponse(
      replacementRegistrationOptions.body.options
    );
    const replacementRegistrationVerify = await request('/api/user/passkeys/registration/verify', {
      method: 'POST',
      token: sessionToken,
      testIP: replacementIP,
      body: {
        token: replacementRegistrationOptions.body.token,
        label: 'Replacement Regression Passkey',
        response: replacementRegistrationResponse
      }
    });
    expectStatus(replacementRegistrationVerify, 200, 'replacement passkey registration verification');
    assert.equal(replacementRegistrationVerify.body?.requiresActivation, true, 'replacement passkey should require activation');
    const replacementPasskeyId = Number(replacementRegistrationVerify.body?.passkeyId || 0);
    assert.ok(replacementPasskeyId > 0, 'replacement registration should return a pending passkey id');
    await assertUserPoints(database, userId, 400, 'replacement pending registration must not duplicate the reward');

    const replacementActivationOptions = await request(
      `/api/user/passkeys/${replacementPasskeyId}/activation/options`,
      {
        method: 'POST',
        token: sessionToken,
        testIP: replacementIP,
        body: {}
      }
    );
    expectStatus(replacementActivationOptions, 200, 'replacement passkey activation options');
    const replacementActivationResponse = replacementAuthenticator.assertionResponse(
      replacementActivationOptions.body.options
    );
    const replacementActivation = await request(
      `/api/user/passkeys/${replacementPasskeyId}/activation/verify`,
      {
        method: 'POST',
        token: sessionToken,
        testIP: replacementIP,
        body: {
          token: replacementActivationOptions.body.token,
          response: replacementActivationResponse
        }
      }
    );
    expectStatus(replacementActivation, 200, 'replacement passkey activation');
    assert.equal(replacementActivation.body?.passkey?.enabled, true, 'replacement passkey should be enabled');
    assert.equal(Number(replacementActivation.body?.rewardPoints || 0), 0, 'replacement passkey must not duplicate the reward');
    assert.ok(replacementActivation.body?.token, 'replacement passkey activation should replace the revoked session');
    sessionToken = replacementActivation.body.token;
    await assertUserPoints(database, userId, 400, 'replacement Passkey activation must preserve one-time rewards');
    await assertRewardCount(database, userId, SECURITY_PASSKEY_TASK, 1, 'replacement Passkey must keep one reward ledger row');

    const disableTotp = await request('/api/user/2fa/disable', {
      method: 'POST',
      token: sessionToken,
      body: {
        code: firstTotp.enabled.body.recoveryCodes[2],
        currentPassword: password
      }
    });
    expectStatus(disableTotp, 200, 'TOTP disable');
    assert.equal(disableTotp.body?.two_factor_enabled, false);
    assert.ok(disableTotp.body?.token, 'TOTP disable should replace the revoked session');
    sessionToken = disableTotp.body.token;

    const secondTotp = await enableTotp(sessionToken, password);
    assert.equal(Number(secondTotp.enabled.body?.rewardPoints || 0), 0, 'TOTP re-enable must not duplicate the reward');
    assert.ok(secondTotp.enabled.body?.token, 'TOTP re-enable should replace the revoked session');
    assert.ok(secondTotp.enabled.body?.recoveryCodes?.length >= 1, 'TOTP re-enable should rotate recovery codes');
    sessionToken = secondTotp.enabled.body.token;
    await assertUserPoints(database, userId, 400, 'security rewards must remain one-time after disable and re-enable');
    await assertRewardCount(database, userId, SECURITY_PASSKEY_TASK, 1, 'passkey reward row must remain unique');
    await assertRewardCount(database, userId, SECURITY_TOTP_TASK, 1, 'TOTP reward row must remain unique');

    await checkQrTotp(database, userId, replacementAuthenticator, secondTotp.secret);
    const accountDelete = await request('/api/user/account', {
      method: 'DELETE',
      token: sessionToken,
      body: {
        currentPassword: password,
        confirmation: 'DELETE',
        twoFactorCode: secondTotp.enabled.body.recoveryCodes[0]
      }
    });
    expectStatus(accountDelete, 200, 'account deletion after Passkey and TOTP setup');

    const userRow = await dbGet(database, 'SELECT id FROM users WHERE id = ?', [userId]);
    assert.equal(userRow, null, 'account deletion should remove the user');
    for (const table of ['webauthn_user_handles', 'webauthn_credentials', 'user_reauth_grants']) {
      const row = await dbGet(database, `SELECT COUNT(*) AS count FROM ${table} WHERE user_id = ?`, [userId]);
      assert.equal(Number(row?.count || 0), 0, `account deletion should remove user rows from ${table}`);
    }
    const challengeRows = await dbGet(
      database,
      'SELECT COUNT(*) AS count FROM webauthn_challenges WHERE user_id = ?',
      [userId]
    );
    assert.equal(Number(challengeRows?.count || 0), 0, 'account deletion should remove user-bound WebAuthn challenges');

    console.log('passkey-regression ok: lifecycle, replay, concurrency, counter, device, rewards, and cleanup checks');
  } finally {
    await closeDatabase(database);
    await stopServer();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`passkey-regression failed: ${message}`);
  process.exitCode = 1;
});
