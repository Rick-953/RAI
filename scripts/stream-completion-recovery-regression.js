'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const app = require('./frontend-sources').app;
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

function extractFunction(source, name, nextMarker) {
    const start = source.indexOf(`function ${name}`);
    const end = source.indexOf(nextMarker, start);
    assert.ok(start >= 0 && end > start, `missing function ${name}`);
    return source.slice(start, end).trim();
}

const mergeClient = vm.runInNewContext(`(${extractFunction(
    app,
    'mergeContinuationText',
    'function buildChatContinuationMessages'
)})`);
const mergeServer = vm.runInNewContext(`(${extractFunction(
    server,
    'mergeContinuationTextForStorage',
    '/**'
)})`);

for (const merge of [mergeClient, mergeServer]) {
    assert.equal(merge('alpha beta', 'beta gamma'), 'alpha beta gamma');
    assert.equal(merge('complete', 'complete'), 'complete');
    assert.equal(merge('prefix', 'prefix plus'), 'prefix plus');
    assert.equal(merge('one', 'two'), 'one\n\ntwo');
}

assert.match(app, /const CHAT_STREAM_CONTINUATION_LIMIT = 2/);
assert.match(server, /CLIENT_TOOL_RESULT_ALLOWED_KEYS = new Set\(\[[^\]]*download_available/);
assert.doesNotMatch(server, /CLIENT_TOOL_RESULT_ALLOWED_KEYS = new Set\(\[[^\]]*download_url/);
assert.match(app, /for \(let attempt = 1; attempt <= CHAT_STREAM_CONTINUATION_LIMIT; attempt \+= 1\)/);
assert.match(app, /event\.type === 'done'[\s\S]*receivedDone = true/);
assert.match(app, /const rootRequestId = String\(continuationOfRequestId \|\| ''\)/);
assert.match(app, /continuationOfRequestId: rootRequestId \|\| null/);
assert.match(app, /continuationPrefix: content/);
assert.match(app, /continuationAttempt: attempt/);
assert.match(app, /skipUserSave: true/);
assert.equal((app.match(/if \(!receivedDoneEvent && !receivedCancelled[^)]*&& !hasToolFlow\) \{/g) || []).length, 2,
    'both chat streaming entry points recover missing text streams without replaying observed tools');
assert.ok((app.match(/recoverIncompleteChatStream\(\{/g) || []).length >= 2,
    'both chat streaming entry points must invoke bounded continuation recovery');
assert.match(app, /chunk = await reader\.read\(\);[\s\S]{0,300}receivedTerminalFailure = true/);
assert.match(app, /streamReadError = error;[\s\S]{0,200}准备自动续传/);
assert.match(app, /只有服务端明确发送 done 才算完整完成/);

assert.match(server, /let providerDoneSignalReceived = false/);
assert.match(server, /trimmed === 'data: \[DONE\]'[\s\S]{0,120}providerDoneSignalReceived = true/);
assert.match(server, /\['response\.completed', 'response\.done', 'message_stop'\]/);
assert.match(server, /candidate\.finishReason[\s\S]{0,180}providerDoneSignalReceived = true/);
assert.match(server, /choice\?\.finish_reason[\s\S]{0,180}providerDoneSignalReceived = true/);
assert.match(server, /if \(!providerDoneSignalReceived\)[\s\S]{0,220}provider_stream_missing_terminal_signal/);
assert.doesNotMatch(server, /if \(!providerDoneSignalReceived && !streamFinishReason\)/,
    'an inferred tool_calls state must not replace an explicit upstream terminal signal');

assert.match(server, /let continueProviderDoneSignalReceived = false/);
assert.match(server, /continueTrimmed === 'data: \[DONE\]'[\s\S]{0,160}continueProviderDoneSignalReceived = true/);
assert.match(server, /candidate\?\.finishReason[\s\S]{0,220}continueProviderDoneSignalReceived = true/);
assert.match(server, /continueChoice\?\.finish_reason[\s\S]{0,180}continueProviderDoneSignalReceived = true/);
assert.match(server, /if \(!continueProviderDoneSignalReceived\)[\s\S]{0,260}provider_stream_missing_terminal_signal/);
assert.doesNotMatch(server, /if \(!continueProviderDoneSignalReceived && !continueStreamFinishReason\)/,
    'tool continuation must also require an explicit upstream terminal signal');

assert.match(server, /continuationOfRequestId = ''/);
assert.match(server, /const isContinuationRequest = Boolean\(normalizedContinuationRequestId && normalizedContinuationAttempt > 0\)/);
assert.match(server, /const shouldSkipUserSave = isContinuationRequest/);
assert.match(server, /if \(isContinuationRequest && normalizedContinuationPrefix\)/);
assert.match(server, /SELECT m\.id, m\.content, m\.reasoning_content[\s\S]*WHERE m\.request_id = \?/);
assert.match(server, /UPDATE messages[\s\S]*content = \?, reasoning_content = \?/);
assert.match(server, /formatPrivateLogFingerprint\(normalizedContinuationRequestId, 'request'\)/);
assert.match(server, /formatPrivateLogFingerprint\(contentToSave, 'content'\)/);
assert.match(server, /const skillToolsEnabled = true;/,
  'read_skill must remain enabled in temporary and low-latency conversations');
assert.match(server, /fileToolsEnabled: Boolean\(sessionId\)/,
  'server file tools must not depend on keyword detection');
assert.match(server, /Temporary conversations isolate user-specific state only[\s\S]{0,1400}buildCanonicalRaiSystemPrompt/,
  'temporary conversations must retain canonical Layer 0/1 while excluding user state');
assert.doesNotMatch(server, /if \(memoryModeOff\) \{\s*systemPrompt = '';/,
  'temporary mode must never erase the canonical prompt');
assert.match(server, /const invalidToolCallMessage = '模型请求的工具调用无法验证/,
  'invalid tool calls must surface a user-visible failure rather than silently complete');
assert.match(server, /type: 'error',[\s\S]{0,160}error: 'invalid_tool_call'/,
  'invalid tool calls must emit an SSE error event');
assert.doesNotMatch(server, /收到 tool_calls 但均无效，已跳过/,
  'invalid tool calls must never silently skip tool continuation');

assert.match(app, /let receivedExplicitError = false/);
assert.match(app, /parsed\.type === 'error'[\s\S]{0,260}receivedExplicitError = true[\s\S]{0,600}updateStepStatus\(getGeneratingStep\(\), 'failed'/,
  'explicit SSE errors must mark generation failed');
assert.match(app, /!receivedDoneEvent && !receivedCancelled && !receivedExplicitError[\s\S]{0,160}自动续传/,
  'explicit tool/provider errors must not enter connection continuation');
assert.match(app, /if \(receivedExplicitError\) \{[\s\S]{0,240}throw new Error\(streamFailureMessage/,
  'explicit SSE errors must abort normal successful-message finalization');

// A temporary chat has no database session. The same terminal fallback must
// produce a visible content event after half a reasoning stream, without
// retrying any tool or pretending that the answer was complete.
const { DEFAULT_INCOMPLETE_ANSWER, writeIncompleteAnswer, partialStreamWarning } = require('../lib/chat-stream-fallback');
for (const status of [401, 402, 429, 500, 503]) {
    const warning = partialStreamWarning({ status, message: 'private upstream body' }, true);
    assert.equal(warning.code, 'provider_continuation_http_failed');
    assert.equal(warning.status, status);
    assert.match(warning.message, new RegExp(`HTTP ${status}`));
    assert.doesNotMatch(warning.message, /private upstream body|上游连接中断/);
    assert.match(warning.message, /不会自动重放/);
}
assert.match(partialStreamWarning({ status: 402 }, false).message, /额度或计费不可用/);
assert.match(partialStreamWarning({ status: 402, code: 'gpt_primary_temporarily_unavailable' }, true).message, /原模型线路暂时不可用.*备用线路返回 HTTP 402/);
assert.equal(partialStreamWarning(new Error('socket closed'), true).code, 'partial_stream_saved');
assert.match(partialStreamWarning(new Error('socket closed'), false).message, /思考记录/);
const events = [];
const response = { write(chunk) { events.push(JSON.parse(chunk.trim().slice(6))); } };
assert.equal(writeIncompleteAnswer(response, { degraded: true, visibleContent: '', persistedContent: '' }), true);
assert.deepEqual(events, [{ type: 'content', content: DEFAULT_INCOMPLETE_ANSWER }]);
assert.ok(DEFAULT_INCOMPLETE_ANSWER.length > 10, 'empty-answer outcome must be user-visible');
events.length = 0;
assert.equal(writeIncompleteAnswer(response, { degraded: true, visibleContent: '', persistedContent: 'saved outcome' }), true);
assert.deepEqual(events, [{ type: 'content', content: 'saved outcome' }]);
events.length = 0;
assert.equal(writeIncompleteAnswer(response, { degraded: true, visibleContent: 'already answered' }), false);
assert.equal(writeIncompleteAnswer(response, { degraded: false, visibleContent: '' }), false);
assert.equal(events.length, 0, 'no duplicate or synthetic answer on a healthy stream');
const terminalSite = server.indexOf('writeIncompleteAnswer(res, {');
assert.ok(terminalSite > server.indexOf('scheduleConversationIntegritySeal(sessionId, req.user.userId);', server.indexOf('let persistedIncompleteAnswer =')), 'terminal fallback must be outside the session-only persistence branch');
assert.match(app, /const incomplete = parsed\.degraded === true \|\| receivedStreamWarning \|\| receivedExplicitError \|\| receivedCancelled \|\| stream\.stopped;/, 'the client must not mark a degraded reply complete');
assert.match(app, /updateStepStatus\(getGeneratingStep\(\), incomplete \? 'failed' : 'done'/);
assert.match(server, /res\.write\(`data: \${JSON\.stringify\(\{ type: 'done', degraded: streamDegraded, actualModel:[^\n]+ \}\)}/,
    'done must distinguish a degraded stream from a complete answer');

async function checkContinuationDone() {
    const start = app.indexOf('const CHAT_STREAM_CONTINUATION_LIMIT =');
    const end = app.indexOf('function appendVisibleInterjection(', start);
    assert.ok(start >= 0 && end > start, 'missing production continuation handler');
    const source = [
        extractFunction(app, 'appendExecutionContent', 'function isExecutionTool'),
        extractFunction(app, 'isToolStatusEvent', 'function executionEventStatus'),
        app.slice(start, end),
        'recoverIncompleteChatStream'
    ].join('\n');
    const prefix = 'Checked records. ';
    const suffix = 'There are 17.';
    const done = { type: 'done' };
    for (const [terminal, completed] of [
        [[{ ...done, degraded: true }], false], [[done], true],
        [[{ type: 'stream_warning', message: 'Interrupted' }, done], false],
        [[{ type: 'error' }, done], false], [[{ type: 'cancelled' }, done], false]
    ]) {
        const requests = [];
        const recover = vm.runInNewContext(source, {
            API_BASE: '/api', appState: { language: 'en', token: 'fixture' }, isChineseLanguage: () => false,
            window: {}, TextDecoder,
            fetch: async (url, init) => {
                assert.equal(url, '/api/chat/stream');
                requests.push(JSON.parse(init.body));
                const events = [{ type: 'content', content: suffix }, ...terminal];
                return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
                    headers: { 'Content-Type': 'text/event-stream' }
                });
            }
        });
        const flowSegments = [{ kind: 'content', text: prefix, content_offset: 0 }];
        const result = await recover({ partialContent: prefix, flowSegments, continuationOfRequestId: 'original' });
        assert.strictEqual(result.completed, completed, `continuation completion for ${JSON.stringify(terminal)}`);
        assert.strictEqual(result.content, prefix + suffix, 'both terminal states preserve the received text');
        assert.strictEqual(flowSegments.map(row => row.text).join(''), result.content);
        assert.equal(requests.length, 1, 'an explicit terminal event ends the first continuation');
        assert.equal(requests[0].continuationOfRequestId, 'original');
        assert.equal(requests[0].continuationPrefix, prefix);
        assert.equal(requests[0].continuationAttempt, 1);
    }
}

checkContinuationDone().then(() => {
    console.log('stream-completion-recovery-regression ok (content + degraded done: false, content + normal done: true)');
}).catch(error => {
    console.error(error);
    process.exitCode = 1;
});
