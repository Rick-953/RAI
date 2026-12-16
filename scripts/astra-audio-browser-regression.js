'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '../public');
const wave = Buffer.from('524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000100', 'hex');

async function main() {
    const browser = await chromium.launch();
    try {
        for (const [language, label, width] of [['en', 'Audio', 1280], ['zh-CN', '音频理解', 390], ['zh-TW', '音訊理解', 390]]) {
            const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: 'block' });
            const chats = [], uploads = [], alerts = [];
            page.on('dialog', async dialog => { alerts.push(dialog.message()); await dialog.dismiss(); });
            await page.route('**/*', async route => {
                const request = route.request();
                const { origin, pathname } = new URL(request.url());
                if (origin !== 'https://audio.test') return route.abort();
                if (pathname === '/api/uploads/sessions') return route.fulfill({ json: { success: true, uploadId: 'upl_' + '1'.repeat(32) } });
                if (pathname === '/api/upload') {
                    uploads.push(request.postDataBuffer());
                    return route.fulfill({ json: { success: true, status: 'completed', file: { filename: 'owned.wav', filePath: '/api/uploads/owned.wav' } } });
                }
                if (pathname === '/api/chat/stream') {
                    chats.push(request.postDataJSON());
                    return route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"content","content":"Audio test."}\n\ndata: {"type":"done"}\n\n' });
                }
                if (pathname.startsWith('/api/')) return route.fulfill({ status: 401, json: {} });
                const file = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
                if (!file.startsWith(root + path.sep) || !require('node:fs').existsSync(file)) return route.fulfill({ status: 404 });
                return route.fulfill({ path: file });
            });
            await page.goto('https://audio.test/');
            await page.waitForFunction(() => typeof showApp === 'function' && document.documentElement.dataset.raiAuthState === 'anonymous');
            const result = await page.evaluate(async ({ language, data }) => {
                await loadFeature('composer');
                showApp();
                Object.assign(appState, { token: 'fixture', user: { id: '1' }, confirmedCacheUserId: '1', currentSession: { id: 'fixture', prompt_language: language },
                    messages: [], customApiMode: false, isStreaming: false, selectedModel: 'gpt-6-astra', modelPromptIdentity: 'manual' });
                ensureCurrentSessionPromptIdentity = async () => {};
                loadSessions = async () => {};
                setLanguage(language, { persist: false });
                const notices = [];
                showToast = value => notices.push(value);
                const bytes = Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
                await processUploadedFiles([new File([bytes], 'sound.WAV', { type: 'audio/x-wav' })]);
                const uploaded = currentAttachments[0];
                const tooLarge = await uploadAttachment({ name: 'large.wav', type: 'audio/wav', size: 20971521 });
                if (tooLarge || !notices.at(-1)?.includes('20 MiB')) throw new Error('Oversized audio was not rejected');
                const history = buildContextMessagesFromState([{ role: 'user', content: '', attachment_refs: [uploaded] }]);
                const continued = buildChatContinuationMessages(history, 'partial');
                appState.isStreaming = true;
                await sendChatMessage('interjection');
                appState.isStreaming = false;
                appState.selectedModel = 'gpt-6.2-sol';
                await sendChatMessage('unsupported');
                appState.selectedModel = 'gpt-6.2-astra';
                await sendChatMessage();
                return { notices, continued, uploaded, detail: document.querySelector('[data-i18n="audio-astra"]')?.textContent };
            }, { language, data: wave.toString('base64') });
            assert.equal(uploads.length, 1, JSON.stringify(alerts));
            assert.ok(uploads[0].includes(wave));
            assert.ok(result.detail.startsWith(label), result.detail);
            assert.match(result.detail, /WAV.*MP3.*20 MiB/);
            assert.equal(result.continued[0].attachments[0].fileId, 'owned.wav');
            assert.ok(result.notices.some(value => value.includes('Astra')), JSON.stringify(result.notices));
            assert.equal(chats.length, 1, JSON.stringify({ alerts, result }));
            assert.equal(chats[0].model, 'gpt-6.3-astra');
            const attachment = chats[0].messages.at(-1).attachments[0];
            assert.equal(attachment.fileId, 'owned.wav');
            assert.equal(attachment.type, 'audio');
            assert.equal(attachment.size, wave.length);
            assert.equal(attachment.data, undefined);
            await page.close();
            console.log('Astra browser passed', language, width, 'upload bytes, audio-only chat, continuation, model and interjection guards');
        }
    } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
