'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, test } = require('node:test');
const vm = require('node:vm');
const express = require('express');
const { chromium, webkit } = require('playwright');
const sqlite3 = require('sqlite3');

const root = path.resolve(__dirname, '..');
const serverSource = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const appSource = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
const signerSource = fs.readFileSync(path.join(root, 'lib/crf-signature.js'), 'utf8');
const publicRoot = path.join(root, 'public');
const auth = { Authorization: 'Bearer fixture-owner' };
const messages = [
    { role: 'user', content: 'Plan a weekend trip.' },
    { role: 'assistant', content: 'Take the local train.' }
];
const prefixes = ['', '/beta', '/preview/rai'];
const fixtures = new Map();
let temp, listener, origin;

function section(source, start, end) {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `Missing source section ${start}`);
    return source.slice(from, to);
}

const browserHelpers = [
    section(appSource, 'function getRaiWebBasePath()', 'const RAI_APP_VERSION'),
    section(appSource, 'function trackUserAuthRequest(', 'function invalidateUserAuthAsyncWork('),
    section(appSource, 'function sessionApi(', 'async function savePinnedOrder(')
].join('\n');

function sqliteCall(db, method, ...args) {
    return new Promise((resolve, reject) => db[method](...args, (error, result) => {
        if (error) reject(error);
        else resolve(result);
    }));
}

async function installFixture(app, prefix, index) {
    const keyDir = fs.mkdtempSync(path.join(temp, 'deployment-'));
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    fs.writeFileSync(path.join(keyDir, 'crf-sign-key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    fs.writeFileSync(path.join(keyDir, 'crf-sign-pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
    const verifyUrl = `${origin}${prefix}/verify`;
    const signerModule = { exports: {} };
    vm.runInNewContext(signerSource, {
        require, module: signerModule, Buffer,
        process: { env: { CRF_SIGN_KEY_DIR: keyDir, CRF_SIGN_KEY_ID: `fixture-${index}`, ...(prefix && { CRF_VERIFY_URL: verifyUrl }) } }
    }, { filename: 'lib/crf-signature.js' });

    const dbPath = path.join(keyDir, 'fixture.db');
    const db = new sqlite3.Database(dbPath);
    const transactionDb = new sqlite3.Database(dbPath);
    const router = express.Router();
    const fixture = { db, transactionDb, verifyUrl, seals: [], failures: [], dropResponse: false };
    fixture.verifyLink = prefix ? verifyUrl : 'https://rai.rick.sarl/verify';
    fixtures.set(prefix, fixture);
    await sqliteCall(db, 'exec', `
        PRAGMA foreign_keys = ON;
        CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id INTEGER, title TEXT, model TEXT, is_archived INTEGER, updated_at TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT REFERENCES sessions(id), role TEXT, content TEXT, model TEXT, created_at TEXT);
    `);
    await sqliteCall(transactionDb, 'exec', 'PRAGMA foreign_keys = ON');
    fixture.title = `周末 ${index + 2} < 5 & Café`;
    await sqliteCall(db, 'run', 'INSERT INTO sessions (id, user_id, title, model) VALUES (?, ?, ?, ?)',
        ['fixture-session', 1, fixture.title, 'local-model']);
    for (const message of messages) {
        await sqliteCall(db, 'run', 'INSERT INTO messages (session_id, role, content) VALUES (?, ?, ?)',
            ['fixture-session', message.role, message.content]);
    }

    router.use('/api/crf/import', (req, res, next) => {
        if (fixture.dropResponse) {
            fixture.dropResponse = false;
            res.json = () => res.destroy();
        }
        next();
    });
    const dependencies = {
        app: router, db, transactionDb, crypto, crfSignature: signerModule.exports,
        console: { error: (...args) => fixture.failures.push(args) },
        sanitizeReportContext: error => error.message,
        sanitizeGeneratedConversationTitle: title => title,
        ensureSessionKindColumnPromise: null,
        databaseSchemaReady: Promise.resolve(), transactionDbReady: Promise.resolve(),
        transactionDbClosing: false, transactionTail: Promise.resolve(),
        authLimiter: (req, res, next) => next(),
        authenticateToken(req, res, next) {
            const userId = { 'Bearer fixture-owner': 1, 'Bearer fixture-other': 2 }[req.headers.authorization];
            if (!userId) return res.sendStatus(401);
            req.user = { userId };
            next();
        },
        scheduleConversationIntegritySeal(sessionId, userId) {
            fixture.seals.push({ sessionId, userId, messages: sqliteCall(db, 'all',
                'SELECT role, content FROM messages WHERE session_id = ? ORDER BY id', [sessionId]) });
        }
    };
    const routes = vm.compileFunction([
        section(serverSource, 'function dbGetAsync(', 'function withSensitiveAccountMutation('),
        section(serverSource, 'async function ensureColumnExists(', 'async function ensureFlowSessionIdColumn('),
        section(serverSource, "app.get('/api/crf/public-key'", '// 公开验证页')
    ].join('\n'), Object.keys(dependencies), { filename: 'server.js' });
    routes(...Object.values(dependencies));

    router.get('/verify', (req, res) => res.sendFile('verify.html', { root: publicRoot }));
    router.get('/', (req, res) => res.send(`<!doctype html><button id="menu">Session menu</button><script>
        const RAI_IS_TAURI_DESKTOP = false;
        const RUNTIME_PUBLIC_BASE_URL = ${JSON.stringify(`${origin}${prefix}`)};
        const userAuthRequestControllers = new Set();
        const appState = { token: 'fixture-owner', authEpoch: 0, language: 'en', currentSession: { id: 'fixture-session' } };
        ${browserHelpers}
        function isChineseLanguage() { return false; }
        function closeSessionMenu() { document.querySelector('.session-context-menu')?.remove(); }
        document.querySelector('#menu').onclick = () => {
            const menu = document.createElement('div');
            menu.className = 'session-context-menu';
            menu.dataset.sessionId = 'fixture-session';
            document.body.append(menu);
        };
        </script><script src="crf-ui.js"></script>`));
    router.use(express.static(publicRoot));
    app.use(prefix || '/', router);
}

before(async () => {
    temp = fs.mkdtempSync(path.join(root, '.rai-crf-regression-'));
    const app = express();
    app.use(express.json());
    await new Promise(resolve => { listener = app.listen(0, '127.0.0.1', resolve); });
    origin = `http://127.0.0.1:${listener.address().port}`;
    // Forward longer base paths first, as the reverse proxy strips the deployment prefix.
    for (const prefix of [...prefixes].reverse()) await installFixture(app, prefix, prefixes.indexOf(prefix));
});

after(async () => {
    listener?.closeAllConnections();
    if (listener) await new Promise(resolve => listener.close(resolve));
    for (const { db, transactionDb } of fixtures.values()) {
        await Promise.all([sqliteCall(db, 'close'), sqliteCall(transactionDb, 'close')]);
    }
    if (temp) {
        assert.equal(path.dirname(fs.realpathSync(temp)), fs.realpathSync(root));
        fs.rmSync(temp, { recursive: true, force: true });
    }
});

function importFile(prefix, content, headers = auth) {
    return fetch(`${origin}${prefix}/api/crf/import`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content })
    });
}

async function assertImportCounts(fixture, count) {
    const sessions = await sqliteCall(fixture.db, 'all', 'SELECT * FROM sessions WHERE id != ? ORDER BY rowid', ['fixture-session']);
    const { total } = await sqliteCall(fixture.db, 'get', 'SELECT count(*) AS total FROM messages');
    assert.equal(sessions.length, count);
    assert.equal(total, (1 + count) * messages.length);
    assert.equal(fixture.seals.length, count);
    for (const [index, session] of sessions.entries()) {
        const seal = fixture.seals[index];
        assert.equal(session.id, seal.sessionId);
        assert.equal(session.user_id, seal.userId);
        assert.equal(session.session_kind, 'chat');
        assert.deepEqual(await seal.messages, messages);
    }
    return sessions;
}

async function selectFile(page, button, name, text) {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button.click()]);
    await chooser.setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
}

test('CRF import rolls back a failed write, seals committed rows, and keeps explicit imports separate', async () => {
    const prefix = '/beta';
    const fixture = fixtures.get(prefix);
    const exportUrl = `${origin}${prefix}/api/sessions/fixture-session/export-crf`;
    const response = await fetch(exportUrl, { headers: auth });
    assert.equal(response.status, 200);
    const { content } = await response.json();
    await sqliteCall(fixture.db, 'exec', `CREATE TRIGGER fixture_write_failure BEFORE INSERT ON messages
        WHEN NEW.role = 'assistant' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;`);
    const failed = await importFile(prefix, content);
    assert.equal(failed.status, 500);
    assert.equal((await failed.json()).error, 'import_failed');
    assert.match(fixture.failures[0][1], /fixture write failure/);
    await assertImportCounts(fixture, 0);
    await sqliteCall(fixture.db, 'exec', 'DROP TRIGGER fixture_write_failure');

    const retry = await importFile(prefix, content);
    assert.equal(retry.status, 200);
    const first = await retry.json();
    assert.equal(first.verification.status, 'valid');
    assert.equal((await assertImportCounts(fixture, 1))[0].id, first.sessionId);

    fixture.dropResponse = true;
    await assert.rejects(importFile(prefix, content), TypeError);
    const committed = await assertImportCounts(fixture, 2);
    // A new POST after a lost response is an explicit new import of the file.
    const repeated = await importFile(prefix, content);
    assert.equal(repeated.status, 200);
    const second = await repeated.json();
    assert.ok(committed.every(session => session.id !== second.sessionId));

    const legacyText = content.split('\n').filter(line => !line.startsWith('<!-- crf-signature:')).join('\n')
        .replace('<!-- source: official -->', '<!-- source: thirdparty -->');
    const otherAccount = await importFile(prefix, legacyText, { Authorization: 'Bearer fixture-other' });
    assert.equal(otherAccount.status, 200);
    const otherImport = await otherAccount.json();
    assert.deepEqual(otherImport.verification, { status: 'unsigned', source: 'thirdparty' });
    const sessions = await assertImportCounts(fixture, 4);
    assert.deepEqual(sessions.map(session => session.user_id), [1, 1, 1, 2]);
    assert.equal(sessions[3].id, otherImport.sessionId);
    const otherExport = await fetch(exportUrl.replace('fixture-session', otherImport.sessionId), { headers: auth });
    assert.equal(otherExport.status, 404);
    await assertImportCounts(fixtures.get(''), 0);
});

for (const engine of [chromium, webkit]) {
    test(`${engine.name()} CRF menu and independent verifier use the deployed base path`, async (t) => {
        const browser = await engine.launch({ downloadsPath: temp });
        t.after(() => browser.close());
        for (const prefix of prefixes) await t.test(prefix || '/', async () => {
            const fixture = fixtures.get(prefix);
            const startCount = fixture.seals.length;
            const page = await browser.newPage();
            page.setDefaultTimeout(5000);
            const base = `${origin}${prefix}`;
            const requests = [];
            page.on('request', request => {
                const pathname = new URL(request.url()).pathname;
                if (pathname.includes('/api/')) requests.push([request.method(), pathname, request.headers().authorization]);
            });
            try {
                await page.goto(`${base}/`);
                const menu = page.getByRole('button', { name: 'Session menu' });
                const exportButton = page.getByRole('button', { name: 'Export CRF' });
                const importButton = page.getByRole('button', { name: 'Import CRF' });
                let text;
                for (let i = 0; i < 2; i++) {
                    await menu.click();
                    const [download] = await Promise.all([page.waitForEvent('download'), exportButton.click()]);
                    text = fs.readFileSync(await download.path(), 'utf8');
                    assert.ok(text.includes(`<!-- crf-verify: ${fixture.verifyLink} -->`));
                }
                const jsonExport = await fetch(`${base}/api/sessions/fixture-session/export-crf?format=json`, { headers: auth });
                assert.equal(jsonExport.status, 200);
                const { content: jsonText } = await jsonExport.json();
                assert.equal(JSON.parse(jsonText).crf_verify, fixture.verifyLink);

                await page.goto(fixture.verifyUrl);
                const file = page.locator('#file');
                async function verify(name, content, status) {
                    await selectFile(page, page.locator('#drop'), name, content);
                    await page.locator(`#result .badge.${status}`).waitFor({ state: 'visible' });
                    assert.equal(await file.inputValue(), '');
                    assert.equal(await page.locator('#err').isVisible(), false);
                }
                function metadata() {
                    return page.locator('#result .meta > div').evaluateAll(rows => rows.map(row => [
                        row.firstElementChild.textContent, row.lastChild.nodeType, row.lastChild.textContent
                    ]));
                }
                const expectedMetadata = [
                    ['标题', 3, `：${fixture.title}`], ['模型', 3, '：local-model'], ['来源', 3, '：official']
                ];
                await verify('round-trip.crf', text, 'ok');
                assert.deepEqual((await metadata()).slice(0, 3), expectedMetadata);
                await verify('round-trip.crf', text.replace(messages[1].content, 'Take the morning train.'), 'bad');
                assert.deepEqual((await metadata()).slice(0, 3), expectedMetadata);
                await page.goto(`${base}/verify.html`);
                await verify('round-trip.json', jsonText, 'ok');
                assert.deepEqual((await metadata()).slice(0, 3), expectedMetadata);
                await verify('external.json', JSON.stringify({ title: '旅'.repeat(250), model: { name: 'local' }, messages }), 'warn');
                assert.deepEqual(await metadata(), [['标题', 3, `：${'旅'.repeat(240)}…`]]);

                await page.goto(`${base}/`);
                for (const [name, content] of [['round-trip.crf', text], ['round-trip.crf', text], ['round-trip.json', jsonText]]) {
                    await menu.click();
                    const imported = page.waitForResponse(response => response.request().method() === 'POST');
                    await selectFile(page, importButton, name, content);
                    const result = await imported;
                    assert.equal(result.status(), 200);
                    const reload = page.waitForEvent('load');
                    assert.match(await page.locator('#crfToast').textContent(), /导入成功/);
                    await reload;
                }
                if (prefix === '/beta') {
                    await page.evaluate(() => {
                        const readFile = File.prototype.text;
                        File.prototype.text = async function () {
                            const content = await readFile.call(this);
                            appState.authEpoch++;
                            appState.token = 'fixture-other';
                            return content;
                        };
                    });
                    await menu.click();
                    await selectFile(page, importButton, 'round-trip.crf', text);
                    await page.waitForFunction(() => appState.authEpoch === 1);
                }
                const sessions = await assertImportCounts(fixture, startCount + 3);
                assert.ok(sessions.slice(-3).every(session => session.user_id === 1));
                assert.deepEqual(requests, [
                    ...Array(2).fill(['GET', `${prefix}/api/sessions/fixture-session/export-crf`, auth.Authorization]),
                    ...Array(3).fill(['GET', `${prefix}/api/crf/public-key`, undefined]),
                    ...Array(3).fill(['POST', `${prefix}/api/crf/import`, auth.Authorization])
                ]);
            } finally {
                await page.close();
            }
        });
    });
}
