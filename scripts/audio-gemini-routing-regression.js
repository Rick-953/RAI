#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const audio = require('../lib/astra-audio');
const policy = require('../lib/chat-model-policy');
const context = require('../lib/context-window');
const { createGptPrimaryFetch } = require('../lib/gpt-provider-fallback');
const { app } = require('./frontend-sources');
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const section = (start, end) => {
    const i = server.indexOf(start), j = server.indexOf(end, i + 1);
    assert.ok(i >= 0 && j > i, start);
    return server.slice(i, j);
};
const wave = Buffer.from('524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000100', 'hex');
const mp3 = Buffer.concat([Buffer.from('fffb9000', 'hex'), Buffer.alloc(413)]);
const primaryUrl = 'https://primary.test/v1/chat/completions';
const fallbackUrl = 'https://gateway.test/v1/chat/completions';
const calls = [], reservations = [], settlements = [];
let disabled = false, configured = true, exhausted = false, turn;
const mockFetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    if (url === primaryUrl) return new Response('', { status: 429 });
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
};
// Run the real server helpers without starting the application, loading secrets or opening its database.
const env = vm.createContext({
    ...audio, ...policy, ...context, ...require('../lib/chat-reasoning-policy'), ...require('../lib/chat-stream-usage'),
    path, Buffer, URL, crypto: require('node:crypto'), __dirname, console,
    CHAT_CLIENT_ALLOWED_ROLES: new Set(['user', 'assistant']), CHAT_CLIENT_MAX_ATTACHMENTS: 9, CHAT_CLIENT_MAX_TOTAL_CHARS: 4194304,
    IMAGE_MODEL_ALIASES: {}, IMAGE_MODEL_COSTS: {}, DEEPSEEK_FAST_API_KEY: '', GPT_GATEWAY_CONFIGURED: true,
    PUBLIC_MODEL_IDS: policy.CHAT_MODEL_IDS, ADMIN_MODEL_CATALOG: policy.CHAT_MODEL_CATALOG,
    isPublicModelDisabled: async () => disabled, isRuntimeConfiguredModel: () => configured,
    API_PROVIDERS: { rai_gpt_gateway: { baseURL: fallbackUrl } }, DEEPSEEK_CHAT_COMPLETIONS_URL: 'unused',
    fetchGptProvider: createGptPrimaryFetch({ primaryUrl, primaryKey: 'fixture', fallbackUrl, fallbackFetch: mockFetch, fetchImpl: mockFetch }),
    chatModelQuotaContext: { getStore: () => turn },
    chatModelQuotaService: { reserve: async (_, id, model) => {
        if (exhausted) throw Object.assign(new Error('quota'), { code: 'model_chat_quota_exceeded' });
        reservations.push(model);
    }, settle: async (_, id, models) => settlements.push([...models]) },
    providerTokenStore: { begin: async () => 1 }, meterChatResponse: async response => response,
    dbGetAsync: async (_, [filename, user]) => user === 7 && filename === 'owned.wav'
        ? { filename, original_name: 'clip.WAV', mime_type: 'application/octet-stream', size: wave.length } : null,
    userCanAccessUploadedFile: async (filename, user) => user === 7 && filename === 'owned.wav',
    fs: { constants: fs.constants, promises: { open: async file => {
        assert.equal(path.basename(file), 'owned.wav');
        return { stat: async () => ({ isFile: () => true, size: wave.length }), close: async () => {},
            read: async buffer => ({ bytesRead: wave.copy(buffer) }) };
    } } }
});
vm.runInContext([
    server.match(/const AUDIO_UNDERSTANDING_MAX_BYTES = [^;]+;/)[0],
    section('function normalizeUploadOriginalName(', 'const storage = multer.diskStorage('),
    section('function sanitizeClientMessageContent(', 'function mergeContinuationTextForStorage('),
    section('function getAttachmentUploadFilename(', 'function getMultimodalTypeDescription('),
    section('function classifyAttachmentType(', 'async function readTextFileContent('),
    section('const LEGACY_MODEL_ALIASES =', 'function getRuntimeFallbackModelIds('),
    section('async function resolveAudioUnderstandingModel(', 'async function resolveModeDefaults('),
    section('async function fetchModelProvider(', "app.post('/api/chat/stream'"),
    'globalThis.routes = MODEL_ROUTING;'
].join('\n'), env);

const owned = { type: 'file', fileId: 'owned.wav', data: 'ignored' };
const user = (...attachments) => ({ role: 'user', content: '', attachments });
async function prepare(id, input, owner = 7) {
    const { messages } = env.sanitizeClientChatMessages(input);
    await env.canonicalizeOwnedMessageAttachments(messages, owner);
    const plan = await env.prepareChatAudio(messages, id, env.normalizeIncomingModelId(id), owner);
    const route = env.routes[plan.model];
    turn = { userId: owner, id: 'mock', audioCount: plan.inputs.size, used: new Set(), reserved: new Set() };
    return { model: route.model, stream: true, messages: await env.convertMessagesToOmniFormat(messages, owner, plan.inputs) };
}
async function send(body) {
    const url = env.API_PROVIDERS[env.routes[body.model].provider].baseURL;
    const response = await env.fetchModelProvider(url, { body: JSON.stringify(body) });
    assert.match(await response.text(), /ok/);
}
async function main() {
    assert.match(server, /if \(userId && !\(await userCanAccessUploadedFile\(filename, userId\)\)\) return null/);
    assert.match(server, /O_NOFOLLOW/);
    assert.ok((server.match(/item\.type === 'input_audio'[\s\S]{0,260}inlineData:/g) || []).length >= 2);
    assert.doesNotMatch(app, /供 Gemini 理解的音频|Audio sent to Gemini/);
    assert.match(app, /maxAudioUnderstandingSize = 20 \* 1024 \* 1024/);
    const inline = { type: 'audio', fileName: 'music.mp3', data: 'data:audio/mpeg;base64,' + mp3.toString('base64') };
    for (const id of [audio.ASTRA, 'gpt-6-astra', 'gpt-6.2-astra', 'auto']) {
        const body = await prepare(id, [user(owned)]);
        const start = calls.length;
        await send(body);
        await send(body);
        await env.settleChatModelTurn(true);
        assert.deepEqual(calls.slice(start).map(call => call.url), [primaryUrl, fallbackUrl, primaryUrl, fallbackUrl]);
        for (const { body: sent } of calls.slice(start)) {
            assert.equal(sent.model, audio.ASTRA);
            assert.deepEqual(sent.messages[0].content, [{ type: 'input_audio', input_audio: { format: 'wav', data: wave.toString('base64') } }]);
        }
    }
    assert.deepEqual(reservations, Array(4).fill(audio.ASTRA));
    assert.deepEqual(settlements, Array(4).fill([audio.ASTRA]));
    const stored = env.buildStoredMessageAttachments([inline, owned]);
    assert.equal(stored[1].data, undefined);
    const mixed = await prepare(audio.ASTRA, [user(...stored), { role: 'assistant', content: 'prior' },
        { ...user({ type: 'image', data: 'data:image/png;base64,AA==' }, inline), content: 'hello' }]);
    await send(mixed);
    const sent = calls.at(-1).body.messages;
    assert.deepEqual(sent[0].content.map(p => p.input_audio.format), ['mp3', 'wav']);
    assert.deepEqual(sent[2].content.map(p => p.type), ['image_url', 'input_audio', 'text']);
    assert.deepEqual(sent[2].content[1].input_audio, { data: mp3.toString('base64'), format: 'mp3' });
    const compressed = await context.enforceContextWindow({ ...mixed, messages: [...mixed.messages,
        ...Array.from({ length: 5 }, () => [{ role: 'assistant', content: 'x'.repeat(5000) }, user()]).flat()] }, {
        policy: { compressionThreshold: 100, contextWindow: 100000 }, summarize: async transcript => {
            assert.ok(!transcript.includes(mp3.toString('base64'))); return 'earlier turns';
        }
    });
    assert.ok(compressed.messages.length < 13);
    await send(compressed);
    await assert.rejects(send({ ...mixed, messages: [user()] }), { code: 'context_audio_missing' });
    const content = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
        { type: 'input_audio', input_audio: { data: wave.toString('base64'), format: 'wav' } }, { type: 'text', text: 'listen' }];
    await send(await prepare(audio.ASTRA, [{ role: 'user', content }]));
    assert.deepEqual(calls.at(-1).body.messages[0].content.map(p => p.type).sort(), ['image_url', 'input_audio', 'text']);
    const fromJson = await prepare(audio.ASTRA, [{ role: 'user', content: '', attachments: JSON.stringify([owned]) }]);
    assert.equal(fromJson.messages[0].content[0].input_audio.data, wave.toString('base64'));
    const before = calls.length;
    await assert.rejects(prepare(audio.ASTRA, [user({ ...inline, size: 20971521 })]), { status: 413 });
    await assert.rejects(prepare(audio.ASTRA, [user({ ...inline, size: 1 })]), { code: 'audio_invalid' });
    await assert.rejects(prepare(audio.ASTRA, [user(owned, { type: 'video', data: 'AA==' })]), { code: 'audio_video_unsupported' });
    await assert.rejects(prepare('gpt-6.2-sol', [user(owned)]), { code: 'model_audio_unsupported' });
    await assert.rejects(prepare(audio.ASTRA, [user(owned)], 8), { statusCode: 400 });
    await assert.rejects(prepare(audio.ASTRA, [user({ ...inline, fileName: 'clip.ogg' })]), { code: 'audio_format_unsupported' });
    await assert.rejects(prepare(audio.ASTRA, [user({ ...inline, data: '!!!' })]), { code: 'audio_invalid' });
    await assert.rejects(prepare(audio.ASTRA, [user({ ...inline, data: wave.toString('base64') })]), { code: 'audio_invalid' });
    assert.equal(audio.decodeAudio('AQID', 2), null);
    assert.equal(audio.decodeAudio('AQID', 3).length, 3);
    disabled = true;
    await assert.rejects(prepare('gpt-6-astra', [user(owned)]), { status: 403 });
    disabled = false; configured = false;
    await assert.rejects(prepare('auto', [user(owned)]), { status: 503 });
    configured = true; exhausted = true;
    await assert.rejects(send(await prepare(audio.ASTRA, [user(owned)])), { code: 'model_chat_quota_exceeded' });
    assert.equal(calls.length, before);
    assert.equal((await env.buildAttachmentAudioInput(inline, 7, 'gemini-3-flash')).mimeType, 'audio/mpeg');
    console.log('audio routing passed: provider bytes, aliases, same-model 429, repeat, history, compression, visibility, quota, Gemini MIME and errors');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
