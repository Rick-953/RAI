'use strict';
// Run against an integration checkout: node this-file.js --root ABSOLUTE_REPO [--browser]
// --overlay points at proposed source copies for a read-only red/green review.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
function arg(name) { const index = process.argv.indexOf(name); return index < 0 ? '' : process.argv[index + 1]; }
const root = path.resolve(arg('--root') || path.join(__dirname, '..'));
const overlay = arg('--overlay') ? path.resolve(arg('--overlay')) : '';
const requireFromRoot = createRequire(path.join(root, 'package.json'));
function source(file) {
  const candidate = overlay && path.join(overlay, file);
  return fs.readFileSync(candidate && fs.existsSync(candidate) ? candidate : path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
}
function between(text, start, end) {
  const a = text.indexOf(start), b = text.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, 'Production extraction moved: ' + start);
  return text.slice(a, b);
}
const server = source('server.js');
const promptContext = { module: { exports: {} } };
vm.runInNewContext(source('public/rai-system-prompt.js'), promptContext);
const prompt = promptContext.module.exports;
const buildToolRoundInstruction = prompt.buildToolRoundInstruction;
const checks = [];

function emitter(rounds) {
  const events = [];
  const c = vm.createContext({
    removeInternalAssistantSections: text => text,
    shouldHoldAssistantVisibleContent: () => false,
    recordServerFlowContent: () => {},
    persistSessionStreamDraft: () => {}, broadcastSessionStreamState: () => {},
    chatModelQuotaContext: { getStore: () => null }, actualModel: 'fixture',
    res: { write: wire => events.push(JSON.parse(wire.slice(6))) }
  });
  vm.runInContext(`
    const TITLE_START_TOKEN='[TITLE]',TITLE_END_TOKEN='[/TITLE]',FINAL_ANSWER_TOKEN='[RAI_FINAL]';
    const CANVAS_OPS_START_TOKEN='[CANVAS_OPS]',CANVAS_OPS_END_TOKEN='[/CANVAS_OPS]';
    const STRUCTURED_OUTPUT_TOKENS=[TITLE_START_TOKEN,TITLE_END_TOKEN,FINAL_ANSWER_TOKEN,'[/RAI_FINAL]',CANVAS_OPS_START_TOKEN,CANVAS_OPS_END_TOKEN];
    ${between(server, 'function trimStructuredTokenPrefix(', 'function parseCanvasPatchPayload(')}
    ${between(server, 'function extractLegacyTrailingTitle(', 'function sanitizeGeneratedConversationTitle(')}
    ${between(server, 'function sanitizeAssistantVisibleContent(', 'function shouldHoldAssistantVisibleContent(')}
    let rawAssistantStructuredBuffer='',latestStructuredAssistantOutput={},fullContent='',assistantVisibleStarted=false;
    let serverFinalAnswerOffset=-1,activeServerFlowContent=null,liveStreamState={assistantContent:''};
    let completedToolRounds=${rounds},finalSummaryMinimumOffset=0;
    ${between(server, 'const emitStructuredAssistantChunk =', 'const emitStructuredReasoningChunk =')}
    globalThis.emit=emitStructuredAssistantChunk;
    globalThis.crossNinth=()=>{completedToolRounds=9;finalSummaryMinimumOffset=rawAssistantStructuredBuffer.length;};
  `, c);
  return { events, emit: c.emit, crossNinth: c.crossNinth, value: name => vm.runInContext(name, c) };
}

function exerciseHandoff(batches) {
  const handoff = between(server,
    '                        if (executedToolResults.length === 0 && !deliveredInterjection',
    '                        const continueRequestBody = {');
  const c = vm.createContext({ buildToolRoundInstruction, batches, console: { log() {}, warn() {} } });
  vm.runInContext(`
    let completedToolRounds=0,finalSummaryMinimumOffset=0;
    const completedToolCallIds=new Set();
    let latestStructuredAssistantOutput={visibleContent:'already streamed'},rawAssistantStructuredBuffer='already streamed';
    let conversationMessages=[],pendingToolCalls=[],toolRoundContent='';
    const activeRequestInterjections=new Map(),requestId='fixture',gptImageModelSelected=false;
    const directImageToolSucceeded=false,directImageToolFailed=false,directImageToolMessage='';
    const isCurrentKimiK25Model=()=>false,toolResultForContext=x=>x,collectRequestInterjections=()=>[];
    const currentToolCallReasoningContent='',uiLanguage='en',TOOL_TRUNCATION_MESSAGE='unused';
    const chatModelQuotaContext={getStore:()=>null},res={writableEnded:false,write(){}},emitStructuredAssistantChunk=()=>{};
    const counts=[];
    for(const batch of batches){
      const executedToolResults=batch.results,deliveredInterjection=!!batch.interjection;
      toolRoundContent=batch.text||'';
      ${handoff}
      counts.push(completedToolRounds);
    }
    globalThis.result={completedToolRounds,finalSummaryMinimumOffset,conversationMessages,counts};
  `, c);
  return JSON.parse(JSON.stringify(c.result));
}
function resultCall(id, failed = false) {
  return { toolCall: { id, function: { name: 'read_file', arguments: '{}' } }, result: failed ? { success: false, error: 'fixture_error' } : { success: true } };
}

async function agentLoop(rounds, toolsPerRound = 1) {
  const requests = [], executions = [], output = [];
  let responseNumber = 0;
  const fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    const index = responseNumber++;
    const tools = index < rounds ? Array.from({ length: toolsPerRound }, (_, tool) => ({
      index: tool, id: `r${index}-t${tool}`, type: 'function', function: { name: 'read_file', arguments: '{}' }
    })) : [];
    const content = tools.length ? `progress-${index}\n` : 'Only final body.';
    const event = { choices: [{ delta: { content, ...(tools.length ? { tool_calls: tools } : {}) }, finish_reason: tools.length ? 'tool_calls' : 'stop' }] };
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
  };
  const context = vm.createContext({
    console: { log() {}, warn() {} }, AbortController, TextDecoder, DOMException,
    setTimeout, clearTimeout, fetchModelProvider: fetch, buildToolRoundInstruction,
    TOOL_DEFINITIONS: [{ type: 'function', function: { name: 'read_file' } }],
    isKimiK25ActualModel: () => false, resolveThinkingBudgetForModel: () => null,
    throwIfExternalRequestAborted: signal => { if (signal?.aborted) throw signal.reason; },
    linkImageProviderAbort: () => () => {}, normalizeUsage: value => value || {},
    extractReasoningTextFromPayload: () => '', assignStableSourceMarkers: value => value,
    normalizeToolCalls: calls => calls.map(call => ({ ...call, _args: {} })),
    executeNormalizedToolCall: async ({ toolCall }) => { executions.push(toolCall.id); return { result: { success: true }, sources: [], searchCountInc: 0 }; },
    appendAnnotatedSources: (current, sources) => ({ merged: current.concat(sources), newlyAdded: sources }),
    emitSourcesEvent: () => {}, buildToolResultForLLM: ({ result }) => result,
    dedupeSources: value => value
  });
  const start = server.indexOf('async function callK2p5Stream(');
  const rest = server.slice(start);
  const end = rest.slice(1).search(/\n(?:async )?function /) + 1;
  assert.ok(start >= 0 && end > 0);
  vm.runInContext(rest.slice(0, end) + '\nglobalThis.run=callK2p5Stream;', context);
  const result = await context.run({ providerConfig: { baseURL: 'http://provider.test', apiKey: 'fixture' },
    actualModel: 'fixture', messages: [{ role: 'user', content: 'fixture task' }], internetMode: true,
    maxTokens: 1000, maxToolRounds: rounds + 1, searchBudget: {}, taskKey: 'fixture',
    onContent: text => output.push(text), onReasoning() {} });
  assert.equal(executions.length, rounds * toolsPerRound);
  assert.equal(requests.length, rounds + 1, 'No second finalization request after a completed final answer');
  assert.equal(output.filter(text => text === 'Only final body.').length, 1);
  assert.equal(result.content, output.join(''), 'Streaming and returned content agree');
  for (let index = 1; index <= rounds; index++) {
    const status = requests[index].messages.filter(m => m.name === 'rai_tool_round_status');
    assert.equal(status.length, index, 'Round status appends without changing cached prefix bytes');
    assert.equal(status.at(-1).content, buildToolRoundInstruction(index, 'en', index * toolsPerRound));
    assert.deepEqual(requests[index].messages.slice(0, requests[index - 1].messages.length), requests[index - 1].messages,
      'tool continuation preserves all previously sent prompt bytes');
    const lastAssistant = requests[index].messages.filter(m => m.role === 'assistant' && m.name !== 'rai_tool_round_status').at(-1);
    assert.equal(lastAssistant.content, `progress-${index - 1}\n`, 'Agent continuation must retain text already streamed');
  }
  return { rounds, toolsPerRound, providerRequests: requests.length };
}

async function checkProductStreams(page) {
  const main = '结论：应使用蓝色接口，接线后可正常供电。';
  const progress = '我先读取接线记录。';
  const content = text => ({ type: 'content', content: text });
  const done = { type: 'done' };
  function tool(index, status = 'complete') {
    const search = index === 2;
    return { type: search ? 'search_status' : 'tool_status', tool: search ? 'web_search' : 'read_file',
      tool_call_id: `call-${index}`, status: search && status === 'running' ? 'searching' : status,
      query: '蓝色接口', message: `工具 ${index} ${status}`, detail: `工具 ${index} ${status}` };
  }
  const five = [1, 2, 3, 4, 5].flatMap(i => [tool(i, 'running'), tool(i, i === 3 ? 'failed' : 'complete')]);
  const fuse = '补充：保险丝为 2 A。', label = 'Update: The label faces up.';
  const checking = '进展：正在检查备件。', rewrite = '蓝口接好即可供电。';
  const firstUpdate = [content(main), tool(1), content(fuse)];
  const bothUpdates = [...firstUpdate, tool(2), content(checking), tool(3), content(rewrite), tool(4), content(label)];
  const markedUpdates = [content(main), tool(1), { type: 'answer_start', content_offset: main.length }, content('有记录的接口是绿色的。'), tool(2), content(fuse), tool(3), content(rewrite), tool(4), content(label)];
  const combined = [main, fuse, label].join('\n\n');
  const cases = [
    { name: 'no tail', events: [content(main), tool(1), done], answer: main },
    { name: 'whitespace', events: [content(main), tool(1), content(' \n  '), done], answer: main },
    { name: 'addition', events: [...firstUpdate, done], answer: main + '\n\n' + fuse },
    { name: 'unlabelled addition', events: [content(main), tool(1), content('保险丝为 2 A。'), done], answer: '保险丝为 2 A。', hidden: [main] },
    { name: 'paraphrase', events: [content(main), tool(1), content('蓝口接好即可供电。'), done], answer: '蓝口接好即可供电。', hidden: [main] },
    { name: 'one-sentence result', events: [content('Checking the records.'), tool(1), content('There are 17.'), done], answer: 'There are 17.', hidden: ['Checking the records.'] },
    { name: 'one-sentence result and update in the same continuation', events: [content('Checking the records.'), tool(1), content('There are 17.'), content('\n\n' + label), done],
      answer: 'There are 17.\n\n' + label, hidden: ['Checking the records.'], live: [{ at: 3, answer: 'There are 17.' }, { at: 4, answer: 'There are 17.\n\n' + label, hidden: ['Checking the records.'] }] },
    { name: 'Japanese result', events: [content('台帳を確認します。'), tool(1), content('17件です。'), done], answer: '17件です。', hidden: ['台帳を確認します。'] },
    { name: 'late tool event with an absolute offset', events: [content('値😀。17'), { ...tool(1), content_offset: '値😀。'.length }, done], answer: '17', hidden: ['値😀。'] },
    { name: 'unlabelled correction', events: [content('Résultat initial : 71.'), tool(1), content('Le total exact est 17.'), done], answer: 'Le total exact est 17.', hidden: ['Résultat initial : 71.'] },
    { name: 'short correction after a structured answer', events: [content('结论：蓝色接口。\n\n表中写的是蓝色。'), tool(1), content('红色。'), done], answer: '红色。', hidden: ['结论：蓝色接口。'] },
    { name: 'explicit English update', events: [content('The blue port supplies power.'), tool(1), content('Update: The fuse is 2 A.'), done], answer: 'The blue port supplies power.\n\nUpdate: The fuse is 2 A.' },
    { name: 'first-person main answer with addendum', events: [content('I am number 17.'), tool(1), content('Addendum: Group B.'), done], answer: 'I am number 17.\n\nAddendum: Group B.' },
    { name: 'offset precedes labelled correction', events: [content(main), tool(1), content('記録。'), { type: 'answer_start', content_offset: main.length + 3 }, content('Update: 17.'), done], answer: 'Update: 17.', hidden: [main, '記録。'] },
    { name: 'empty answer boundary', events: [content(main), tool(1), { type: 'answer_start', content_offset: main.length }, content(' \n'), done], answer: main },
    { name: 'progress is the only follow-up', events: [content(main), tool(1), content(checking), done], answer: main, hidden: [checking] },
    { name: 'progress between body and update', count: 2, events: [content(main), tool(1), content(checking), tool(2), content(fuse), done], answer: main + '\n\n' + fuse, hidden: [checking] },
    { name: 'two updates around progress and a rewrite', count: 4, events: [...bothUpdates, done], answer: combined, hidden: [checking, rewrite],
      live: [{ at: firstUpdate.length, answer: main + '\n\n' + fuse }, { at: firstUpdate.length + 2, answer: main + '\n\n' + fuse, hidden: [checking] },
        { at: bothUpdates.length, answer: combined, hidden: [checking, rewrite] }] },
    { name: 'numeric correction after two updates', count: 5, events: [...bothUpdates, tool(5), content('17'), done], answer: '17', hidden: [main, fuse, checking, rewrite, label],
      live: [{ at: bothUpdates.length, answer: combined }, { at: bothUpdates.length + 2, answer: '17', hidden: [main, fuse, label] }] },
    { name: 'corrected body with its own update', count: 3, events: [...firstUpdate, tool(2), content('更正：应使用绿色接口。'), tool(3), content(label), done],
      answer: '更正：应使用绿色接口。\n\n' + label, hidden: [main, fuse] },
    { name: 'final offset inside a row after an update', count: 2, events: [...firstUpdate, tool(2), content(checking),
      { type: 'answer_start', content_offset: main.length + fuse.length + checking.length }, content(label), done], answer: label, hidden: [main, fuse, checking],
      live: [{ at: firstUpdate.length + 4, answer: label, hidden: [main, fuse, checking] }] },
    { name: 'late tool offsets inside one content row', count: 4, events: [content(main + fuse + checking + rewrite + label),
      ...[main, fuse, checking, rewrite].map((_, i, parts) => ({ ...tool(i + 1), content_offset: parts.slice(0, i + 1).join('').length })), done],
      answer: combined, hidden: [checking, rewrite] },
    { name: 'two labelled paragraphs in a single continuation', events: [content(main), tool(1), content([rewrite, fuse, checking, label].join('\r\n\r\n')), done],
      answer: combined, hidden: [checking, rewrite] },
    { name: 'final offset selects new main and its two updates', count: 4, events: [...markedUpdates, done], answer: ['有记录的接口是绿色的。', fuse, label].join('\n\n'),
      hidden: [main, rewrite], live: [{ at: markedUpdates.length, answer: ['有记录的接口是绿色的。', fuse, label].join('\n\n'), hidden: [main, rewrite] }] },
    { name: 'split Markdown update label', events: [content(main), tool(1), content('**Up'), content('date:'), content('** The label faces up.'), done], answer: main + '\n\n' + label,
      live: [{ at: 3, answer: main, hidden: ['Up'] }, { at: 4, answer: main }, { at: 5, answer: main + '\n\n' + label }] },
    { name: 'empty labelled update', events: [content(main), tool(1), content('补充：  '), done], answer: main, hidden: ['补充：'] },
    { name: 'exactly repeated main and update', count: 5, events: [content(main), tool(1), content(main), tool(2), content('补充：' + main), tool(3), content(fuse),
      tool(4), content(fuse), tool(5), content(label), done], answer: combined },
    { name: 'different earlier update still available after correction', count: 2, events: [content(main), tool(1), content('Update: 17'), tool(2), content('17'), done],
      answer: '17', hidden: [main, 'Update: 17'] },
    { name: 'five calls', count: 5, events: [content(progress), tool(1, 'pending'), ...five, content(main), done], answer: main, hidden: [progress], failed: true },
    { name: 'six calls', count: 6, events: [content(main), ...five, content('进行最后一次复核。'), tool(6), content('最终记录齐全。'), done], answer: '最终记录齐全。', hidden: [main, '进行最后一次复核。'] },
    { name: 'mixed follow-up', events: [content(main), tool(1), content('蓝口接好即可供电。保险丝为 2 A。'), done], answer: '蓝口接好即可供电。保险丝为 2 A。', hidden: [main] },
    { name: 'progress with labelled result', events: [content(progress), tool(1), content('补充：接线已修复。'), done], answer: '补充：接线已修复。', hidden: [progress] },
    { name: 'error after partial answer', partial: true, events: [content(progress), tool(1), content('已读到第十七条。'), { type: 'error', message: '读取连接中断' }], answer: '已读到第十七条。', previous: progress, failure: '读取连接中断' },
    ...['cancelled', 'error', 'degraded', 'disconnect'].map(name => ({ name, partial: true,
      events: [content(main), tool(1, 'running'), ...(name === 'disconnect' ? [] : [name === 'degraded' ? { ...done, degraded: true } : { type: name, message: '中断细节' }])], answer: main })),
  ];
  let responses, requests, history;
  const encode = events => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
  await page.route('**/api/chat/stream', route => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ contentType: 'text/event-stream', body: encode(responses.shift() || [done]) });
  });
  await page.route('**/api/sessions/*/messages**', async route => {
    const messages = history || await page.evaluate(() => appState.messages);
    return route.fulfill({ json: messages });
  });
  async function setup(id) {
    await page.evaluate(id => {
      showApp(); appState.token = 'fixture'; appState.user = { id: 7 }; appState.confirmedCacheUserId = '7'; appState.language = 'zh-CN';
      appState.selectedModel = 'gpt-6.2-sol'; appState.currentSession = { id, model: appState.selectedModel };
      appState.currentSessionMemoryMode = 'classic-temp'; appState.messages = []; renderMessages();
    }, id);
  }
  async function run(entry) {
    await page.evaluate(entry => entry === 'send' ? sendMessage('请核对接线记录')
      : triggerAIResponse([{ role: 'user', content: '请核对接线记录' }]), entry);
  }
  const flow = page.locator('#messagesList .message.assistant .message-content > .stream-flow');
  const snapshot = () => page.evaluate(() => {
    const { content, process_trace } = appState.messages.at(-1);
    return { content, trace: typeof process_trace === 'string' ? process_trace : JSON.stringify(process_trace) };
  });
  async function withOpenStream(entry, check) {
    // Hold the SSE connection open while the actual send and regenerate handlers render each batch.
    await page.evaluate(() => {
      const original = window.fetch;
      const stream = new ReadableStream({ start(controller) { window.testSse = controller; } });
      window.fetch = (url, init) => {
        if (!String(url).endsWith('/api/chat/stream')) return original(url, init);
        window.fetch = original;
        window.testSseRequest = JSON.parse(init.body);
        return Promise.resolve(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }));
      };
    });
    const write = events => page.evaluate(wire => window.testSse.enqueue(new TextEncoder().encode(wire)), encode(events));
    const running = run(entry);
    try {
      await check(write);
    } finally {
      await page.evaluate(() => { window.testSse.close(); delete window.testSse; });
      await running;
      const request = await page.evaluate(() => { const body = window.testSseRequest; delete window.testSseRequest; return body; });
      assert.ok(request, entry + ' consumed the local SSE response');
      requests.push(request);
    }
  }
  async function checkAnswer(expected, hidden, stage) {
    const answer = flow.locator(':scope > .execution-answer');
    assert.equal(await answer.count(), 1, stage + ' one answer container');
    assert.equal((await answer.innerText()).trim(), expected, stage);
    const parts = expected.split('\n\n');
    if (parts.length > 1) {
      const paragraphs = await answer.locator(':scope > p').evaluateAll(nodes => nodes.map((el, i) => ({
        text: el.innerText, separated: i === 0 || el.getBoundingClientRect().top > nodes[i - 1].getBoundingClientRect().bottom
      })));
      assert.deepEqual(paragraphs, parts.map(text => ({ text, separated: true })), stage + ' spaced paragraphs in one answer');
    }
    const rendered = (await flow.locator('.stream-flow-content p').allTextContents()).map(text => text.trim());
    for (const part of parts) assert.equal(rendered.filter(text => text === part).length, 1, stage + ' answer paragraph occurs once in the DOM');
    const details = flow.locator('details.execution-process');
    assert.equal(await details.evaluate(el => el.open), false, stage + ' initially collapsed');
    for (const text of hidden) assert.ok(!(await flow.innerText()).includes(text), stage + ' folded');
    await details.locator('summary').evaluate(el => el.click());
    const reports = (await details.locator('.stream-flow-content').allInnerTexts()).join('\n');
    for (const text of hidden) assert.ok(reports.includes(text), stage + ' recovered');
    assert.equal((await answer.innerText()).trim(), expected, stage + ' same answer when expanded');
    await details.locator('summary').evaluate(el => el.click());
  }
  async function checkLiveSixthCall(entry) {
    history = null;
    await setup('live-six-' + entry);
    await withOpenStream(entry, async write => {
      await write([content(progress), ...five, content(main)]);
      await flow.locator('details.execution-process:not([open])').waitFor({ state: 'visible' });
      assert.equal((await flow.locator('.execution-answer').innerText()).trim(), main, entry + ' fifth call');
      await write([tool(6, 'running')]);
      await flow.locator('.execution-live-rows [data-status="running"]').waitFor({ state: 'visible' });
      assert.equal(await flow.locator('.execution-process').count(), 0, entry + ' sixth call restores long workflow');
      assert.ok((await flow.innerText()).includes(progress) && (await flow.innerText()).includes(main));
      await write([tool(6), content('第六次结果。'), done]);
    });
    assert.equal((await flow.locator('.execution-answer').innerText()).trim(), '第六次结果。');
  }
  for (const entry of ['send', 'regenerate']) {
    for (const [i, sample] of cases.entries()) {
      const id = `short-${entry}-${i}`;
      const label = `${entry}/${sample.name}`;
      history = null; requests = []; responses = sample.live ? [] : [sample.events]; await setup(id);
      if (sample.live) {
        await withOpenStream(entry, async write => {
          let cursor = 0;
          for (const { at, answer, hidden = [] } of sample.live) {
            await write(sample.events.slice(cursor, at));
            // Regeneration throttles paints. The answer can stay the same while a new report arrives.
            await page.waitForFunction(({ answer, hidden }) => {
              const flow = document.querySelector('#messagesList .assistant .stream-flow');
              const reports = flow?.querySelector('.execution-process-rows')?.textContent || '';
              return flow?.querySelector('.execution-answer')?.innerText.trim() === answer && hidden.every(text => reports.includes(text));
            }, { answer, hidden });
            await checkAnswer(answer, hidden, label + ' before done at ' + at);
            cursor = at;
          }
          await write(sample.events.slice(cursor));
        });
      } else await run(entry);
      const raw = await snapshot();
      const trace = JSON.parse(raw.trace);
      const source = sample.events.filter(e => e.type === 'content').map(e => e.content).join('');
      // sendMessage stores display-normalized line endings. Its trace retains every original code unit.
      const storedSource = entry === 'send' ? source.replace(/\r\n/g, '\n') : source;
      assert.equal(raw.content.trim(), storedSource.trim(), label + ' stored body');
      assert.equal(trace.flowSegments.filter(s => s.kind === 'content').map(s => s.text).join(''), source, label + ' raw trace');
      assert.equal(trace.interrupted, !!sample.partial, label + ' interrupted');
      async function checkView(stage) {
        assert.equal(await flow.count(), 1, label + stage);
        const details = flow.locator('details.execution-process');
        if (sample.partial) {
          assert.equal(await details.count(), 0, label);
          assert.ok((await flow.innerText()).includes(sample.answer), label + stage + ' preserved partial body');
          if (sample.previous) assert.ok((await flow.innerText()).includes(sample.previous));
          if (sample.failure) {
            const failure = flow.locator('[data-status="failed"]').last();
            await failure.locator('button').evaluate(el => el.click());
            assert.ok((await failure.innerText()).includes(sample.failure), label + stage + ' preserved failure reason');
          }
          return;
        }
        await checkAnswer(sample.answer, sample.hidden || [], label + stage);
        assert.ok((await details.locator('summary').innerText()).includes(`${sample.count || 1} 次`), label + ' count');
        if (sample.failed) {
          await details.locator('summary').evaluate(el => el.click());
          const row = details.locator('[data-status="failed"]');
          await row.locator('button').evaluate(el => el.click());
          assert.ok((await row.innerText()).includes('工具 3 failed'), label + ' failure detail');
        }
      }
      await checkView(' final');
      assert.deepEqual(await snapshot(), raw, label + ' disclosure mutated originals');
      history = [{ id: 700 + i, role: 'assistant', content: raw.content, process_trace: raw.trace, model: 'gpt-6.2-sol' }];
      await page.evaluate(id => loadSession(id), id);
      await page.waitForFunction(id => appState.messages.at(-1)?.id === id, 700 + i);
      await checkView(' history');
      assert.deepEqual(await snapshot(), raw, label + ' history originals');
      assert.equal(requests.length, 1, label + ' request count including history and disclosure');
    }
    history = null; requests = []; responses = [[content('断点')], [content('继续。'), done]];
    await setup('plain-' + entry); await run(entry);
    assert.equal(requests.length, 2, entry + ' recovers a plain text interruption');
    assert.equal(requests[1].continuationAttempt, 1);
    assert.match((await snapshot()).content, /继续。/);
    const body = page.locator('#messagesList .message.assistant .message-content > .message-text');
    assert.match(await body.innerText(), /继续。/, entry + ' recovered suffix in final DOM');
    history = null; requests = []; responses = [[content('断点')], [content('续传中'), tool(1, 'failed'), content('保留此结论。')]];
    await setup('recovery-tool-' + entry); await run(entry);
    assert.equal(requests.length, 2, entry + ' no retry after a tool in the continuation');
    assert.match(await body.innerText(), /保留此结论。/);
    assert.ok(JSON.parse((await snapshot()).trace).interrupted);
    const failure = body.locator('.stream-flow-event[data-status="failed"]').first();
    await failure.locator('button').evaluate(el => el.click());
    assert.match(await failure.innerText(), /工具 1 failed/, entry + ' recovery tool failure remains accessible');
    history = null; requests = []; responses = [[content('断点')], [content('照合'), { ...tool(1), content_offset: 2 }, content('17'), done]];
    await setup('recovery-offset-' + entry); await run(entry);
    assert.equal(requests.length, 2);
    assert.equal((await flow.locator('.execution-answer').innerText()).trim(), '17', entry + ' tool offset relative to continuation');
    await checkLiveSixthCall(entry);
  }
  checks.push(`Full Web send/regenerate + session history: ${cases.length} cases each; live updates with spaced paragraphs, disclosure, numeric correction, final offset, fifth-to-sixth transition, preserved originals and no tool replay`);

  const originalReply = '上一次保存的回复。';
  const partial = '首段已送达。', suffix = '续传片段也已送达。';
  const degraded = { type: 'done', degraded: true };
  const foldRequests = [];
  await page.route('**/messages/*/regeneration', route => {
    foldRequests.push(route.request().url());
    return route.fulfill({ json: { success: true, process_trace: { regeneration: { state: 'previous_collapsed' } } } });
  });
  for (const [id, streams, expected] of [
    ['degraded-regeneration', [[content(partial), degraded]], partial],
    ['degraded-continuation', [[content(partial)], [content(suffix), degraded]], partial + '\n\n' + suffix]
  ]) {
    history = null; requests = []; responses = streams.slice(); await setup(id);
    await page.evaluate(original => {
      appState.messages = [{ id: 81, role: 'user', content: '请核对记录。' }, { id: 82, role: 'assistant', content: original }];
      renderMessages();
    }, originalReply);
    const replies = page.locator('#messagesList .message.assistant');
    await replies.locator('.regenerate-btn').click();
    // The same live toast element is reused. Record each DOM update, including notices replaced in the same turn.
    const notices = await page.evaluateHandle(() => {
      const texts = [];
      const observer = new MutationObserver(records => {
        for (const record of records) {
          if (record.target.id === 'toastNotification') {
            for (const node of record.addedNodes) texts.push(node.textContent);
          }
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      return { texts, observer };
    });
    await page.locator('#regenerateModal.active .regenerate-confirm-btn').click();
    await page.waitForFunction(log => log.texts.includes('重新生成失败，已保留原回复'), notices);
    const shown = await notices.evaluate(({ texts, observer }) => { observer.disconnect(); return texts; });
    await notices.dispose();
    assert.equal(await page.locator('#toastNotification.show').innerText(), '重新生成失败，已保留原回复', id);
    assert.doesNotMatch(shown.join('\n'), /成功|已(?:重新)?生成|生成完成|续传完成/, id + ' never announced success');
    const bodies = replies.locator('.message-content > .message-text');
    assert.deepEqual((await bodies.allInnerTexts()).map(text => text.trim()), [originalReply, expected], id + ' original and partial body');
    assert.ok(await bodies.first().isVisible() && await bodies.last().isVisible(), id + ' both replies visible');
    assert.equal(await replies.locator('.previous-reply-toggle').count(), 0, id + ' original stays expanded');
    assert.equal(foldRequests.length, 0, id + ' no request to mark the previous reply replaced');
    assert.equal(requests.length, streams.length, id + ' no additional stream');
    if (streams.length === 2) assert.equal(requests[1].continuationPrefix, partial, id + ' resumed at the cutoff');
  }
  checks.push('Regenerate button and confirmation: direct and recovered degraded done keep both replies visible, with a failure toast, no success toast and no fold request');

  const toolRow = { kind: 'tool', toolCallId: 'legacy-tool', title: 'Read', detail: '记录详情', status: 'done' };
  const prefix = '原始记录😀。', report = '校对中。', answer = '17 件。';
  const original = prefix + report + answer;
  const tools = [{ id: toolRow.toolCallId, tool: 'read_file', summary: toolRow.title, status: 'complete', detail: toolRow.detail, content_offset: prefix.length }];
  for (const [i, trace] of [
    { tools, flowSegments: [toolRow], finalAnswerOffset: prefix.length + report.length },
    { tools, flowSegments: [toolRow, { kind: 'content', text: answer, content_offset: prefix.length + report.length }], finalAnswerOffset: prefix.length + report.length },
    { tools, finalAnswerOffset: prefix.length + report.length }
  ].entries()) {
    const id = 'older-trace-' + i;
    const stored = { id: 900 + i, role: 'assistant', content: original, process_trace: JSON.stringify(trace) };
    await setup(id); history = [stored]; requests = [];
    await page.evaluate(id => loadSession(id), id);
    await page.waitForFunction(id => appState.messages.at(-1)?.id === id, stored.id);
    assert.equal((await flow.locator('.execution-answer').innerText()).trim(), answer, id);
    await flow.locator('details > summary').evaluate(el => el.click());
    const rows = await flow.locator('.execution-process-rows > *').allTextContents();
    assert.deepEqual(rows.map(text => text.trimEnd()), [prefix, 'Read记录详情', report], id + ' exact position of tool in archived text');
    assert.deepEqual(await snapshot(), { content: original, trace: stored.process_trace });
    assert.equal(requests.length, 0);
  }
  const continued = { flowSegments: [{ kind: 'content', text: report, content_offset: 0 }, toolRow,
    { kind: 'content', text: answer, content_offset: report.length }], finalAnswerOffset: report.length };
  await setup('continued-history'); history = [{ id: 999, role: 'assistant', content: original, process_trace: JSON.stringify(continued) }]; requests = [];
  await page.evaluate(() => loadSession('continued-history'));
  await page.waitForFunction(() => appState.messages.at(-1)?.id === 999);
  assert.equal((await flow.locator('.execution-answer').innerText()).trim(), answer);
  await flow.locator('details > summary').evaluate(el => el.click());
  const previous = await flow.locator('.execution-process-rows').innerText();
  assert.ok(previous.includes(prefix) && previous.includes(report), 'persisted text continuation prefix recovered');
  assert.deepEqual(await snapshot(), { content: original, trace: JSON.stringify(continued) });
  assert.equal(requests.length, 0);
  checks.push('Full session reload: tool-only rows, bounded UTF-16 offsets, legacy tools array and merged text with continuation-relative offsets; original message and trace preserved');
}

async function browserChecks() {
  const { chromium, webkit } = requireFromRoot('playwright');
  const engine = process.env.RAI_BROWSER_ENGINE === 'webkit' ? webkit : chromium;
  const browser = await engine.launch({ headless: true,
    ...(process.env.RAI_QR_BROWSER_EXECUTABLE ? { executablePath: process.env.RAI_QR_BROWSER_EXECUTABLE } : {}) });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const origin = 'https://tool-finalization.test';
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname.startsWith('/api/')) {
        const body = url.pathname.endsWith('/runtime-config') ? {} : { success: true, messages: [], models: [], sessions: [], memories: [], count: 0, enabled: false };
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      }
      const relative = 'public/' + (url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
      const file = path.resolve(root, relative);
      if (!file.startsWith(path.resolve(root, 'public') + path.sep)) return route.fulfill({ status: 404, body: '' });
      try {
        const candidate = overlay && path.join(overlay, relative);
        const actual = candidate && fs.existsSync(candidate) ? candidate : file;
        const body = fs.readFileSync(actual);
        const mime = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.png': 'image/png' }[path.extname(actual)] || 'application/octet-stream';
        return route.fulfill({ contentType: mime, body });
      } catch (_) { return route.fulfill({ status: 404, body: '' }); }
    });
    await page.goto(origin + '/');
    await page.waitForFunction(() => typeof prepareMessageElement === 'function' && typeof finishMessageNodeInPlace === 'function');
    const counts = await page.evaluate(() => {
      appState.user = { id: 7 }; appState.token = 'fixture';
      appState.currentSession = { id: 'tool-round-fixture', title: 'fixture', model: 'gpt-6-luna' };
      const bodies = [];
      for (const rounds of [0, 2, 3, 8, 9]) {
        const text = 'FINAL_BODY_' + rounds + '_ONCE';
        const trace = { flowSegments: [{ kind: 'content', content_offset: 0, text: 'Progress\n' },
          ...Array.from({ length: rounds }, (_, index) => ({ kind: 'tool', title: 'Read', status: 'done', toolCallId: 'r' + index })),
          { kind: 'content', content_offset: 9, text }], finalAnswerOffset: rounds > 8 ? 9 : -1 };
        const final = { id: 100 + rounds, role: 'assistant', content: 'Progress\n' + text,
          model: 'gpt-6-luna', process_trace: trace };
        const saved = prepareMessageElement(final, { animate: false });
        document.getElementById('messagesList').appendChild(saved);
        const before = (saved.textContent.match(new RegExp(text, 'g')) || []).length;
        const live = prepareMessageElement({ ...final, is_live_stream: true }, { animate: false });
        document.getElementById('messagesList').appendChild(live);
        finishMessageNodeInPlace(live, final, { sessionId: appState.currentSession.id, generation: appState.sessionNavigationGeneration });
        const after = (live.textContent.match(new RegExp(text, 'g')) || []).length;
        bodies.push({ rounds, saved: before, finalized: after, messageTextNodes: live.querySelectorAll('.message-content > .message-text').length });
        saved.remove(); live.remove();
      }
      return bodies;
    });
    for (const item of counts) {
      assert.equal(item.saved, 1, `Reload body duplicated after ${item.rounds} rounds`);
      assert.equal(item.finalized, 1, `Completion graft duplicates body after ${item.rounds} rounds`);
      assert.equal(item.messageTextNodes, 1);
    }
    checks.push('Full index/app browser: one saved/completed DOM body at 0/2/3/8/9 rounds (' + engine.name() + ')');
    if (!process.argv.includes('--baseline-evidence')) await checkProductStreams(page);
  } finally { await browser.close(); }
}

(async () => {
  if (process.argv.includes('--baseline-evidence')) {
    const short = emitter(2);
    short.emit('Already delivered.');
    short.emit('[RAI_FINAL]Repeated delivery.');
    assert.equal(short.events.filter(event => event.type === 'answer_start').length, 1,
      'Baseline currently accepts the separate final boundary even at two rounds');
    const handoff = exerciseHandoff([{ results: [resultCall('check')], text: 'Already delivered.' }]);
    assert.equal(handoff.conversationMessages.find(message => message.role === 'assistant').content, null,
      'Baseline drops the previously streamed assistant content');
    console.log('BASELINE CONFIRMED: separate-final boundary accepted at 2 rounds; next tool request receives assistant.content=null.');
    if (process.argv.includes('--browser')) {
      await browserChecks();
      console.log(checks.at(-1));
    }
    return;
  }
  assert.equal(typeof buildToolRoundInstruction, 'function', 'Authoritative completed-round policy is missing');
  for (const count of [0, 1, 2, 3, 8]) {
    assert.match(buildToolRoundInstruction(count), /one ordinary answer/);
    assert.match(buildToolRoundInstruction(count), /Do not regenerate/);
  }
  for (const count of [9, 10, 45]) assert.match(buildToolRoundInstruction(count), /one self-contained final summary/);
  assert.throws(() => buildToolRoundInstruction(-1));
  assert.throws(() => buildToolRoundInstruction(1.5));
  const en = prompt.buildSystemPrompt({ promptLanguage: 'en' });
  const zh = prompt.buildSystemPrompt({ promptLanguage: 'zh-CN' });
  assert.match(en, /Through 8 completed rounds/);
  assert.match(en, /9 or more completed rounds/);
  assert.match(zh, /8\u8f6e/); assert.match(zh, /9\u8f6e/);
  assert.notEqual(buildToolRoundInstruction(8, 'zh-CN'), buildToolRoundInstruction(9, 'zh-CN'));
  checks.push('Bilingual 0..8/9+ authoritative policy, valid integer count');

  const batch = id => ({ results: [resultCall(id)], text: 'Visible body before ' + id });
  const retryPath = between(server, 'for (let continueAttempt = 0;', '                        pendingToolCalls = normalizeToolCalls(continueAccumulatedToolCalls, clientFileExecution);');
  assert.doesNotMatch(retryPath, /completedToolRounds\s*(?:\+\+|\+=)/,
    'A provider stream retry must not count as another completed tool round');
  for (const count of [2, 3, 8, 9]) {
    const result = exerciseHandoff(Array.from({ length: count }, (_, index) => batch('r' + index)));
    assert.equal(result.completedToolRounds, count);
    const status = result.conversationMessages.filter(m => m.name === 'rai_tool_round_status');
    assert.equal(status.length, count);
    assert.equal(status.at(-1).content, buildToolRoundInstruction(count, 'en', count));
    assert.equal(result.conversationMessages.filter(m => m.role === 'assistant' && m.name !== 'rai_tool_round_status').at(-1).content, 'Visible body before r' + (count - 1));
  }
  assert.equal(exerciseHandoff([{ results: Array.from({ length: 12 }, (_, n) => resultCall('same-' + n)), text: 'Already shown.' }]).completedToolRounds, 1);
  assert.equal(exerciseHandoff([{ results: [], interjection: true }, batch('r0'), { results: [], interjection: true }]).completedToolRounds, 1);
  assert.equal(exerciseHandoff([{ results: [resultCall('error', true)] }]).completedToolRounds, 1, 'Returned error is completed; thrown/unfinished calls have no handoff');
  assert.equal(exerciseHandoff([{ results: [] }]).completedToolRounds, 0);
  for (const calls of [1, 5, 6]) {
    const results = Array.from({ length: calls }, (_, i) => resultCall('parallel-' + i, i === 0));
    const handoff = exerciseHandoff([{ results }, { results: [], interjection: true }]);
    assert.equal(handoff.completedToolRounds, 1);
    const instruction = handoff.conversationMessages.find(message => message.name === 'rai_tool_round_status').content;
    assert.equal(instruction, buildToolRoundInstruction(1, 'en', calls));
    assert.equal(instruction.includes('If already given'), calls <= 5);
    assert.equal(buildToolRoundInstruction(1, 'zh-CN', calls).includes('若主体已给'), calls <= 5);
    assert.doesNotMatch(instruction, /one self-contained final summary/);
  }
  checks.push('Shared continuation: 1/5/6 calls in one batch, including failure and interjection; short instructions only through 5');
  checks.push('Actual Web handoff: 12 calls=1 round; 2/3/8/9 batches; no-result/interjection excluded; text retained; append-only round status');
  const gemini = vm.createContext({ messageContentAsText: content => content });
  vm.runInContext(between(server, 'function getCanonicalSystemInstruction(', 'function buildChatToolDefinitions(')
    + '\nglobalThis.convert=buildGeminiContinuationContents;globalThis.system=getCanonicalSystemInstruction;', gemini);
  const continuedMessages = exerciseHandoff([batch('gemini')]).conversationMessages;
  const geminiParts = gemini.convert(continuedMessages)[0].parts;
  assert.equal(geminiParts[0].text, 'Visible body before gemini', 'Gemini must also retain streamed tool-call text');
  assert.equal(geminiParts[1].functionCall.name, 'read_file');
  assert.match(JSON.stringify(gemini.convert(continuedMessages)), /1 completed tool rounds/);
  checks.push('Actual Gemini converter: assistant text + functionCall and current completed-round instruction preserved');

  for (const count of [0, 2, 3, 8, 9]) {
    const e = emitter(count);
    e.emit('Progress\n');
    e.emit('[RAI_FI'); e.emit('NAL]'); e.emit('Only final body.');
    assert.equal(e.events.filter(event => event.type === 'answer_start').length, count > 8 ? 1 : 0);
    assert.equal(e.events.filter(event => event.type === 'content').map(event => event.content).join('').split('Only final body.').length - 1, 1);
  }
  const stale = emitter(2);
  stale.emit('[RAI_FINAL]Early text.');
  assert.equal(stale.events.filter(event => event.type === 'answer_start').length, 0);
  stale.crossNinth(); stale.emit('More progress.');
  assert.equal(stale.events.filter(event => event.type === 'answer_start').length, 0, 'An early marker cannot become eligible later');
  stale.emit('[RAI_FINAL]Late final.');
  assert.equal(stale.events.filter(event => event.type === 'answer_start').length, 1);
  assert.equal(stale.value('serverFinalAnswerOffset'), 'Early text.More progress.'.length);
  for (const early of ['[RAI_FINAL]', 'Progress[RAI_FINAL]', 'Progress[RAI_FI']) {
    const pending = emitter(8);
    pending.emit(early); pending.crossNinth();
    pending.emit(early.endsWith('[RAI_FI') ? 'NAL]Later progress.' : 'Later progress.');
    assert.equal(pending.events.filter(event => event.type === 'answer_start').length, 0,
      'A marker begun before the ninth completed batch cannot become eligible later: ' + early);
    pending.emit('[RAI_FINAL]One final answer.');
    assert.equal(pending.events.filter(event => event.type === 'answer_start').length, 1);
  }
  checks.push('Actual parser/SSE emitter: 8 is short, 9 eligible, split/early markers, exactly one body/start');

  for (const calls of [1, 5, 6]) await agentLoop(1, calls);
  for (const count of [2, 3, 8, 9]) await agentLoop(count, count === 3 ? 4 : 1);
  checks.push('Actual managed-agent loop: 2/3/8/9 rounds, parallel tools=one batch, preserved assistant content, one final provider response');
  if (process.argv.includes('--browser')) await browserChecks();
  for (const check of checks) console.log('PASS ' + check);
})().catch(error => { console.error(error); process.exitCode = 1; });
