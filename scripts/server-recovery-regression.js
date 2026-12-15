'use strict';
// Exercise production route sections without starting Express, a provider or a file-backed database.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8').replace(/\r\n/g, '\n');

function between(start, end, text = source) {
    const a = text.indexOf(start);
    const b = text.indexOf(end, a + start.length);
    assert.ok(a >= 0 && b > a, `Missing production section ${start} -> ${end}`);
    return text.slice(a, b);
}
function productionFunction(name) {
    const match = source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^\\}$`, 'm'));
    assert.ok(match, `Missing ${name}`);
    return match[0];
}
const stream = between("app.post('/api/chat/stream'", '\n}));');
const route = (a, b) => between(a, b, stream);
const functions = [
    'cleanEnvValue', 'parseBoundedInteger', 'getAdminRuntimeSettings', 'setAdminRuntimeSettings',
    'withMainDbTransaction', 'mergeContinuationTextForStorage', 'stripInlinePromptTimeHint',
    'getPersistableUserMessageContent', 'trimStructuredTokenPrefix', 'extractLegacyTrailingTitle',
    'parseStructuredAssistantOutput', 'shouldHoldAssistantVisibleContent'
].map(productionFunction).join('\n');
const logic = new vm.Script(`
${functions}
${between('const ADMIN_RUNTIME_LIMIT_RANGES =', 'const FILE_LIBRARY_QUOTA_BYTES =')}
${between('const CANVAS_OPS_START_TOKEN =', 'function cloneFlowDefaultCanvasState(')}
${between('const INTERNAL_ASSISTANT_SECTION_TITLES =', 'function shouldHoldAssistantVisibleContent(')}
${between('const PENDING_CLIENT_TOOL_TIMEOUT_MS =', 'const CLIENT_TOOL_RESULT_ALLOWED_KEYS =')}
${between("app.post('/api/chat/stop'", "app.post('/api/chat/interject'")}
async function runTurn(input) {
    const {req, res, sessionId, lastUserMsg, skipUserSave, continuationOfRequestId, continuationPrefix,
        continuationAttempt, provider, artifacts} = input;
    const internetMode = false, thinkingMode = false, uiLanguage = 'en', flowId = null;
    const agentRuntime = {enabled: false}, actualModel = 'fixture', finalModel = 'fixture';
    const normalizedReasoningProfile = 'none', searchSources = [], promptContextTrace = null;
    const userContent = lastUserMsg.content, timeoutId = null;
    ${route('let requestId = null;', '    try {\n        const {')}
    try {
        requestId = input.id;
        ${route('const normalizedContinuationRequestId =', 'let normalizedReasoningProfile =')}
        ${route('activeRequestRegistered = true;', 'const chatQuota =')}
        ${route('const serverToolTrace = [];', '\n        if (sessionId) {')}
        generatedArtifacts.push(...artifacts);
        ${route('const persistChatAnswer =', 'const presetAnswers =')}
        if (input.variant === 'preset') {
            const presetAnswer = 'fixture preset';
            ${route('await persistChatAnswer({', 'const presetTitle =')}
            return;
        }
        if (input.variant === 'parallel') {
            let contentToSave = 'fixture parallel';
            const reasoningToSave = 'reasoning', processTraceJson = '{}';
            ${route("contentToSave = await persistChatAnswer({\n                            content: contentToSave ||", 'if (directTitle) {')}
            return;
        }
        if (input.variant === 'research') {
            let contentToSave = 'fixture research';
            const normalizedResearchMode = 'deep', reasoningContent = '', researchResult = {reasoningContent: 'research reasoning'};
            const researchSourcesJson = null, processTraceJson = '{}';
            ${route("contentToSave = await persistChatAnswer({\n                        content: contentToSave, model: finalModel", 'if (extractedTitle) {')}
            return;
        }
        ${route("let fullContent = '';", 'if (enableResearchDebate) {')}
        const localOutcome = (localResult) => {
            const toolName = 'fixture_tool', toolCall = {id:'call-one'};
            ${route('const unknown = localResult', 'if (unknown) break;')}
        };
        liveStreamState = sessionId ? {sessionId, status:'running'} : null;
        try {
            await provider({emitStructuredAssistantChunk, createChatAbortController, localOutcome,
                createClientToolPending, resolveClientToolPending, emitTrackedToolStatus, requestId});
        ${stream.slice(stream.lastIndexOf('} catch (fetchError) {'))}
}
`, {filename: 'isolated-server-recovery.js'});

function fixture(t) {
    const sql = new DatabaseSync(':memory:');
    t.after(() => sql.close());
    sql.exec(`
        CREATE TABLE admin_runtime_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT, updated_at TEXT);
        CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id INTEGER, updated_at TEXT);
        INSERT INTO sessions VALUES('chat', 1, NULL), ('other', 2, NULL);
        CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT REFERENCES sessions(id), role TEXT, content TEXT,
            request_id TEXT, attachments TEXT, reasoning_content TEXT, model TEXT, enable_search INTEGER,
            thinking_mode INTEGER, internet_mode INTEGER, sources TEXT, process_trace TEXT, created_at TEXT);
        CREATE TABLE active_requests(id TEXT PRIMARY KEY, user_id INTEGER, is_cancelled INTEGER DEFAULT 0);
    `);
    const run = (query, params = []) => sql.prepare(query).run(...params);
    const get = (query, params = []) => sql.prepare(query).get(...params);
    const all = (query, params = []) => sql.prepare(query).all(...params);
    const cleanups = [], settlements = [], broadcasts = [], events = [];
    const req = Object.assign(new EventEmitter(), {user: {userId: 1}});
    const res = Object.assign(new EventEmitter(), {
        write(data) {
            assert.ok(!this.writableEnded && !this.destroyed, 'write after close');
            events.push(JSON.parse(data.slice(6)));
        },
        end() { this.writableEnded = true; }
    });
    let stopHandler;
    const context = vm.createContext({
        console: { log() {}, warn() {}, error() {} }, process: {env: {}},
        setTimeout, clearTimeout, setInterval, clearInterval, AbortController,
        FREE_CONCURRENT_REQUESTS_DEFAULT: 1, PRO_MAX_CONCURRENT_REQUESTS_DEFAULT: 4,
        SELECTION_EXPLANATION_MODEL_ID: 'fixture', parseBooleanEnv: (_, fallback) => fallback,
        MODEL_REASONING_SETTING_KEYS: ['smart_reasoning_profile'], MODEL_ROUTING_SETTING_KEYS: ['smart_default_model'],
        normalizeRuntimeModelSettingValue: (_, value) => value, ensureAdminModelCatalog() {},
        dbAllAsync: all, transactionDbRunAsync: run, transactionDbGetAsync: get, transactionDbAllAsync: all,
        enqueueMainDbTransaction: operation => Promise.resolve().then(operation),
        db: {
            get(query, params, callback) { callback(null, get(query, params)); },
            run(query, params, callback) { callback.call(run(query, params), null); }
        },
        app: { post(_url, _auth, handler) { stopHandler = handler; } }, authenticateToken() {},
        activeChatCancellations: new Map(), activeRequestInterjections: new Map(),
        createChatStreamUsage: () => ({}), chatModelQuotaContext: {getStore: () => null},
        attachmentOriginalContentByMessage: new WeakMap(), buildStoredMessageAttachments: items => items,
        sanitizeClientMessageContent: value => value, sanitizeGeneratedConversationTitle: value => value,
        scheduleFallbackConversationTitleUpdate() {}, updateSessionOrFlowTitleAndEmit() {},
        scheduleConversationIntegritySeal() {}, persistSessionStreamDraft() {}, cleanupSessionStreamState() {},
        broadcastSessionStreamState: (_, type) => broadcasts.push(type),
        settleChatModelTurn: async success => { settlements.push(success); },
        cleanupFailedChatGeneratedImagesBestEffort: async ({cause}) => cleanups.push(cause),
        audit() {}, formatPrivateLogFingerprint: () => '', sanitizeReportContext: () => '',
        writeIncompleteAnswer: require('../lib/chat-stream-fallback').writeIncompleteAnswer
    });
    logic.runInContext(context);
    const id = 'req_1_0123456789abcdef';
    function stop(requestId = id, userId = 1) {
        const response = { code: 200, status(code) { this.code = code; return this; }, json() {} };
        stopHandler({body: {requestId}, user: {userId}}, response);
        return response.code;
    }
    async function turn(provider, options = {}) {
        let fixtureError;
        async function exerciseProvider(api) {
            try {
                await provider(api);
            } catch (error) {
                // The route intentionally absorbs provider errors, never test assertions.
                if (error.name !== 'AbortError') fixtureError = error;
                throw error;
            }
        }
        const input = {
            id, req, res, provider:exerciseProvider, sessionId: 'chat', artifacts: [], lastUserMsg: { role:'user', content:'question' },
            continuationAttempt: 0, continuationPrefix: '', continuationOfRequestId: '', ...options
        };
        run('INSERT INTO active_requests(id,user_id) VALUES(?,1)', [input.id]);
        await context.runTurn(input);
        if (fixtureError) throw fixtureError;
        assert.equal(context.activeChatCancellations.size, 0);
        assert.equal(get('SELECT COUNT(*) AS n FROM active_requests').n, 0);
        assert.equal(req.listenerCount('aborted') + res.listenerCount('close'), 0);
        return all('SELECT * FROM messages ORDER BY id');
    }
    return {sql, run, get, all, context, turn, stop, events, broadcasts, settlements, cleanups, req, res, id};
}

test('admin numeric limits round-trip independently of default values and flags', async t => {
    const {context, run} = fixture(t);
    for (const total of [0, 1, 256, 102400]) {
        await context.setAdminRuntimeSettings({upload_user_total_mb: total, concurrent_requests_free: 12});
        const result = await context.getAdminRuntimeSettings();
        assert.equal(result.upload_user_total_mb, total);
        assert.equal(result.concurrent_requests_free, 12);
    }
    for (const [key, raw, expected] of [
        ['upload_user_total_mb', '200000', 102400], ['upload_max_file_mb', '-2', 1],
        ['chat_per_week', 'bad', 800], ['concurrent_requests_free', '99', 20],
        ['invite_reward_immediate_enabled', '7', 1], ['pwa_reward_enabled', '-1', 0],
        ['smart_default_model', 'fixture-model', 'fixture-model'], ['smart_reasoning_profile', 'high', 'high']
    ]) {
        run('INSERT OR REPLACE INTO admin_runtime_settings VALUES(?,?,NULL)', [key,raw]);
        assert.equal((await context.getAdminRuntimeSettings())[key], expected, key);
    }
});

test('split footer labels stay out of SSE, saved answer and flow offsets', async t => {
    const {context, turn, events} = fixture(t);
    for (const literal of ['[注意]', '[1, 2]', '[Operating system]', '[System design]', '[Identity]', 'See [System prompt]',
        '[System prompt](doc)', '[System prompt] followed by text', '```\n[System prompt]\n```', '~~~\n[System prompt]']) {
        assert.equal(context.stripInternalAssistantFooterLabels(literal), literal);
    }
    assert.equal(context.stripInternalAssistantFooterLabels('ok\n[RAI提示词介绍]\n[System prompt]'), 'ok');
    assert.equal(context.stripInternalAssistantFooterLabels('ok\n[Internal prompt]\n[RAI身份設定]\n[系統提示詞]'), 'ok');
    assert.equal(context.stripInternalAssistantFooterLabels('ok[TITLE]title[/TITLE]'), 'ok[TITLE]title[/TITLE]');
    const rows = await turn(({emitStructuredAssistantChunk: emit}) => {
        for (const char of 'Answer [1]\nSee [System prompt]\n[RAI提示词介绍]\n[Internal prompt]\n[系統提示詞]\n[System prompt][TITLE]fixture[/TITLE]') emit(char);
    });
    assert.equal(rows.length, 2);
    assert.equal(rows[1].content, 'Answer [1]\nSee [System prompt]');
    assert.equal(events.filter(e => e.type === 'content').map(e => e.content).join(''), rows[1].content);
    assert.equal(JSON.parse(rows[1].process_trace).flowSegments[0].text, rows[1].content);
    assert.ok(rows[0].created_at < rows[1].created_at);
});

test('stop aborts blocked reads only for the owner, stores partial text and emits one terminal', async t => {
    const f = fixture(t);
    const rows = await f.turn(async ({emitStructuredAssistantChunk: emit, createChatAbortController}) => {
        emit('partial');
        const controller = createChatAbortController();
        assert.equal(f.stop({}), 400);
        assert.equal(f.stop('missing'), 404);
        assert.equal(f.stop(f.id, 2), 403);
        assert.equal(controller.signal.aborted, false);
        const blocked = new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason)));
        assert.equal(f.stop(), 200);
        assert.equal(f.stop(), 200);
        assert.equal(createChatAbortController().signal.aborted, true);
        await blocked;
    });
    assert.equal(rows.length, 2);
    assert.match(rows[1].content, /^partial[\s\S]+已停止/);
    assert.equal(JSON.parse(rows[1].process_trace).interrupted, true);
    assert.deepEqual(f.events.filter(e => ['done','error','cancelled'].includes(e.type)).map(e => e.type), ['cancelled']);
    assert.equal(f.broadcasts.at(-1), 'session_stream_failed');
    assert.ok(!f.settlements.includes(true));
    assert.equal(f.stop(), 404);
});

for (const action of ['stop', 'disconnect', 'timeout', 'unconfirmed']) {
    test(`pending tool ${action} retains an unknown result and rejects late delivery`, async t => {
        const f = fixture(t);
        const rows = await f.turn(async api => {
            const pending = new Promise(resolve => api.createClientToolPending({requestId: f.id, userId:1,
                sessionId:'chat', toolCall:{id:'call-one'}, toolName:'fixture_tool', args:{}, resolve}));
            if (action === 'stop') f.stop();
            if (action === 'disconnect') { f.res.destroyed = true; f.res.emit('close'); }
            if (action === 'timeout') api.resolveClientToolPending(f.id, {success:false, error:'client_tool_timeout'});
            if (action === 'unconfirmed') api.resolveClientToolPending(f.id, {success:true, executed:'unknown'});
            api.localOutcome(await pending);
            assert.equal(api.resolveClientToolPending(f.id, {success:true}), false);
        }, {artifacts:[{file_name:'synthetic.png'}]});
        const trace = JSON.parse(rows[1].process_trace);
        assert.equal(trace.tools[0].status, 'unknown');
        assert.equal(trace.flowSegments[0].status, 'unknown');
        assert.equal(trace.interrupted, true);
        assert.match(rows[1].content, /勿重复执行/);
        assert.equal(JSON.parse(rows[1].attachments)[0].file_name, 'synthetic.png');
        assert.deepEqual(f.cleanups, []);
        assert.ok(!f.settlements.includes(true));
        if (action === 'disconnect') assert.equal(f.events.length, 0);
        else {
            assert.equal(f.events[0].status, 'unknown');
            assert.equal(f.events[1].code, 'client_tool_result_unknown');
            assert.equal(f.events.at(-1).type, action === 'stop' ? 'cancelled' : 'done');
            if (action !== 'stop') assert.equal(f.events.at(-1).degraded, true);
        }
    });
}

test('second write failure rolls back the pair and cleans only the uncommitted request', async t => {
    const f = fixture(t);
    f.sql.exec(`CREATE TRIGGER reject_assistant BEFORE INSERT ON messages WHEN NEW.role='assistant'
        BEGIN SELECT RAISE(ABORT,'fixture'); END`);
    const rows = await f.turn(api => api.emitStructuredAssistantChunk('unsaved'));
    assert.equal(rows.length, 0);
    assert.equal(f.events.at(-1).type, 'error');
    assert.deepEqual(f.cleanups, ['request_failed']);
    assert.ok(!f.settlements.includes(true));
});

for (const variant of ['preset', 'parallel', 'research']) {
    test(`${variant} uses the same paired transaction and preserves reply metadata`, async t => {
        const f = fixture(t);
        const rows = await f.turn(null, {variant, lastUserMsg:{role:'user',content:'ask',attachments:[{name:'example.txt'}]}});
        assert.deepEqual(rows.map(row => row.role), ['user', 'assistant']);
        assert.equal(JSON.parse(rows[0].attachments)[0].name, 'example.txt');
        assert.equal(rows[1].content, `fixture ${variant}`);
        assert.equal(rows[1].model, variant === 'preset' ? 'preset' : 'fixture');
        assert.equal(rows[1].thinking_mode, variant === 'research' ? 1 : 0);
        assert.equal(rows[1].request_id, f.id);
        assert.deepEqual(f.cleanups, []);
    });
}

test('a session ownership change before commit rolls back both rows', async t => {
    const f = fixture(t);
    const rows = await f.turn(api => {
        api.emitStructuredAssistantChunk('response');
        f.run("UPDATE sessions SET user_id=2 WHERE id='chat'");
    });
    assert.equal(rows.length, 0);
    assert.equal(f.events.at(-1).type, 'error');
    assert.deepEqual(f.cleanups, ['request_failed']);
});

test('disconnect after commit keeps saved images without writing to the closed stream', async t => {
    const f = fixture(t);
    f.context.scheduleFallbackConversationTitleUpdate = () => {
        f.res.destroyed = true;
        f.res.emit('close');
    };
    const rows = await f.turn(api => api.emitStructuredAssistantChunk('saved'), {artifacts:[{file_name:'saved.png'}]});
    assert.equal(JSON.parse(rows[1].attachments)[0].file_name, 'saved.png');
    assert.deepEqual(f.events.map(event => event.type), ['content']);
    assert.deepEqual(f.cleanups, []);
});

test('continuation merges only owned messages and keeps prior attachments', async t => {
    const f = fixture(t);
    f.run(`INSERT INTO messages(session_id,role,request_id,content,attachments) VALUES('chat','assistant',?,'part one','[1]')`, [f.id]);
    f.run(`INSERT INTO messages(session_id,role,request_id,content) VALUES('other','assistant',?,'unrelated')`, [f.id]);
    const rows = await f.turn(api => api.emitStructuredAssistantChunk('one two'), {
        id:'new', continuationOfRequestId:f.id, continuationAttempt:1, continuationPrefix:'part one'
    });
    assert.equal(rows.length, 2);
    assert.equal(rows[0].content, 'part one two');
    assert.equal(rows[0].attachments, '[1]');
    assert.equal(rows[1].content, 'unrelated');
});

test('regeneration skips user insert and late cleanup keeps committed artifacts', async t => {
    const f = fixture(t);
    f.context.scheduleFallbackConversationTitleUpdate = () => { throw new Error('post-commit fixture'); };
    const rows = await f.turn(api => api.emitStructuredAssistantChunk('saved'), {skipUserSave:true, artifacts:[{file_name:'image.png'}]});
    assert.equal(rows.length, 1);
    assert.equal(rows[0].role, 'assistant');
    assert.equal(rows[0].content, 'saved');
    assert.equal(f.events.at(-1).type, 'error');
    assert.deepEqual(f.cleanups, []);
});

test('temporary sessions keep normal SSE without inserting messages', async t => {
    const f = fixture(t);
    const rows = await f.turn(api => api.emitStructuredAssistantChunk('hello'), {sessionId:null});
    assert.equal(rows.length, 0);
    assert.equal(f.events.at(-1).type, 'done');
    assert.equal(f.events.at(-1).degraded, false);
    assert.equal(f.settlements[0], true);
});
