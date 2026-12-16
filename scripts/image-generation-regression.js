'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const sqlite3 = require('sqlite3');
const sharp = require('sharp');
const policy = require('../lib/image-generation');
const gateway = require('../lib/gpt-gateway');
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');

function productionFunction(name) {
    const start = source.search(new RegExp(`(?:async )?function ${name}\\(`));
    assert.ok(start >= 0, name);
    const open = source.indexOf('{', source.indexOf(') {', start));
    let depth = 0, quote = '', escaped = false;
    for (let i = open; i < source.length; i++) {
        const c = source[i];
        if (quote) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === quote) quote = ''; continue; }
        if ('\'"`'.includes(c)) { quote = c; continue; }
        if (c === '{') depth++;
        if (c === '}' && --depth === 0) return source.slice(start, i + 1);
    }
    throw Error('Unbalanced function: ' + name);
}

async function main() {
    const readImage = vm.runInNewContext(`(${productionFunction('readBoundedImageProviderResponse')})`, { Buffer });
    for (const declared of [true, false]) {
        let cancelled = false;
        const response = new Response(new ReadableStream({
            pull(controller) { controller.enqueue(new Uint8Array(1025)); },
            cancel() { cancelled = true; }
        }), { headers: declared ? { 'Content-Length': '1025' } : {} });
        await assert.rejects(readImage(response, 1024), /image_provider_response_too_large/);
        assert.equal(cancelled, true, 'an oversized image response must release its upstream stream');
    }
    assert.deepEqual(Object.values(policy.IMAGE_MODEL_COSTS), [100, 200, 300]);
    for (const [alias, current] of Object.entries(policy.IMAGE_MODEL_ALIASES)) {
        assert.equal(policy.normalizeImageGenerationArgs({ prompt: 'draw', model: alias }).model, current);
        assert.ok(Object.hasOwn(policy.IMAGE_MODEL_COSTS, current));
        assert.ok(!Object.hasOwn(policy.IMAGE_MODEL_COSTS, alias));
    }
    assert.equal(policy.inferImageGenerationSize('Generate a 2K image'), '2048x2048');
    assert.equal(policy.inferImageGenerationSize('生成2K横版图片'), '2048x1152');
    assert.equal(policy.inferImageGenerationSize('2k portrait image 9:16'), '1152x2048');
    assert.equal(policy.inferImageGenerationSize('Create a 1024 × 768 image'), '1024x768');
    assert.equal(policy.inferImageGenerationSize('Create a square image'), '1024x1024');
    assert.throws(() => policy.inferImageGenerationSize('Create a 4096x4096 image'));
    for (const size of ['4096x4096', '1024x1536', 'auto', '1K', '-1x1024'])
        assert.throws(() => policy.normalizeImageGenerationArgs({ prompt: 'draw', image_size: size }));
    assert.throws(() => policy.normalizeImageGenerationArgs({ prompt: 'draw', batch_size: 2 }));
    assert.throws(() => policy.normalizeImageGenerationArgs({ prompt: 'draw', model: 'untrusted-model' }));
    const oversized = await sharp({ create: { width: 2500, height: 2500, channels: 3, background: '#146baf' } }).png().toBuffer();
    for (const size of policy.IMAGE_GENERATION_SIZES) {
        const args = policy.normalizeImageGenerationArgs({ prompt: 'draw', image_size: size, name: '蓝色圆形' });
        const body = policy.buildImageGenerationRequest(args);
        assert.ok(body.size.split('x').every(edge => Number(edge) <= 2048));
        assert.equal(body.n, 1);
        const prepared = await policy.prepareGeneratedImage(oversized, size);
        const metadata = await sharp(prepared.buffer).metadata();
        assert.ok(metadata.width <= 2048 && metadata.height <= 2048);
        assert.ok(metadata.width <= Number(size.split('x')[0]) && metadata.height <= Number(size.split('x')[1]));
        assert.equal(metadata.format, 'png');
        if (size === '2048x2048') assert.equal(metadata.width, 2048);
    }
    await assert.rejects(policy.prepareGeneratedImage(Buffer.from('broken image')));
    const referenceId = '1763000000000-abcdef123456.png';
    const referenceContext = vm.createContext({
        fs: { constants: fs.constants, promises: { open: async () => ({ stat: async () => ({ isFile: () => true, size: oversized.length }), readFile: async () => oversized, close: async () => {} }) } },
        REFERENCE_IMAGE_MIME_TYPES: new Set(['image/png', 'image/jpeg', 'image/webp']),
        ATTACHMENT_UPLOAD_HARD_LIMIT_BYTES: 20 * 1024 * 1024,
        validateGeneratedImageBuffer: require('../lib/generated-image-validation').validateGeneratedImageBuffer,
        resolveOwnedWorkspaceSource: async ({ userId, sessionId }) => {
            if (userId !== 1 || sessionId !== 'owned') throw Error('owner_rejected');
            return { path: 'owned.png', mimeType: 'image/png' };
        }
    });
    vm.runInContext(productionFunction('loadReferenceImageFiles'), referenceContext);
    const referenceOptions = { userId: 1, sessionId: 'owned', allowedReferenceImageFileIds: [referenceId] };
    const references = await referenceContext.loadReferenceImageFiles([referenceId], referenceOptions);
    assert.equal(references[0].buffer, oversized);
    assert.equal(references[0].contentType, 'image/png');
    await assert.rejects(referenceContext.loadReferenceImageFiles([referenceId], { ...referenceOptions, allowedReferenceImageFileIds: [] }), /not_in_current_conversation/);
    await assert.rejects(referenceContext.loadReferenceImageFiles([referenceId], { ...referenceOptions, userId: 2 }), /owner_rejected/);
    await assert.rejects(referenceContext.loadReferenceImageFiles([referenceId], { ...referenceOptions, sessionId: '' }), /session_required/);

    const db = await new Promise((resolve, reject) => { const connection = new sqlite3.Database(':memory:', error => error ? reject(error) : resolve(connection)); });
    const run = (sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, function(error) { error ? reject(error) : resolve(this); }));
    const get = (sql, params = []) => new Promise((resolve, reject) => db.get(sql, params, (error, row) => error ? reject(error) : resolve(row)));
    try {
        await run('CREATE TABLE users (id INTEGER PRIMARY KEY, membership TEXT, points INTEGER, purchased_points INTEGER, purchased_points_expire TEXT)');
        await run("INSERT INTO users VALUES (1, 'free', 0, 0, NULL)");
        let calls = 0, mode = 'ok', abortController;
        const context = vm.createContext({ ...policy, ...gateway, crypto, console,
            GPT_IMAGE_CONFIGURED: true, IMAGE_MODEL_COSTS: policy.IMAGE_MODEL_COSTS,
            GENERATED_IMAGE_PUBLIC_PREFIX: '/generated-images', MODEL_POINT_COSTS: policy.IMAGE_MODEL_COSTS,
            ADMIN_MODEL_CATALOG: [], normalizeIncomingModelId: id => id, isFreeModelIdentifier: () => false,
            transactionTail: Promise.resolve(), transactionDbClosing: false,
            databaseSchemaReady: Promise.resolve(), transactionDbReady: Promise.resolve(),
            transactionDbRunAsync: run, transactionDbGetAsync: get, transactionDbAllAsync: () => Promise.resolve([]),
            sanitizeReportContext: () => ({}), cleanupFailedChatGeneratedImagesBestEffort: async () => {},
            requestAndPersistGeneratedImages: async ({ args }) => {
                calls++;
                if (mode === 'fail') throw Error('injected upstream 502');
                if (mode === 'cancel') { abortController.abort(); throw gateway.createExternalRequestAbortError(); }
                return { success: true, model: args.model, images: [{ name: args.name, filename: 'generated-known.png', url: '/generated-images/generated-known.png', width: 1024, height: 1024 }] };
            }
        });
        vm.runInContext(['enqueueMainDbTransaction', 'withMainDbTransaction', 'getModelPointCost', 'checkAndDeductPoints', 'refundPointDeduction', 'generateImages', 'buildToolResultForLLM'].map(productionFunction).join('\n'), context);
        const reset = async (points, purchased = 0, expiry = null) => { calls = 0; mode = 'ok'; await run('UPDATE users SET points=?, purchased_points=?, purchased_points_expire=?', [points, purchased, expiry]); };
        const total = async () => { const row = await get('SELECT points,purchased_points FROM users'); return row.points + row.purchased_points; };
        const generate = (args = {}, extra = {}) => context.generateImages({ prompt: 'draw a blue circle', name: '蓝色圆形', ...args }, { userId: 1, ...extra });
        for (const [model, cost] of Object.entries(policy.IMAGE_MODEL_COSTS)) {
            await reset(500); const result = await generate({ model });
            assert.equal(result.pointsDeducted, cost); assert.equal(await total(), 500 - cost); assert.equal(calls, 1);
            const llm = context.buildToolResultForLLM({ toolName: 'generate_image', result });
            assert.equal(llm.images[0].name, '蓝色圆形'); assert.equal(llm.images[0].filename, 'generated-known.png');
            assert.equal(llm.points_deducted, cost); assert.equal(llm.displayed_by_server, true);
        }
        await reset(99);
        const denied = await generate();
        assert.equal(denied.code, 'insufficient_points'); assert.equal(denied.requiredPoints, 100); assert.equal(denied.remainingPoints, 99);
        assert.equal(calls, 0); assert.equal(await total(), 99);
        const llm = context.buildToolResultForLLM({ toolName: 'generate_image', result: denied });
        assert.equal(llm.success, false); assert.equal(llm.required_points, 100); assert.equal(llm.remaining_points, 99);
        assert.match(llm.display_instruction, /insufficient points/); assert.equal(llm.displayed_by_server, false);
        await reset(150);
        const concurrent = await Promise.all([generate(), generate()]);
        assert.equal(concurrent.filter(result => result.success).length, 1); assert.equal(calls, 1); assert.equal(await total(), 50);
        await reset(50, 200);
        const split = await generate({ model: 'gpt-image-2.5-flare' });
        assert.equal(split.pointsDeducted, 200); assert.equal(await total(), 50);
        await reset(50, 300, '2000-01-01');
        assert.equal((await generate()).code, 'insufficient_points'); assert.equal(calls, 0); assert.equal(await total(), 50);
        await reset(50, 250); mode = 'fail';
        await assert.rejects(generate({ model: 'gpt-image-2.5-sunburst' }), /injected upstream/);
        assert.equal(calls, 1); assert.deepEqual(await get('SELECT points,purchased_points FROM users'), { points: 50, purchased_points: 250 });
        await reset(300); mode = 'cancel'; abortController = new AbortController();
        await assert.rejects(generate({}, { signal: abortController.signal }), error => error.externalRequestAbort === true);
        assert.equal(await total(), 300); assert.equal(calls, 1);
        await reset(300); const cancelled = new AbortController(); cancelled.abort();
        await assert.rejects(generate({}, { signal: cancelled.signal })); assert.equal(calls, 0); assert.equal(await total(), 300);
        await assert.rejects(generate({ image_size: '4096x4096' })); assert.equal(calls, 0); assert.equal(await total(), 300);
        context.GPT_IMAGE_CONFIGURED = false;
        assert.equal((await generate()).code, 'image_provider_unavailable'); assert.equal(await total(), 300);
    } finally { await new Promise(resolve => db.close(resolve)); }
    assert.doesNotMatch(source.slice(source.indexOf('async function generateImages('), source.indexOf('// 工具定义 -')), /siliconflow|fallbackRequest|reserveImage2Quota/);
    console.log('image_generation_regression_ok: three prices, actual 2K PNG, insufficient-points AI feedback, concurrent spending, split/expired pools, failure/cancellation refunds, no retry or free fallback');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
