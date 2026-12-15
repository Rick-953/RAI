'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const metrics = path.resolve(__dirname, '../../../metrics/astra-audio');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const ROOT = path.resolve(__dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const secret = () => crypto.randomBytes(48).toString('base64url');
async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}
async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
}
async function freePort() { const server = http.createServer(); await listen(server); const port = server.address().port; await closeServer(server); return port; }
async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  for (let i = 0; i < 100 && child.exitCode === null; i++) await delay(50);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function cxUploads(base, headers, observations, temp) {
  const model = 'gpt-6.3-astra';
  const uploadHeaders = new Headers(headers);
  uploadHeaders.delete('Content-Type');
  const post = (route, body) => fetch(base + route, { method: 'POST', headers, body: JSON.stringify(body) });
  for (const [format, mimeType] of [['wav', 'audio/wav'], ['mp3', 'audio/mpeg'], ['flac', 'audio/flac']]) {
    const bytes = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
      'sine=frequency=440:sample_rate=16000:duration=0.25', '-f', format, 'pipe:1'],
      { cwd: temp, windowsHide: true, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: temp, TMP: temp } });
    const fileName = 'cx-tone.' + format;
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: mimeType }), fileName);
    const upload = await fetch(base + '/api/upload', { method: 'POST', headers: uploadHeaders, body: form });
    const result = await upload.json();
    assert.equal(upload.status, 200, JSON.stringify(result));
    const { filename: fileId, filePath, fileType, originalName, size } = result.file;
    assert.ok(fileId && fileId !== fileName);
    assert.equal(filePath, '/api/uploads/' + fileId);
    assert.deepEqual([fileType, originalName, size], [mimeType, fileName, bytes.length]);
    // ChatPage assigns the upload's filename and path. ChatService sends no local data.
    const attachment = { type: 'audio', fileName, originalName, mimeType, size, fileId, filePath };
    const { sessionId } = await (await post('/api/sessions', { title: 'CX audio', model })).json();
    assert.ok(sessionId);
    const start = observations.length;
    const response = await post('/api/chat/stream', {
      sessionId, model, internetMode: false, thinkingMode: false, memoryMode: 'normal', agentMode: 'off',
      client_file_execution: true, client_agent_mode: false, workdir_configured: false,
      messages: [{ role: 'user', content: 'Describe the tone.', attachments: [attachment] }]
    });
    const raw = await response.text();
    const calls = observations.slice(start).filter(call => !call.auxiliary);
    if (format === 'flac') {
      assert.equal(response.status, 400, raw);
      assert.equal(JSON.parse(raw).code, 'audio_format_unsupported', raw);
      assert.equal(calls.length, 0);
      console.log('CX FLAC rejected before Astra dispatch: audio_format_unsupported');
      continue;
    }
    assert.equal(response.status, 200, raw);
    assert.match(raw, /Mock audio response/);
    assert.equal(calls.length, format === 'wav' ? 2 : 1);
    const data = bytes.toString('base64');
    for (const { url, body } of calls) {
      assert.equal(url, '/v1/chat/completions');
      assert.equal(body.model, model);
      const parts = body.messages.flatMap(m => Array.isArray(m.content) ? m.content : []);
      assert.deepEqual(parts.filter(p => p.type === 'input_audio'), [{ type: 'input_audio', input_audio: { data, format } }]);
    }
    console.log('CX', mimeType, size, 'bytes matched on', calls.length, 'Astra attempt(s)');
  }
}

async function runtimeTests() {
  const bcrypt = require('bcrypt');
  const sqlite3 = require('sqlite3');
  const openDb = filename => new Promise((resolve, reject) => { const db = new sqlite3.Database(filename, error => error ? reject(error) : resolve(db)); });
  const run = (db, sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, function (error) { error ? reject(error) : resolve(this); }));
  const all = (db, sql, params = []) => new Promise((resolve, reject) => db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows)));
  const closeDb = db => new Promise(resolve => db.close(resolve));
  fs.mkdirSync(metrics, { recursive: true });
  const temp = fs.mkdtempSync(path.join(metrics, 'rai-audio-'));
  let retry = true;
  const observations = [];
  let child, db, logs = '';
  const provider = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (!body.stream && body.model === 'deepseek-flash') {
      observations.push({ auxiliary: true, body });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: 'Audio test' } }] }));
      return;
    }
    observations.push({ url: req.url, body });
    if (retry) { retry = false; res.writeHead(429); res.end(); return; }
    res.setHeader('Content-Type', 'text/event-stream');
    res.write('data: {"choices":[{"delta":{"reasoning_content":"processing"}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"Mock audio response"},"finish_reason":"stop"}]}\n\n');
    res.end('data: [DONE]\n\n');
  });
  const providerBase = await listen(provider);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const database = path.join(temp, 'isolated.db');
  try {
    // Uploads resolve relative to __dirname. Keep all writes in the disposable copy.
    for (const item of ['server.js', 'package.json', 'agent', 'lib', 'public', 'skills', 'experiments/fip1', 'crf-signature.js', 'user-session-token.js']) {
      fs.cpSync(path.join(ROOT, item), path.join(temp, item), { recursive: true });
    }
    child = spawn(process.execPath, ['-e', "require('./lib/gpt-gateway').readGatewayApiKeyFile = () => 'mock'; require('./server.js');"], { cwd: temp, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: {
      NODE_PATH: path.join(ROOT, 'node_modules'), PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: temp, TMP: temp, NODE_ENV: 'test', NODE_OPTIONS: '', BIND_HOST: '127.0.0.1', HOST: '127.0.0.1', PORT: String(port), TRUST_PROXY: 'false',
      JWT_SECRET: secret(), ADMIN_JWT_SECRET: secret(), ADMIN_PASSWORD_HASH: await bcrypt.hash(secret(), 6),
      RAI_TOTP_ENCRYPTION_KEY: secret(), RAI_REFRESH_TOKEN_PEPPER: secret(), RAI_DB_PATH: database,
      RAI_RUNTIME_REPORT_PATH: path.join(temp, 'runtime.md'), PUBLIC_BASE_URL: base, CORS_ORIGINS: base,
      RAI_DEFAULT_DOMAIN_NOTICE_ENABLED: 'false', RAI_DOCUMENT_PARSER_ENABLED: 'false',
      RAI_CHAT_QUOTA_PER_MINUTE: '100', RAI_CHAT_QUOTA_PER_5H: '100', RAI_CHAT_QUOTA_PER_WEEK: '100',
      ZTX6D_FORCE_DISABLED: 'true', RAI_ZTX6D_FORCE_DISABLED: 'true', AGENT_HARD_DISABLE: '1',
      TAVILY_API_KEY: '', SILICONFLOW_API_KEY: '', OPENROUTER_API_KEY: '', GOOGLE_GEMINI_API_KEY: '',
      RAI_GPT_GATEWAY_API_KEY_FILE: 'mock', RAI_GPT_PRIMARY_API_KEY_FILE: 'mock',
      RAI_GPT_GATEWAY_BASE_URL: providerBase + '/v1', RAI_GPT_PRIMARY_BASE_URL: providerBase + '/v1', RAI_FAST_GATEWAY_API_KEY_FILE: '', RAI_DEEPSEEK_FAST_API_KEY_FILE: '',
      RAI_CLAUDE_GATEWAY_API_KEY_FILE: '', DEEPSEEK_API_KEY: secret(),
      RAI_TEST_DEEPSEEK_CHAT_COMPLETIONS_URL: `${providerBase}/v1/chat/completions`
    } });
    const capture = value => { logs = (logs + value).slice(-40000); };
    child.stdout.on('data', capture); child.stderr.on('data', capture);
    for (let i = 0; i < 450; i++) {
      if (child.exitCode !== null) throw new Error('Server exited: ' + logs);
      try { if ((await fetch(base + '/api/version')).ok) break; } catch (_) {}
      if (i === 449) throw new Error('Server readiness timeout');
      await delay(100);
    }
    db = await openDb(database);
    async function loginFixture() {
      const email = `audio-${crypto.randomBytes(5).toString('hex')}@local.test`;
      const password = secret() + 'Z9!';
      await run(db, `INSERT INTO users (email, password_hash, username, email_verified, email_verified_at, points, session_version, password_policy_version)
        VALUES (?, ?, 'Audio Test', 1, CURRENT_TIMESTAMP, 100000, 1, 1)`, [email, await bcrypt.hash(password, 6)]);
      const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
      const identity = await login.json(); assert.equal(login.status, 200); assert.ok(identity.token);
      return { Authorization: 'Bearer ' + identity.token, 'Content-Type': 'application/json' };
    }
    const headers = await loginFixture();
    const availability = await (await fetch(base + '/api/model-availability')).json();
    const astra = availability.models.find(model => model.id === 'gpt-6.3-astra');
    assert.ok(astra.enabled && astra.supportsAudio);
    assert.deepEqual(astra.audioFormats, ['wav', 'mp3']);
    for (const size of [0, 20 * 1024 * 1024 + 1]) {
      const rejected = await fetch(base + '/api/uploads/sessions', { method: 'POST', headers,
        body: JSON.stringify({ fileName: 'clip.wav', mimeType: 'audio/wav', size }) });
      assert.equal(rejected.status, size ? 413 : 400);
      assert.equal((await rejected.json()).code, 'audio_size_invalid');
    }
    const sessionResponse = await fetch(base + '/api/sessions', { method: 'POST', headers, body: JSON.stringify({ title: 'Audio test', model: 'deepseek-v4.1-flash' }) });
    const session = await sessionResponse.json(); assert.ok(session.sessionId, JSON.stringify(session));
    const chat = async fields => {
      const response = await fetch(base + '/api/chat/stream', { method: 'POST', headers, body: JSON.stringify({
        sessionId: session.sessionId, model: 'deepseek-v4.1-flash', internetMode: false, memoryMode: 'off', uiLanguage: 'en',
        messages: [{ role: 'user', content: 'Audio test prompt' }], ...fields
      }) });
      return { status: response.status, raw: await response.text() };
    };
    const data = Buffer.from('524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000100', 'hex').toString('base64');
    const clip = { type: 'audio', fileName: 'clip.wav', mimeType: 'audio/x-wav', data };
    const messages = [{ role: 'user', content: '', attachments: [clip] }];
    const unsupported = await chat({ model: 'gpt-6.2-sol', messages });
    assert.equal(unsupported.status, 400, unsupported.raw);
    const invalid = await chat({ model: 'gpt-6-astra', messages: [{ ...messages[0], attachments: [{ ...clip, data: 'bad' }] }] });
    assert.equal(invalid.status, 400, invalid.raw);
    assert.equal(observations.length, 0);
    const first = await chat({ model: 'gpt-6-astra', messages });
    assert.match(first.raw, /Mock audio response/);
    assert.equal(observations.filter(call => !call.auxiliary).length, 2);
    const historyResponse = await fetch(base + '/api/sessions/' + session.sessionId + '/messages', { headers });
    const history = await historyResponse.json();
    const original = history.find(row => row.role === 'user');
    assert.equal(original.attachment_refs[0].data, data);
    const replay = history.map(row => ({ role: row.role, content: row.content, attachment_refs: row.attachment_refs }));
    const next = await chat({ model: 'gpt-6.2-astra', messages: [...replay, { role: 'user', content: 'hello' }] });
    assert.match(next.raw, /Mock audio response/);
    const third = await chat({ model: 'auto', messages, skipUserSave: true });
    assert.match(third.raw, /Mock audio response/);
    const blocked = await chat({ model: 'gpt-6.3-astra', messages });
    assert.equal(blocked.status, 429, blocked.raw);
    assert.equal(JSON.parse(blocked.raw).code, 'model_chat_quota_exceeded');
    assert.equal(observations.filter(call => !call.auxiliary).length, 4);
    for (const { url, body, auxiliary } of observations) {
      if (auxiliary) {
        assert.match(body.messages[0].content, /conversation titles/);
        assert.ok(!JSON.stringify(body).includes(data));
        continue;
      }
      assert.equal(url, '/v1/chat/completions');
      assert.equal(body.model, 'gpt-6.3-astra');
      const parts = body.messages.flatMap(m => Array.isArray(m.content) ? m.content : []);
      assert.deepEqual(parts.filter(p => p.type === 'input_audio'), [{ type: 'input_audio', input_audio: { data, format: 'wav' } }]);
    }
    assert.equal((await all(db, "SELECT * FROM chat_model_turns WHERE status='completed' AND model_id='gpt-6-astra'")).length, 3);
    console.log('Astra loopback passed: empty text, 429, history reload, preset bypass, shared 3-turn quota, invalid/unsupported rejection');
    retry = true;
    const { createSoftwareClientAuth } = require('../lib/software-client-auth');
    const client = await createSoftwareClientAuth({ db }).create({ name: 'CX fixture', platform: 'windows' });
    const cxHeaders = { ...await loginFixture(), 'X-RAI-Client-Key': client.rawKey };
    await cxUploads(base, cxHeaders, observations, temp);
  } catch (error) {
    error.message += '\nIsolated server tail:\n' + logs.slice(-12000); throw error;
  } finally {
    await stopChild(child);
    if (db) await closeDb(db);
    await closeServer(provider);
    const target = fs.realpathSync(temp), base = fs.realpathSync(metrics);
    assert.ok(target.startsWith(base + path.sep) && path.basename(target).startsWith('rai-audio-'));
    fs.rmSync(target, { recursive: true, force: true });
  }
}
runtimeTests().catch(error => { console.error(error); process.exitCode = 1; });
