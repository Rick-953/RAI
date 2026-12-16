'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');

async function allocatePort() {
  const listener = net.createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function checkBoot(root, envFile, baseUrl, databasePath) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => (
    /^(path|systemroot|windir|temp|tmp|tmpdir)$/i.test(key)
  )));
  const child = spawn(process.execPath, [`--env-file=${envFile}`, 'server.js'], { cwd: root, env });
  const closed = once(child, 'close');
  let logs = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => { logs = (logs + chunk).slice(-24_000); });
  }
  try {
    const deadline = Date.now() + 45_000;
    let response;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      response = await fetch(`${baseUrl}/api/version`, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
      if (response?.ok) break;
      await delay(100);
    }
    assert.ok(response?.ok, 'Packaged server must reach /api/version');
    const version = await response.json();
    assert.equal(version.success, true);
    assert.equal(version.version, require(path.join(root, 'package.json')).version);
    const index = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
    assert.equal(version.build, index.match(/src="app\.js\?v=([^"]+)"/)[1]);

    const staticAssets = {
      '/': 'index.html', '/index.html': 'index.html', '/UWP-SignUP': 'uwp-signup.html',
      '/verify': 'verify.html', '/app.js': 'app.js', '/styles.css': 'styles.css', '/sw.js': 'sw.js'
    };
    for (const [asset, filename] of Object.entries(staticAssets)) {
      const staticResponse = await fetch(`${baseUrl}${asset}`, { signal: AbortSignal.timeout(5_000) });
      assert.equal(staticResponse.status, 200, asset);
      const file = path.join(root, 'public', filename);
      assert.deepEqual(Buffer.from(await staticResponse.arrayBuffer()), fs.readFileSync(file), asset);
    }

    for (const asset of ['verify.js', 'connection-worker.js', 'reference/fip1-core.wasm', 'reference/LICENSE', 'reference/NOTICE']) {
      const verifier = await fetch(`${baseUrl}/_fip/${asset}`, { signal: AbortSignal.timeout(5_000) });
      assert.equal(verifier.status, 200, asset);
      assert.deepEqual(Buffer.from(await verifier.arrayBuffer()), fs.readFileSync(path.join(root, 'experiments/fip1', asset)), asset);
    }

    const database = new DatabaseSync(databasePath, { readOnly: true, timeout: 5_000 });
    try {
      const user = database.prepare('SELECT username, session_version FROM users WHERE id = 42').get();
      assert.equal(user?.username, 'legacy-release-fixture');
      assert.equal(user.session_version, 1, 'Migration must add and default session_version');
      assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally {
      database.close();
    }
    console.log(`Packaged Web ${version.version} (${version.build}) passed static asset and SQLite checks`);
  } catch (error) {
    console.error(logs);
    throw error;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.race([closed, delay(5_000, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

async function main() {
  const root = path.resolve(process.argv[2]);
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rai-web-runtime-'));
  const secret = () => randomBytes(32).toString('hex');
  try {
    const databasePath = path.join(temp, 'release.sqlite');
    const database = new DatabaseSync(databasePath);
    try {
      database.exec(`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
          username TEXT, avatar_url TEXT, created_at DATETIME, last_login DATETIME
        );
        INSERT INTO users (id, email, password_hash, username)
        VALUES (42, 'release@example.test', 'fixture', 'legacy-release-fixture');
      `);
    } finally {
      database.close();
    }
    const totpKey = path.join(temp, 'totp');
    const pepperKey = path.join(temp, 'pepper');
    fs.writeFileSync(totpKey, secret(), { mode: 0o600 });
    fs.writeFileSync(pepperKey, secret(), { mode: 0o600 });
    const port = await allocatePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const bcrypt = require(path.join(root, 'node_modules/bcrypt'));
    const config = {
      NODE_ENV: process.platform === 'win32' ? 'test' : 'production',
      HOST: '127.0.0.1', PORT: port, TRUST_PROXY: 'loopback',
      PUBLIC_BASE_URL: baseUrl, CORS_ORIGINS: baseUrl,
      JWT_SECRET: secret(), ADMIN_JWT_SECRET: secret(), ADMIN_PASSWORD_HASH: bcrypt.hashSync(secret(), 10),
      RAI_TOTP_ENCRYPTION_KEY_FILE: totpKey, RAI_REFRESH_TOKEN_PEPPER_FILE: pepperKey,
      RAI_DB_PATH: databasePath, RAI_RUNTIME_REPORT_PATH: path.join(temp, 'runtime.md'),
      RAI_DEFAULT_DOMAIN_NOTICE_ENABLED: 'false', RAI_DOCUMENT_PARSER_ENABLED: 'false', AGENT_HARD_DISABLE: '1'
    };
    if (config.NODE_ENV === 'production') {
      // Production reads these files on startup even when no chat providers are exercised.
      for (const gateway of ['FAST', 'CLAUDE']) {
        const keyFile = path.join(temp, `${gateway.toLowerCase()}-gateway`);
        fs.writeFileSync(keyFile, secret(), { mode: 0o600 });
        config[`RAI_${gateway}_GATEWAY_API_KEY_FILE`] = keyFile;
        config[`RAI_${gateway}_GATEWAY_BASE_URL`] = 'https://gateway.invalid/v1';
      }
    }
    const envFile = path.join(temp, '.env');
    fs.writeFileSync(envFile, Object.entries(config).map(([key, value]) => `${key}="${value}"\n`).join(''), { mode: 0o600 });
    await checkBoot(root, envFile, baseUrl, databasePath);
    await checkBoot(root, envFile, baseUrl, databasePath);
  } finally {
    const resolved = fs.realpathSync(temp);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('rai-web-runtime-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
