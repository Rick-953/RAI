'use strict';
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { messageOrderIndex, parseMessagePage, loadMessagePage } = require('../lib/message-page');
const { messageChoicesSql } = require('../lib/decision-workbench');

async function run() {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, request_id TEXT, reasoning_content TEXT, model TEXT, attachments TEXT,
        enable_search INTEGER, thinking_mode TEXT, internet_mode TEXT, sources TEXT, process_trace TEXT, client_metadata TEXT, created_at TEXT);
        CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id INTEGER);
        INSERT INTO sessions VALUES ('test',1);
        CREATE TABLE decision_choices(message_id INTEGER PRIMARY KEY, card_key TEXT, choice_values TEXT, pending INTEGER);
        CREATE INDEX idx_messages_session_created ON messages(session_id,created_at,id);`);
    const insert = db.prepare('INSERT INTO messages(id,session_id,role,content,client_metadata,created_at) VALUES (?,\'test\',?,?,?,?)');
    const original = `SELECT id, session_id, role, content, request_id, reasoning_content, model, attachments,
        enable_search, thinking_mode, internet_mode, sources, process_trace, client_metadata, created_at, ${messageChoicesSql},
        CASE WHEN attachments IS NOT NULL AND attachments != '' AND attachments != '[]' THEN 1 ELSE 0 END as has_attachments
        FROM messages WHERE session_id = ? ORDER BY json_extract(client_metadata, '$.client_order') ASC, created_at ASC, id ASC`;
    for (const invalid of [{ limit: '0' }, { limit: '201' }, { limit: '5', offset: '-1' }, { limit: ['50'] }, { limit: '5', revision: 'NaN' }]) {
        assert.equal(parseMessagePage(invalid), null);
    }
    const all = (sql, args) => db.prepare(sql).all(...args);
    async function measure(fn) {
        const times = [];
        let bytes;
        for (let i = 0; i < 60; i++) {
            const start = performance.now();
            bytes = Buffer.byteLength(JSON.stringify(await fn()));
            if (i >= 10) times.push(performance.now() - start);
        }
        times.sort((a,b) => a-b);
        return { p50: +times[24].toFixed(3), p95: +times[47].toFixed(3), bytes };
    }
    for (const count of [10, 100, 500, 1000]) {
        db.exec('DELETE FROM messages; DROP INDEX IF EXISTS idx_messages_client_order');
        for (let i = 1; i <= count; i++) {
            const content = ['text', '```js\nconst a = 1;\n```', '$a^2$', '![alt](local)', 'tool', '```rai_visual\n{}\n```'][i % 6];
            insert.run(i, i % 2 ? 'user' : 'assistant', content + ' Research test.'.repeat(70), i % 3 ? null : JSON.stringify({ client_order: count - i }), Math.floor(i / 4));
        }
        const before = await measure(() => all(original, ['test']));
        const expected = all(original, ['test']);
        db.exec(messageOrderIndex);
        const page = parseMessagePage({limit:'50'});
        const latest = await measure(async () => (await loadMessagePage(all,'test',1,page)).rows);
        const full = await measure(async () => (await loadMessagePage(all,'test',1,{})).rows);
        const restored = [];
        for (let offset = 0; offset < count; offset += page.limit) {
            const result = await loadMessagePage(all,'test',1,{...page, offset});
            assert.equal(result.hasMore, offset + page.limit < count);
            restored.unshift(...result.rows);
        }
        assert.deepEqual(restored,expected);
        assert.deepEqual((await loadMessagePage(all,'test',1,{})).rows, expected);
        assert.equal((await loadMessagePage(all,'test',2,page)).rows.length,0);
        console.log(JSON.stringify({count, before, latest, full}));
    }
    db.close();
}
run().catch(error => { console.error(error); process.exitCode = 1; });
