#!/usr/bin/env node

'use strict';

const assert = require('assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const bcrypt = require('bcrypt');
const sqlite3 = require('sqlite3').verbose();
const { createSoftwareClientAuth } = require('../lib/software-client-auth');

const ROOT = path.resolve(__dirname, '..');
const STARTUP_TIMEOUT_MS = 45_000;
const FINAL_TEXT = 'Runtime skill loop passed.';
const shortToolCounts = { 'short-one': 1, 'short-five': 5, 'short-six': 6, 'short-presearch': 5 };
const deliveredAnswer = '结论：使用蓝色接口。';
const activeServers = new Set();

function randomSecret(bytes = 48) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      activeServers.add(server);
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function closeServer(server) {
  if (!server?.listening) return Promise.resolve();
  activeServers.delete(server);
  return new Promise((resolve) => server.close(resolve));
}

function readJsonRequest(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    request.on('data', (chunk) => {
      total += chunk.length;
      if (total > (request.url.endsWith('/responses/input_tokens') ? 10 : 2) * 1024 * 1024) {
        reject(new Error('mock provider request exceeded 2 MiB'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

function writeSse(response, events) {
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'close'
  });
  for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
  response.end('data: [DONE]\n\n');
}

function openAiText(text, finishReason = 'stop') {
  return { choices: [{ delta: { content: text }, finish_reason: finishReason }] };
}

function openAiToolCalls(names) {
  return {
    choices: [{
      delta: {
        tool_calls: names.map((name, index) => ({
          index,
          id: `call_${index}_${crypto.randomBytes(4).toString('hex')}`,
          type: 'function',
          function: { name: 'read_skill', arguments: JSON.stringify({ name }) }
        }))
      },
      finish_reason: 'tool_calls'
    }]
  };
}

function allText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(allText).join('\n');
  if (!value || typeof value !== 'object') return '';
  return Object.values(value).map(allText).join('\n');
}

function hasObjectKey(value, wantedKey) {
  if (!value || typeof value !== 'object') return false;
  if (Object.hasOwn(value, wantedKey)) return true;
  return Object.values(value).some((child) => hasObjectKey(child, wantedKey));
}

function count(text, needle) {
  return String(text).split(needle).length - 1;
}

function createProviderMock() {
  const errors = [];
  const observations = [];
  const memoryFixtures = { items: [], ids: [] };
  let releaseInterjection;
  const interjectionGate = new Promise(resolve => { releaseInterjection = resolve; });
  const server = http.createServer(async (request, response) => {
    try {
      const body = await readJsonRequest(request);
      const text = allText(body);
      const scenarioMatch = text.match(/scenario:([a-z-]+)/);
      const scenario = scenarioMatch?.[1] || '';
      const isGemini = request.url.includes('/gemini/');
      const systemText = isGemini ? allText(body.systemInstruction) : allText((body.messages || []).filter((item) => item.role === 'system'));
      const hasToolResult = isGemini
        ? hasObjectKey(body, 'functionResponse')
        : (body.messages || []).some((item) => item.role === 'tool');
      observations.push({ scenario, url: request.url, body, systemText, hasToolResult });

      if (shortToolCounts[scenario]) {
        const names = ['mermaid', 'ask_user', 'memory', 'web_sources', 'sandbox', 'documents'];
        writeSse(response, hasToolResult ? [openAiText('[TITLE]接线记录[/TITLE]')]
          : [openAiText(deliveredAnswer, null), openAiToolCalls(names.slice(0, shortToolCounts[scenario]))]);
        return;
      }

      if (request.url.endsWith('/responses/input_tokens')) {
        const input = JSON.stringify(body.input || []);
        assert.equal(body.stream, undefined); assert.equal(body.max_output_tokens, undefined);
        if (scenario === 'client-ppt-count-unavailable') {
          response.writeHead(503, { 'Content-Type': 'application/json' });
          response.end('{}'); return;
        }
        const inputTokens = input.includes('scenario:client-ppt-context') ? 40745
          : Buffer.byteLength(input + JSON.stringify(body.tools || []), 'utf8');
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ input_tokens: inputTokens }));
        return;
      }

      if (body.model === 'codex-auto-review') {
        const command = JSON.parse(body.messages[1].content).arguments.command;
        response.writeHead(command === 'unavailable' ? 503 : 200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ message: { content: command === 'invalid-response' ? 'invalid'
          : JSON.stringify({ allowed: command !== 'Remove-Item *', reason: 'Fixture review result.' }) } }] }));
        return;
      }
      if (!body.stream && systemText.includes('Summarize quoted conversation data')) {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ message: { content: 'Word checkpoint saved; continue from the latest completed step without replay.' } }], usage: { prompt_tokens: 64, completion_tokens: 12, total_tokens: 76 } }));
        return;
      }
      if (scenario === 'client-interjection') {
        if (!text.includes('CORRECT_REPORT_TITLE')) {
          await interjectionGate;
          writeSse(response, [openAiText('Initial draft. ')]);
        } else {
          assert.ok((body.messages || []).some(message => message.role === 'user' && message.content === 'CORRECT_REPORT_TITLE'));
          assert.ok(!(body.messages || []).some(message => Array.isArray(message.tool_calls) && !message.tool_calls.length));
          writeSse(response, [openAiText(FINAL_TEXT)]);
        }
        return;
      }
      const pptScenario = scenario === 'client-ppt-context' || scenario === 'client-ppt-count-unavailable';
      if (pptScenario || ['client-long-word', 'client-large-context', 'client-context-limit', 'client-pretruncated', 'client-paginated'].includes(scenario)) {
        const messages = body.messages || [];
        assert.ok(messages.filter(message => String(message.content || '').startsWith('[Earlier conversation summary')).length <= 1,
          'repeated compaction replaces the old summary instead of accumulating protected summaries');
        const results = messages.filter(message => message.role === 'tool');
        const latest = results.length ? JSON.parse(results.at(-1).content) : null;
        const completed = latest ? Number((latest.content || latest.stdout).match(/^CHECKPOINT=(\d+)/)[1]) : 0;
        const ids = new Set(messages.flatMap(message => (message.tool_calls || []).map(call => call.id)));
        for (const result of results) assert.ok(ids.has(result.tool_call_id), 'compaction must retain matching tool calls');
        if (scenario === 'client-context-limit' && completed) {
          const result = JSON.parse(results.at(-1).content);
          assert.equal(result.success, true);
          assert.equal(result.revision, Buffer.alloc(32).toString('base64'));
          assert.equal(result.context_truncated, true);
          assert.match(result.context_truncation_notice, /do not repeat/i);
          assert.match(result.content, /output omitted/);
          assert.match(result.content, /END_CHECKPOINT$/);
        }
        if (pptScenario && completed) {
          assert.equal(latest.output, undefined, 'duplicate command output is removed only from model context');
          assert.equal(latest.success, true); assert.equal(latest.exit_code, 0);
          if (completed === 7) {
            assert.match(latest.stdout, /END_CHECKPOINT$/);
            if (!latest.context_truncated) assert.equal(Buffer.byteLength(latest.stdout), 173416);
          }
        }
        const steps = scenario === 'client-long-word' ? 45 : pptScenario ? 7 : ['client-context-limit', 'client-pretruncated', 'client-paginated'].includes(scenario) ? 1 : 8;
        if (completed < steps) writeSse(response, [openAiText('Report checkpoint in progress. ', null), { choices: [{ delta: { tool_calls: [{ index: 0, id: `word_${completed}`, type: 'function',
          function: pptScenario
            ? { name: 'sandbox_exec', arguments: JSON.stringify({ script: `PPT_CHECKPOINT=${completed + 1}`, output_path: 'ppt_workflow.txt' }) }
            : { name: 'read_code', arguments: JSON.stringify({ path: 'report.docx', offset: completed + 1, limit: 1 }) } }] }, finish_reason: 'tool_calls' }] }]);
        else writeSse(response, [openAiText(FINAL_TEXT)]);
        return;
      }

      if (scenario === 'retry-primary') {
        const attempt = observations.filter(item => item.scenario === scenario).length;
        assert.equal(attempt, 1, 'an accepted GPT stream is never replayed');
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.end(`data: ${JSON.stringify(openAiText('partial-1 ', null))}\n\n`);
        return;
      }

      if (scenario.startsWith('client-continuation-payment') || scenario === 'client-continuation-gpt-transient') {
        if (hasToolResult) {
          const primary = request.url.startsWith('/primary/');
          const transient = scenario === 'client-continuation-gpt-transient';
          response.writeHead(transient && primary ? 503 : 402, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: 'PRIVATE_PROVIDER_BILLING_BODY' }));
        } else writeSse(response, [scenario.endsWith('-reasoning') ? { choices: [{ delta: { reasoning_content: 'Checkpoint reasoning.' } }] }
          : openAiText('Checkpoint retained. ', null), { choices: [{ delta: { tool_calls: [{ index: 0,
          id: 'payment_checkpoint', type: 'function', function: { name: 'read_code', arguments: JSON.stringify({ path: 'fixture.txt', offset: 1, limit: 1 }) } }] }, finish_reason: 'tool_calls' }] }]);
        return;
      }

      if (scenario === 'client-rounds-retry') {
        const results = (body.messages || []).filter(item => item.role === 'tool');
        if (results.length === 5) {
          const attempts = observations.filter(item => item.scenario === scenario
            && (item.body.messages || []).filter(message => message.role === 'tool').length === 5).length;
          assert.equal(attempts, 1, 'an accepted GPT tool continuation is never replayed');
          response.writeHead(200, { 'Content-Type': 'text/event-stream' });
          response.end(`data: ${JSON.stringify(openAiText('round-partial-1 ', null))}\n\n`);
          return;
        }
        if (results.length < 10) {
          writeSse(response, [{ choices: [{ delta: { tool_calls: [{ index: 0, id: `round_${results.length}`, type: 'function',
            function: { name: 'read_code', arguments: JSON.stringify({ path: 'fixture.txt', offset: results.length + 1, limit: 1 }) } }] }, finish_reason: 'tool_calls' }] }]);
        } else writeSse(response, [openAiText(FINAL_TEXT)]);
        return;
      }

      if (scenario.startsWith('client-') || scenario.startsWith('settings-')) {
        assert.match(systemText, /Windows\/UWP/);
        assert.match(systemText, /Windows PowerShell/);
        assert.match(systemText, /cmd\.exe/);
        assert.doesNotMatch(systemText, /沙箱隔离且离线|sandbox is isolated\/offline|文件\/命令→sandbox/);
      }

      if (scenario === 'memory-batch-save' || scenario === 'memory-batch-delete') {
        const name = scenario === 'memory-batch-save' ? 'save_memory' : 'delete_memory';
        if (!hasToolResult) {
          assert.ok(body.tools.some(tool => tool.function?.name === name), `${name} must be available`);
          const args = name === 'save_memory' ? { memories: memoryFixtures.items } : { memory_ids: memoryFixtures.ids };
          writeSse(response, [{ choices: [{ delta: { tool_calls: [{ index: 0, id: `memory_${name}`, type: 'function',
            function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] }]);
        } else {
          const result = JSON.parse(body.messages.find(message => message.role === 'tool').content);
          assert.equal(result.success, true);
          assert.equal(result[name === 'save_memory' ? 'saved_count' : 'deleted_count'], 500);
          assert.ok(result.backup_version_id);
          writeSse(response, [openAiText(`${FINAL_TEXT} [TITLE]memory batch[/TITLE]`)]);
        }
        return;
      }

      if (scenario.startsWith('settings-')) {
        const definition = (body.tools || []).find((tool) => tool.function?.name === 'cxrai_setting');
        if (!definition) errors.push(`${scenario}: native settings definition missing`);
        if (!hasToolResult && ['settings-list', 'settings-get'].includes(scenario)) {
          const args = scenario === 'settings-get' ? { action: 'get', name: 'theme' } : { action: 'list' };
          writeSse(response, [{ choices: [{ delta: { tool_calls: [{ index: 0, id: `native_${scenario}`,
            type: 'function', function: { name: 'cxrai_setting', arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] }]);
          return;
        }
        if (hasToolResult && !text.includes('SYNTHETIC_NATIVE_SETTINGS_RESULT')) {
          errors.push(`${scenario}: synthetic settings result missing from continuation`);
        }
        writeSse(response, [openAiText(`${FINAL_TEXT} [TITLE]native preferences[/TITLE]`)]);
        return;
      }

      if (scenario.startsWith('agent-')) {
        const tools = (body.tools || []).map(tool => tool.function?.name);
        if (scenario === 'agent-legacy') {
          assert.ok(!tools.includes('enable_agent_mode') && !tools.includes('edit_code'), 'legacy capability boundary');
          writeSse(response, [openAiText(FINAL_TEXT)]);
          return;
        }
        assert.ok(tools.includes('enable_agent_mode') && tools.includes('edit_code'), 'Chat can activate code tools');
        const earlier = observations.filter(item => item.scenario === scenario);
        if (earlier.length > 1) {
          assert.deepEqual(body.tools, earlier[0].body.tools, 'mode activation keeps tool prefix stable');
          const previous = earlier.at(-2).body.messages;
          assert.deepEqual(body.messages.slice(0, previous.length), previous, 'continuation only appends to request history');
        }
        const results = (body.messages || []).filter(item => item.role === 'tool').map(item => JSON.parse(item.content));
        const call = (name, args = {}) => writeSse(response, [{ choices: [{ delta: { tool_calls: [{ index: 0,
          id: `agent_${results.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] }]);
        if (!results.length) { call('enable_agent_mode'); return; }
        if (scenario === 'agent-denied') {
          assert.equal(results[0].error, 'user_denied');
          assert.ok(!text.includes('AGENT_SKILL_BODY_MARKER'));
        } else if (results.length === 1) {
          assert.equal(results[0].agent_mode, true);
          assert.equal(count(text, 'AGENT_SKILL_BODY_MARKER'), 1);
          call('read_skill', { name: 'ponytail' }); return;
        } else if (results.length === 2) {
          assert.equal(results[1].already_loaded, true, 'activated skill is deduplicated');
          assert.equal(count(text, 'AGENT_SKILL_BODY_MARKER'), 1);
          call('read_code', { path: '.gitignore', offset: 1, limit: 20 }); return;
        } else if (results.length === 3) {
          assert.equal(results[2].revision, Buffer.alloc(32).toString('base64'), 'revision survives result normalization');
          assert.equal(results[2].content, '1: old\n');
          call('edit_code', { path: '.gitignore', revision: results[2].revision, old_text: 'old', new_text: 'new' }); return;
        } else {
          assert.equal(results[3].success, true, 'edit result reaches provider');
        }
        writeSse(response, [openAiText(FINAL_TEXT)]);
        return;
      }

      if (scenario.startsWith('client-')) {
        const markerCount = count(text, 'CLIENT_SKILL_BODY_MARKER');
        if (scenario === 'client-unused') {
          if (markerCount !== 0) errors.push('client-unused: unused body was expanded');
          writeSse(response, [openAiText(`${FINAL_TEXT} [TITLE]client unused[/TITLE]`)]);
          return;
        }
        if (systemText.includes('CLIENT_SKILL_BODY_MARKER')) errors.push('client: body changed the stable system prompt');
        if (scenario === 'client-selected') {
          if (markerCount !== 1) errors.push('client-selected: explicit @ body missing or duplicated');
          if (!hasToolResult) { writeSse(response, [openAiToolCalls(['documents'])]); return; }
          if (!text.includes('already_loaded')) errors.push('client-selected: repeated read was not deduplicated');
        } else if (scenario === 'client-read') {
          if (!hasToolResult) {
            if (markerCount !== 0) errors.push('client-read: body arrived before a read');
            writeSse(response, [openAiToolCalls(['custom-workflow'])]); return;
          }
          if (markerCount !== 1) errors.push('client-read: returned client body was lost or duplicated');
        }
        writeSse(response, [openAiText(`${FINAL_TEXT} [TITLE]client skills[/TITLE]`)]);
        return;
      }

      if (scenario === 'fallback' && body.model === 'gpt-6.2-sol') {
        response.writeHead(503, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'forced primary failure' }));
        return;
      }

      if (scenario === 'authority') {
        if (systemText) errors.push(`${scenario}: unexpected system instruction`);
        writeSse(response, [openAiText(`${FINAL_TEXT} [TITLE]${scenario}[/TITLE]`)]);
        return;
      }
      if (scenario === 'memory-off') {
        if (!systemText.includes('# RAI') || !systemText.includes('rai-product:')) {
          errors.push('memory-off: temporary conversation omitted canonical core prompt and skills catalog');
        }
        if (!hasToolResult) {
          writeSse(response, [openAiToolCalls(['rai-product'])]);
          return;
        }
        if (count(text, '[Trusted RAI skill: rai-product]') !== 1) {
          errors.push('memory-off: rai-product skill was not loaded into the continuation prompt');
        }
        writeSse(response, [openAiText(`${FINAL_TEXT} memory-off [TITLE]memory-off[/TITLE]`)]);
        return;
      }

      if (hasToolResult) {
        const initial = observations.find(o => o.scenario === scenario && !o.hasToolResult);
        if (initial && initial.systemText !== systemText) errors.push(scenario + ': skill load rewrote stable system prefix');
        if (scenario === 'invalid') {
          if (text.includes('[Trusted RAI skill:')) errors.push('invalid: untrusted skill reached system instruction');
        } else if (scenario === 'limits') {
          for (const name of ['memory', 'mermaid', 'ask_user']) {
            if (count(text, `[Trusted RAI skill: ${name}]`) !== 1) errors.push(`limits: ${name} was not loaded exactly once`);
          }
          if (text.includes('[Trusted RAI skill: web_sources]')) errors.push('limits: fourth unique skill bypassed the three-skill cap');
        } else if (count(text, '[Trusted RAI skill: mermaid]') !== 1) {
          errors.push(`${scenario}: canonical system instruction omitted the loaded skill`);
        }
        if (isGemini && !hasObjectKey(body, 'functionResponse')) errors.push('gemini: continuation omitted functionResponse');
        const final = `${FINAL_TEXT} ${scenario} [TITLE]${scenario}[/TITLE]`;
        if (isGemini) {
          writeSse(response, [{ candidates: [{ content: { parts: [{ text: final }] }, finishReason: 'STOP' }] }]);
        } else {
          writeSse(response, [openAiText(final)]);
        }
        return;
      }

      if (!systemText.includes('# RAI') || !systemText.includes('CX RAI')) {
        errors.push(`${scenario}: initial canonical Layer 0/1 prompt missing`);
      }
      if (systemText.includes('CLIENT_OVERRIDE_MUST_NOT_BE_TRUSTED')) {
        errors.push(`${scenario}: client systemPrompt overrode the canonical prompt`);
      }
      if (scenario === 'sol' || scenario === 'luna' || scenario === 'astra' || scenario === 'fallback') {
        writeSse(response, [openAiToolCalls(['mermaid'])]);
      } else if (scenario === 'kimi') {
        writeSse(response, [openAiText('<|tool_calls_section_begin|><|tool_call_begin|>functions.read_skill:0<|tool_call_argument_begin|>{"name":"mermaid"}<|tool_call_end|><|tool_calls_section_end|>')]);
      } else if (scenario === 'deepseek') {
        writeSse(response, [openAiText('<function_calls><invoke name="read_skill"><parameter name="name">mermaid</parameter></invoke></function_calls>')]);
      } else if (scenario === 'claude') {
        writeSse(response, [openAiText('[{"name":"read_skill","arguments":{"name":"mermaid"}}]')]);
      } else if (scenario === 'gemini') {
        writeSse(response, [{ candidates: [{ content: { parts: [{ functionCall: { name: 'read_skill', args: { name: 'mermaid' } } }] }, finishReason: 'STOP' }] }]);
      } else if (scenario === 'limits') {
        writeSse(response, [openAiToolCalls(['memory', 'memory', 'mermaid', 'ask_user', 'web_sources'])]);
      } else if (scenario === 'invalid') {
        writeSse(response, [openAiToolCalls(['../memory'])]);
      } else {
        response.writeHead(400, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: `unknown scenario ${scenario}` }));
      }
    } catch (error) {
      errors.push(error.stack || error.message);
      if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'mock failure' }));
    }
  });
  return { server, errors, observations, memoryFixtures, releaseInterjection };
}

function openDatabase(filename) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(filename, (error) => error ? reject(error) : resolve(db));
  });
}

function dbRun(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(error) {
      if (error) reject(error);
      else resolve(this);
    });
  });
}

function closeDatabase(db) {
  return new Promise((resolve) => db.close(resolve));
}

async function waitForReadiness(baseUrl, child, logs) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`runtime exited before readiness\n${logs.value}`);
    try {
      const response = await fetch(`${baseUrl}/api/version`);
      if (response.ok) return;
    } catch (_) {}
    await delay(100);
  }
  throw new Error(`runtime readiness timed out\n${logs.value}`);
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  const deadline = Date.now() + 8_000;
  while (child.exitCode === null && Date.now() < deadline) await delay(50);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function loginSeededUser(databasePath, baseUrl) {
  const email = `skills-${crypto.randomBytes(5).toString('hex')}@local.test`;
  const password = `Z9!mQ4#vT8@pL2$sR6&xK`;
  const db = await openDatabase(databasePath);
  try {
    await dbRun(
      db,
      `INSERT INTO users
       (email, password_hash, username, email_verified, email_verified_at, points, session_version, password_policy_version)
       VALUES (?, ?, 'Skill Runtime', 1, CURRENT_TIMESTAMP, 100000, 1, 1)`,
      [email, await bcrypt.hash(password, 6)]
    );
  } finally {
    await closeDatabase(db);
  }
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, fingerprint: 'skill-runtime-regression' })
  });
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.ok(payload.token);
  return payload.token;
}

async function runChat(baseUrl, token, { scenario, model, memoryMode = 'normal', userText = '' }) {
  const response = await fetch(`${baseUrl}/api/chat/stream`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: `scenario:${scenario} ${userText}` }],
      model,
      internetMode: false,
      memoryMode,
      uiLanguage: 'zh-CN',
      systemPrompt: 'CLIENT_OVERRIDE_MUST_NOT_BE_TRUSTED'
    })
  });
  assert.equal(response.status, 200, `${scenario}: chat route status`);
  const raw = await response.text();
  const events = raw.split(/\r?\n/)
    .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)));
  const visible = events.filter((event) => event.type === 'content').map((event) => event.content || '').join('');
  if (scenario === 'retry-primary' || scenario === 'fallback') {
    assert.ok(!events.some(event => event.type === 'stream_retry'));
    if (scenario === 'retry-primary') {
      assert.equal(visible.trim(), 'partial-1');
      assert.ok(events.some(event => event.type === 'done' && event.degraded));
    } else {
      assert.ok(events.some(event => event.type === 'error'));
      assert.ok(!events.some(event => event.type === 'done'));
    }
    return;
  }
  assert.match(
    visible,
    new RegExp(FINAL_TEXT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    `${scenario}: final answer missing; response=${raw.slice(0, 4000)}`
  );
  assert.doesNotMatch(visible, /read_skill|function_calls|<invoke|tool_call_begin|"arguments"/, `${scenario}: tool protocol leaked`);
  assert.ok(events.some((event) => event.type === 'done'), `${scenario}: done event missing`);
}

async function runClientChat(baseUrl, token, softwareKey, selected, scenario, sessionId, model = 'gpt-6.2-sol') {
  const pptScenario = scenario === 'client-ppt-context' || scenario === 'client-ppt-count-unavailable';
  const paymentScenario = scenario.startsWith('client-continuation-payment');
  const transientFallback = scenario === 'client-continuation-gpt-transient';
  const officeScenario = pptScenario || paymentScenario || transientFallback || ['client-rounds-retry', 'client-long-word', 'client-large-context', 'client-context-limit', 'client-pretruncated', 'client-paginated'].includes(scenario);
  const userContent = {
    'settings-navigation': '设置按钮在哪里？',
    'settings-navigation-en': 'Where is the settings button?',
    'settings-list': '列出应用内设置',
    'settings-get': '读取当前主题',
    'settings-fallback': '查看应用通知设置'
  }[scenario] || '';
  const response = await fetch(`${baseUrl}/api/chat/stream`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-RAI-Client-Key': softwareKey },
    body: JSON.stringify({ messages: [{ role: 'user', content: `scenario:${scenario} ${userContent}` }], model,
      internetMode: false, memoryMode: 'off', client_file_execution: true, workdir_configured: officeScenario,
      ...(sessionId ? { sessionId } : {}),
      client_skills: { protocol: 1, catalog: [{ name: 'documents', description: 'Word' }, { name: 'custom-workflow', description: 'Custom workflow' }], selected },
      ...(officeScenario ? { client_agent_mode: true }
        : scenario.startsWith('agent-') && scenario !== 'agent-legacy' ? { client_agent_mode: false } : {}) })
  });
  assert.equal(response.status, 200, `client HTTP ${scenario}`);
  let buffer = '', visible = '', pending = 0, retries = 0, compressed = 0, truncated = 0, done = false, degraded = false;
  const warnings = [];
  const modelInfos = [];
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1);
      if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
      const event = JSON.parse(line.slice(6));
      assert.notEqual(event.type, 'error', `${scenario}: unexpected stream error ${JSON.stringify(event)}`);
      if (event.type === 'content') visible += event.content || event.delta || '';
      if (event.type === 'stream_retry') retries++;
      if (event.type === 'context_compressed') {
        compressed++;
        if (event.truncatedToolResults > 0) { truncated++; assert.match(event.message, /截取/); }
      }
      if (event.type === 'stream_warning') warnings.push(event);
      if (event.type === 'model_info') modelInfos.push(event);
      if (event.type === 'done') { done = true; degraded = event.degraded === true; }
      if (event.type === 'tool_pending_client') {
        pending++;
        let result;
        if (officeScenario) {
          assert.equal(event.tool, pptScenario ? 'sandbox_exec' : 'read_code');
          if (pptScenario) assert.equal(event.parameters.script, `PPT_CHECKPOINT=${pending}`, 'completed commands are never replayed');
          else assert.equal(event.parameters.offset, pending, 'completed tools are never replayed');
          result = { success: true, path: 'fixture.txt', content: `${pending}: fixture`, revision: Buffer.alloc(32).toString('base64') };
          if (scenario === 'client-long-word') result.content = `CHECKPOINT=${pending}\n` + 'x'.repeat(7000);
          if (scenario === 'client-large-context') result.content = `CHECKPOINT=${pending}\n` + 'x'.repeat(80000);
          if (scenario === 'client-context-limit') result.content = `CHECKPOINT=${pending}\n` + 'x'.repeat(2200000) + 'END_CHECKPOINT';
          if (pptScenario) {
            const size = [1135, 6049, 25025, 37444, 2991, 4597, 173416][pending - 1];
            const prefix = `CHECKPOINT=${pending}\n`, tail = 'END_CHECKPOINT';
            const stdout = prefix + 'x'.repeat(size - prefix.length - tail.length) + tail;
            result = { success: true, exit_code: 0, stdout, stderr: '', output: stdout };
          }
          if (scenario === 'client-pretruncated' || scenario === 'client-paginated') {
            result.content = `CHECKPOINT=${pending}\nsmall result`;
            if (scenario === 'client-pretruncated') result.context_truncated = true;
            else result.truncated = true;
          }
        } else if (scenario.startsWith('agent-')) {
          if (event.tool === 'enable_agent_mode') {
            assert.deepEqual(event.parameters, {});
            const content = 'AGENT_SKILL_BODY_MARKER';
            result = scenario === 'agent-denied' ? { success: false, error: 'user_denied' }
              : { success: true, agent_mode: true, client_skills: { protocol: 1,
                catalog: [{ name: 'ponytail', description: 'Minimal coding' }],
                selected: [{ success: true, name: 'ponytail', content, offset: 0, total_chars: content.length, complete: true, next_offset: null }] } };
          } else if (event.tool === 'read_code') {
            assert.deepEqual(event.parameters, { path: '.gitignore', offset: 1, limit: 20 });
            result = { success: true, path: '.gitignore', revision: Buffer.alloc(32).toString('base64'), content: '1: old\n', total_lines: 1, next_line: null };
          } else {
            assert.equal(event.tool, 'edit_code', 'Agent skill read must reuse activation body');
            assert.equal(event.parameters.revision, Buffer.alloc(32).toString('base64'));
            result = { success: true, path: '.gitignore', revision: Buffer.alloc(32, 1).toString('base64') };
          }
        } else if (scenario.startsWith('settings-')) {
          assert.ok(['settings-list', 'settings-get', 'settings-fallback'].includes(scenario), 'navigation answers must not force a settings operation');
          assert.equal(event.tool, 'cxrai_setting');
          assert.deepEqual(event.parameters, scenario === 'settings-get' ? { action: 'get', name: 'theme' } : { action: 'list' });
          // Match SettingsToolService's output envelope, including its readable summary.
          result = { success: true, action: event.parameters.action, name: event.parameters.name,
            items: [{ name: 'theme', type: 'string', value: 'system' }], value: 'system',
            output: 'SYNTHETIC_NATIVE_SETTINGS_RESULT: theme=system; notifications=true' };
        } else {
          assert.equal(event.tool, 'read_skill');
          assert.equal(scenario, 'client-read', 'selected/unused must not request another client read');
          result = { success: true, name: event.parameters.name, offset: 0, total_chars: 24,
            content: 'CLIENT_SKILL_BODY_MARKER', complete: true, next_offset: null };
        }
        const posted = await fetch(`${baseUrl}/api/agent/tool-result`, { method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ request_id: event.request_id, tool_call_id: event.tool_call_id, result }) });
        assert.equal(posted.status, 200, 'client result post');
      }
    }
  }
  if (paymentScenario || transientFallback) {
    assert.equal(done, true);
    assert.equal(degraded, true, 'an upstream billing failure must never complete the task');
    assert.match(visible, scenario.endsWith('-reasoning') ? /HTTP 402/ : /Checkpoint retained/);
    assert.equal(pending, 1, 'the completed tool must not be replayed after HTTP 402');
    assert.equal(retries, 0, 'billing failures are not transient transport retries');
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].status, transientFallback ? 503 : 402);
    assert.equal(warnings[0].code, 'provider_continuation_http_failed');
    assert.match(warnings[0].message, transientFallback ? /HTTP 503/ : /HTTP 402.*额度或计费不可用/);
    assert.doesNotMatch(JSON.stringify(warnings), /PRIVATE_PROVIDER_BILLING_BODY/);
    assert.ok(!modelInfos.some(info => info.provider === 'deepseek_official'), 'a rejected fallback must not claim that it took over generation');
    return;
  }
  if (scenario === 'client-rounds-retry') {
    assert.ok(done && degraded);
    assert.match(visible, /round-partial-1/);
    assert.equal(retries, 0);
    assert.equal(pending, 5);
    return;
  }
  if (scenario === 'client-context-limit') {
    assert.ok(visible.includes(FINAL_TEXT));
    assert.equal(degraded, false);
    assert.deepEqual(warnings, []);
    assert.equal(truncated, 1, 'normalization and model-budget truncation produce one notice');
  } else {
    assert.ok(visible.includes(FINAL_TEXT), `${scenario}: final response missing ${visible}`);
    assert.equal(degraded, false, `${scenario}: cannot report an interrupted turn as completed`);
    assert.deepEqual(warnings, []);
  }
  assert.equal(done, true);
  if (scenario === 'client-long-word') assert.equal(compressed, 1, 'a long Word turn compacts once and reuses the result');
  if (scenario === 'client-large-context') assert.ok(compressed > 0 && compressed < 8, 'large results compact only when needed');
  if (scenario === 'client-pretruncated') assert.equal(truncated, 1, 'a result truncated by the client is reported once');
  if (scenario === 'client-paginated') assert.equal(truncated, 0, 'the ordinary pagination flag is not a context truncation');
  if (scenario === 'client-ppt-context') assert.equal(compressed, 0, 'provider counting preserves the prefix when byte-heavy PPT preparation still fits');
  if (scenario === 'client-ppt-count-unavailable') assert.ok(compressed > 0, 'unavailable counting reuses bounded conservative compaction');
  assert.equal(pending, scenario === 'client-long-word' ? 45 : scenario === 'client-large-context' ? 8 : pptScenario ? 7 : scenario === 'client-rounds-retry' ? 10 : scenario === 'agent-activate' ? 3
    : ['client-context-limit', 'client-pretruncated', 'client-paginated', 'agent-denied', 'client-read', 'settings-list', 'settings-get', 'settings-fallback'].includes(scenario) ? 1 : 0);
}

async function runCommandReviews(baseUrl, token, databasePath, provider) {
  const db = await openDatabase(databasePath);
  const get = sql => new Promise((resolve, reject) => db.get(sql, (error, row) => error ? reject(error) : resolve(row)));
  const input = { reviewId: 'http_review_1234567890', tool: 'run_command', arguments: { command: 'git status --short' }, task: 'Inspect repository', workspace: 'C:/repo' };
  const api = async (body, auth = token) => {
    const response = await fetch(`${baseUrl}/api/agent/command-review`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  try {
    const before = (await get('SELECT SUM(points) n FROM users')).n;
    assert.equal((await api(input, '')).status, 401);
    assert.equal((await api({ ...input, arguments: {} })).status, 400);
    const values = await Promise.all(Array.from({ length: 6 }, () => api(input)));
    assert.ok(values.every(value => value.status === 200 && value.body.allowed && value.body.pointsDeducted === 1));
    assert.equal((await get('SELECT SUM(points) n FROM users')).n, before - 1);
    assert.equal(provider.observations.filter(item => item.body.model === 'codex-auto-review').length, 1);
    assert.equal((await api({ ...input, arguments: { command: 'Get-Date' } })).status, 409);
    for (const command of ['invalid-response', 'unavailable']) {
      const failure = await api({ ...input, reviewId: command + '_1234567890', arguments: { command } });
      assert.ok(failure.status >= 500); assert.equal(failure.body.pointsDeducted, 0);
    }
    assert.equal((await get('SELECT SUM(points) n FROM users')).n, before - 1);
    const denied = await api({ ...input, reviewId: 'denial_http_1234567890', arguments: { command: 'Remove-Item *' } });
    assert.equal(denied.body.allowed, false); assert.equal(denied.body.pointsDeducted, 1);
    assert.equal((await get('SELECT COUNT(*) n FROM command_reviews')).n, 2);
    console.log('PASS authenticated command-review HTTP billing, concurrency, failure and denial');
  } finally { await closeDatabase(db); }
}

async function runInterjection(baseUrl, token, softwareKey, databasePath, provider) {
  const sessionId = 'interjection_' + crypto.randomBytes(8).toString('hex');
  const db = await openDatabase(databasePath);
  try {
    await dbRun(db, 'INSERT INTO sessions (id,user_id,title) SELECT ?,id,? FROM users LIMIT 1', [sessionId, 'Interjection fixture']);
    const response = await fetch(`${baseUrl}/api/chat/stream`, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-RAI-Client-Key': softwareKey },
      body: JSON.stringify({ sessionId, messages: [{ role: 'user', content: 'scenario:client-interjection' }], model: 'gpt-6.2-sol', internetMode: false, memoryMode: 'off', client_file_execution: true }) });
    assert.equal(response.status, 200);
    const requestId = response.headers.get('X-Request-ID'); assert.ok(requestId);
    const correction = await fetch(`${baseUrl}/api/chat/interject`, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId, message: 'CORRECT_REPORT_TITLE' }) });
    assert.equal(correction.status, 200); assert.equal((await correction.json()).persisted, true);
    provider.releaseInterjection();
    const raw = await response.text();
    const events = raw.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
    assert.equal(events.filter(event => event.type === 'user_interjection').length, 1);
    assert.ok(events.some(event => event.type === 'content' && (event.content || event.delta || '').includes(FINAL_TEXT)));
    assert.ok(events.some(event => event.type === 'done'));
    const row = await new Promise((resolve, reject) => db.get('SELECT COUNT(*) n FROM messages WHERE session_id=? AND role=? AND content=?', [sessionId, 'user', 'CORRECT_REPORT_TITLE'], (error, value) => error ? reject(error) : resolve(value)));
    assert.equal(row.n, 1, 'accepted correction persists once even when the initial model response has no tool calls');
    console.log('PASS live correction with no pending tools, visible echo and exactly-once persistence');
  } finally { provider.releaseInterjection(); await closeDatabase(db); }
}

async function runMemoryBatches(baseUrl, token, databasePath, provider) {
  const id = Number(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub);
  assert.ok(Number.isSafeInteger(id) && id > 0);
  const db = await openDatabase(databasePath);
  try {
    await dbRun(db, 'INSERT OR IGNORE INTO user_configs (user_id) VALUES (?)', [id]);
    await dbRun(db, 'UPDATE user_configs SET long_memory_enabled = 1, long_memory_opted_in_at = CURRENT_TIMESTAMP WHERE user_id = ?', [id]);
  } finally { await closeDatabase(db); }
  async function api(endpoint, body, expectedStatus = 200, authToken = token) {
    const response = await fetch(`${baseUrl}/api/user/memories${endpoint}`, {
      method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const data = await response.json();
    assert.equal(response.status, expectedStatus, `${endpoint}: ${JSON.stringify(data).slice(0, 500)}`);
    return data;
  }
  const items = Array.from({ length: 500 }, (_, index) => ({ content: `Manual project ${index}`, category: 'work' }));
  const saved = await api('/batch', { memories: items });
  assert.equal(saved.savedCount, 500);
  assert.equal(saved.memories.length, 500);
  assert.equal(saved.total, 500);
  const version = await api(`/versions/${saved.backupVersionId}`);
  assert.equal(version.version.memories.length, 0);
  await api('/batch', { memories: [...items, items[0]] }, 400);
  assert.equal((await api('/versions')).versions.length, 1, 'invalid batch cannot create a version');
  const otherToken = await loginSeededUser(databasePath, baseUrl);
  await api(`/versions/${saved.backupVersionId}`, undefined, 404, otherToken);
  const removed = await api('/batch-delete', { memory_ids: saved.memories.map(memory => memory.id) });
  assert.equal(removed.deletedCount, 500);
  assert.equal((await api(`/versions/${removed.backupVersionId}`)).version.memories.length, 500);
  assert.equal((await api('')).memories.length, 0);

  provider.memoryFixtures.items = Array.from({ length: 500 }, (_, index) => ({ category: 'work', content: `Tool project ${index}`,
    evidence: `Please remember durable project ${index}.`, reason: 'This project is relevant across future conversations.' }));
  await runChat(baseUrl, token, { scenario: 'memory-batch-save', model: 'gpt-6.2-sol',
    userText: provider.memoryFixtures.items.map(item => item.evidence).join('\n') });
  const modelSaved = await api('');
  assert.equal(modelSaved.total, 500);
  provider.memoryFixtures.ids = modelSaved.memories.map(memory => memory.id);
  await api('/batch', { memories: items });
  const first = await api('');
  assert.equal(first.total, 1000);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, 500);
  const second = await api('?offset=500');
  assert.equal(second.memories.length, 500);
  assert.equal(second.hasMore, false);
  assert.equal(new Set([...first.memories, ...second.memories].map(memory => memory.id)).size, 1000);
  await runChat(baseUrl, token, { scenario: 'memory-batch-delete', model: 'gpt-6.2-sol',
    userText: 'Please delete only these saved memory IDs: ' + provider.memoryFixtures.ids.join(',') });
  assert.equal((await api('')).total, 500);
  const cleared = await api('/clear', {});
  assert.equal(cleared.deletedCount, 500);
  const versions = (await api('/versions')).versions;
  assert.equal(versions.length, 6, 'one previous version per successful API/tool batch');
  assert.equal((await api(`/versions/${cleared.backupVersionId}`)).version.memories.length, 500);
  assert.deepEqual((await api('/versions', undefined, 200, otherToken)).versions, []);
  console.log('memory HTTP/SSE runtime regression passed: API and model-tool 500 saves/deletes, 501 rejection, 1000-memory paging, backup detail isolation, one snapshot per mutation, and clear backup');
}

async function checkShortToolHandoff(baseUrl, token, softwareKey, databasePath, provider) {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const model = 'deepseek-v4.1-flash';
  const db = await openDatabase(databasePath);
  try {
    for (const [scenario, calls] of Object.entries(shortToolCounts)) {
      const presearch = scenario === 'short-presearch';
      await dbRun(db, 'INSERT INTO sessions (id,user_id,title) SELECT ?,id,? FROM users LIMIT 1', [scenario, scenario]);
      const response = await fetch(`${baseUrl}/api/chat/stream`, { method: 'POST', headers,
        body: JSON.stringify({ sessionId: scenario, messages: [{ role: 'user', content: `scenario:${scenario} ${presearch ? '搜索接线记录' : ''}` }],
          uiLanguage: 'zh-CN', model, internetMode: presearch }) });
      assert.equal(response.status, 200);
      const events = (await response.text()).split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
      assert.equal(events.some(e => e.type === 'done' && !e.degraded), true, scenario);
      assert.equal(events.some(e => e.type === 'answer_start'), false);
      assert.equal(events.filter(e => e.type === 'content').map(e => e.content).join(''), deliveredAnswer);
      const toolEvents = events.filter(e => e.type === 'tool_status');
      const ids = new Set(toolEvents.map(e => e.tool_call_id));
      assert.equal(ids.size, calls); assert.ok(!ids.has(undefined));
      const searches = events.filter(e => e.type === 'search_status' && e.tool_call_id);
      const allIds = new Set([...ids, ...searches.map(e => e.tool_call_id)]);
      assert.equal(allIds.size, calls + Number(presearch));
      const upstream = provider.observations.filter(item => item.scenario === scenario && item.body.stream);
      assert.equal(upstream.length, 2, 'one initial request plus one continuation');
      const messages = upstream[1].body.messages;
      assert.equal(messages.find(m => m.tool_calls?.length).content, deliveredAnswer);
      const status = messages.find(m => m.name === 'rai_tool_round_status').content;
      assert.match(status, /已完成 1 轮/);
      assert.equal(status.includes('若主体已给'), allIds.size <= 5);
      assert.deepEqual(new Set(messages.filter(m => m.role === 'tool').map(m => m.tool_call_id)), ids);
      const saved = await (await fetch(`${baseUrl}/api/sessions/${scenario}/messages`, { headers })).json();
      const answer = saved.find(m => m.role === 'assistant');
      assert.equal(answer.content, deliveredAnswer);
      const trace = JSON.parse(answer.process_trace);
      assert.equal(trace.finalAnswerOffset, -1);
      assert.deepEqual(new Set(trace.tools.map(t => t.id)), allIds);
      assert.equal(trace.flowSegments.filter(s => s.kind === 'content').map(s => s.text).join(''), answer.content);
    }
    await runClientChat(baseUrl, token, softwareKey, [], 'settings-get', undefined, model);
    const native = provider.observations.filter(item => item.scenario === 'settings-get' && item.body.stream);
    assert.equal(native.length, 2);
    assert.match(native[0].systemText, /Windows\/UWP/);
    const messages = native[1].body.messages;
    assert.match(messages.find(m => m.name === 'rai_tool_round_status').content, /若主体已给|If already given/);
    assert.match(messages.find(m => m.role === 'tool').content, /SYNTHETIC_NATIVE_SETTINGS_RESULT/);
    assert.deepEqual(provider.errors, []);
    console.log('PASS shared HTTP backend: Web 1/5/6 calls, server presearch + five calls, title-only continuation, SSE IDs and persisted history; official Windows request returned one client result and received the short continuation');
  } finally { await closeDatabase(db); }
}

async function main() {
  const shortAnswersOnly = process.argv.includes('--short-tool-answer');
  const continuationFallbackOnly = process.argv.includes('--continuation-fallback-only');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rai-skill-runtime-'));
  const databasePath = path.join(tempRoot, 'ai_data.db');
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const provider = createProviderMock();
  const providerBase = await listen(provider.server);
  const primaryServer = continuationFallbackOnly ? http.createServer((request, response) => {
    request.url = '/primary' + request.url;
    provider.server.emit('request', request, response);
  }) : null;
  const primaryBase = primaryServer ? await listen(primaryServer) : '';
  // The short-answer fixture uses the local DeepSeek provider only.
  const gatewayKeyFile = shortAnswersOnly ? '' : path.join(tempRoot, 'gateway-key');
  if (gatewayKeyFile) fs.writeFileSync(gatewayKeyFile, randomSecret(), { mode: 0o600 });
  const logs = { value: '' };
  let child = null;
  try {
    child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_ENV: 'test', NODE_OPTIONS: '', HOST: '127.0.0.1', PORT: String(port), TRUST_PROXY: 'false',
        JWT_SECRET: randomSecret(), ADMIN_JWT_SECRET: randomSecret(), ADMIN_PASSWORD_HASH: await bcrypt.hash(randomSecret(24), 6),
        RAI_TOTP_ENCRYPTION_KEY: randomSecret(), RAI_REFRESH_TOKEN_PEPPER: randomSecret(),
        RAI_DB_PATH: databasePath, RAI_RUNTIME_REPORT_PATH: path.join(tempRoot, 'runtime-report.md'),
        PUBLIC_BASE_URL: baseUrl, CORS_ORIGINS: baseUrl, RAI_DEFAULT_DOMAIN_NOTICE_ENABLED: 'false',
        RAI_CHAT_QUOTA_PER_MINUTE: '100', RAI_CHAT_QUOTA_PER_5H: '100', RAI_CHAT_QUOTA_PER_WEEK: '100',
        RAI_DOCUMENT_PARSER_ENABLED: 'false', ZTX6D_FORCE_DISABLED: 'true', RAI_ZTX6D_FORCE_DISABLED: 'true', AGENT_HARD_DISABLE: '1',
        TAVILY_API_KEY: '', DEEPSEEK_API_KEY: randomSecret(), SILICONFLOW_API_KEY: randomSecret(),
        GOOGLE_GEMINI_API_KEY: randomSecret(), OPENROUTER_API_KEY: randomSecret(),
        RAI_GPT_GATEWAY_BASE_URL: `${providerBase}/v1`, RAI_GPT_GATEWAY_API_KEY_FILE: gatewayKeyFile,
        RAI_GPT_PRIMARY_BASE_URL: continuationFallbackOnly ? `${primaryBase}/v1` : '',
        RAI_GPT_PRIMARY_API_KEY_FILE: continuationFallbackOnly ? gatewayKeyFile : '',
        RAI_FAST_GATEWAY_BASE_URL: `${providerBase}/v1`, RAI_FAST_GATEWAY_API_KEY_FILE: gatewayKeyFile,
        RAI_CLAUDE_GATEWAY_BASE_URL: `${providerBase}/v1`, RAI_CLAUDE_GATEWAY_API_KEY_FILE: gatewayKeyFile,
        RAI_LUNA_GATEWAY_BASE_URL: `${providerBase}/v1`, RAI_LUNA_GATEWAY_API_KEY_FILE: gatewayKeyFile,
        RAI_TEST_DEEPSEEK_CHAT_COMPLETIONS_URL: `${providerBase}/deepseek/v1/chat/completions`,
        RAI_TEST_SILICONFLOW_CHAT_COMPLETIONS_URL: `${providerBase}/silicon/v1/chat/completions`,
        GOOGLE_GEMINI_BASE_URL: `${providerBase}/gemini/v1beta/models`,
        OPENROUTER_BASE_URL: `${providerBase}/openrouter/v1/chat/completions`
      }
    });
    const capture = (chunk) => { logs.value = `${logs.value}${chunk}`.slice(-96 * 1024); };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    await waitForReadiness(baseUrl, child, logs);
    const token = await loginSeededUser(databasePath, baseUrl);
    if (process.argv.includes('--memory-only')) {
      await runMemoryBatches(baseUrl, token, databasePath, provider);
      assert.deepEqual(provider.errors, []);
      return;
    }
    const clientDb = await openDatabase(databasePath);
    let softwareKey;
    try {
      const auth = createSoftwareClientAuth({ db: clientDb });
      const created = await auth.create({ name: 'Isolated skill client', platform: 'windows' });
      softwareKey = created.rawKey;
    } finally { await closeDatabase(clientDb); }

    const settingsOnly = process.argv.includes('--native-settings-only');
    if (shortAnswersOnly) return await checkShortToolHandoff(baseUrl, token, softwareKey, databasePath, provider);
    if (continuationFallbackOnly) {
      await runClientChat(baseUrl, token, softwareKey, [], 'client-continuation-gpt-transient');
      const continuations = provider.observations.filter(item => item.scenario === 'client-continuation-gpt-transient' && item.hasToolResult);
      assert.equal(continuations.length, 1);
      assert.ok(continuations[0].url.startsWith('/primary/'));
      assert.deepEqual(provider.errors, []);
      console.log('PASS GPT tool continuation HTTP 503 stops generation without replaying the completed tool');
      return;
    }
    if (process.argv.includes('--agent-office-only')) {
      await runCommandReviews(baseUrl, token, databasePath, provider);
      await runInterjection(baseUrl, token, softwareKey, databasePath, provider);
      await runClientChat(baseUrl, token, softwareKey, [], 'client-continuation-payment');
      await runClientChat(baseUrl, token, softwareKey, [], 'client-continuation-payment-reasoning');
      console.log('PASS upstream HTTP 402 remains explicit, degraded and does not replay a completed tool');
      await runClientChat(baseUrl, token, softwareKey, [], 'client-large-context');
      console.log('PASS eight large-result tool steps, bounded repeated compaction and no tool replay');
      await runClientChat(baseUrl, token, softwareKey, [], 'client-ppt-context');
      const pptRequests = provider.observations.filter(item => item.scenario === 'client-ppt-context' && item.body.stream === true);
      assert.equal(pptRequests.length, 8);
      for (let index = 1; index < pptRequests.length; index++)
        assert.deepEqual(pptRequests[index].body.messages.slice(0, pptRequests[index - 1].body.messages.length), pptRequests[index - 1].body.messages,
          'provider-counted PPT continuations preserve every previous prefix byte');
      await runClientChat(baseUrl, token, softwareKey, [], 'client-ppt-count-unavailable');
      assert.equal(provider.observations.filter(item => item.scenario === 'client-ppt-count-unavailable' && item.url.endsWith('/responses/input_tokens')).length, 1,
        'failed token counting is not retried');
      console.log('PASS seven PPT commands, byte-identical counted prefixes and bounded fallback when counting is unavailable');
      const limitSession = 'context-limit-' + crypto.randomUUID();
      const limitDb = await openDatabase(databasePath);
      try {
        const userId = Number(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub);
        await dbRun(limitDb, 'INSERT INTO sessions (id,user_id,title,model) VALUES (?,?,?,?)', [limitSession,userId,'Context limit fixture','gpt-6.2-sol']);
        await runClientChat(baseUrl, token, softwareKey, [], 'client-context-limit', limitSession);
        const row = await new Promise((resolve,reject)=>limitDb.get("SELECT content,process_trace FROM messages WHERE session_id=? AND role='assistant'", [limitSession], (error,value)=>error?reject(error):resolve(value)));
        assert.match(row.content, /Runtime skill loop passed/);
        assert.doesNotMatch(row.content, /上游连接中断/);
        assert.ok(JSON.parse(row.process_trace).tools.length > 0, 'completed tool history is retained');
      } finally { await closeDatabase(limitDb); }
      console.log('PASS oversized client result is reported, bounded and continued without repeating tools');
      await runClientChat(baseUrl, token, softwareKey, [], 'client-pretruncated');
      await runClientChat(baseUrl, token, softwareKey, [], 'client-paginated');
      console.log('PASS client truncation notice and ordinary pagination remain distinct');
      await runClientChat(baseUrl, token, softwareKey, [], 'client-long-word');
      const requests = provider.observations.filter(item => item.scenario === 'client-long-word' && item.body.stream === true);
      let resets = 0;
      for (let index = 1; index < requests.length; index++) {
        const previous = requests[index - 1].body, current = requests[index].body;
        assert.deepEqual(current.tools, previous.tools, 'tool schemas remain stable');
        if (current.messages.length < previous.messages.length) { resets++; continue; }
        assert.deepEqual(current.messages.slice(0, previous.messages.length), previous.messages, 'unchanged history stays byte-identical between tool continuations');
      }
      assert.equal(requests.length, 46); assert.equal(resets, 1);
      const summaries = provider.observations.filter(item => !item.body.stream && item.systemText.includes('Summarize quoted conversation data'));
      assert.ok(summaries.length > 0);
      assert.ok(summaries.every(item => item.body.model === 'gpt-6-luna' && item.body.reasoning_effort === 'none'), 'compression must use Luna without thinking, independently of DeepSeek availability');
      const usageDb = await openDatabase(databasePath);
      try {
        const read = sql => new Promise((resolve, reject) => usageDb.get(sql, (error, row) => error ? reject(error) : resolve(row)));
        assert.equal((await read("SELECT COUNT(*) n FROM provider_token_usage WHERE model='gpt-6-luna' AND input_tokens=64 AND output_tokens=12 AND status='completed'")).n, summaries.length, 'internal summaries record their real provider usage');
        assert.equal((await read("SELECT COUNT(*) n FROM chat_model_turns WHERE model_id='gpt-6-luna'")).n, 0, 'internal summaries do not spend completed-answer quota');
      } finally { await closeDatabase(usageDb); }
      assert.deepEqual(provider.errors, []);
      console.log('PASS 45 tool rounds, one compaction, 44 preserved request prefixes and no tool replay');
      return;
    }
    for (const entry of settingsOnly ? [] : [
      ['sol','gpt-6.2-sol'], ['astra','gpt-6.2-astra'], ['deepseek','deepseek-v4.1-flash'],
      ['astra','gpt-6.2-astra'], ['fallback','gpt-6.2-sol'],
      ['limits','gpt-6.2-sol'], ['invalid','gpt-6.2-sol']
    ]) {
      await runChat(baseUrl, token, { scenario: entry[0], model: entry[1] });
    }
    if (!settingsOnly) {
      await runChat(baseUrl, token, { scenario: 'retry-primary', model: 'gpt-6.2-sol' });
      await runClientChat(baseUrl, token, softwareKey, [], 'client-rounds-retry');
      await runChat(baseUrl, token, { scenario: 'memory-off', model: 'gpt-6.2-sol', memoryMode: 'off' });
      await runClientChat(baseUrl, token, softwareKey, [], 'client-unused');
      await runClientChat(baseUrl, token, softwareKey, [{ success: true, name: 'documents', offset: 0, total_chars: 24,
        content: 'CLIENT_SKILL_BODY_MARKER', complete: true, next_offset: null }], 'client-selected');
      await runClientChat(baseUrl, token, softwareKey, [], 'client-read');
      for (const scenario of ['agent-activate', 'agent-denied', 'agent-legacy'])
        await runClientChat(baseUrl, token, softwareKey, [], scenario);
    }
    for (const scenario of ['settings-navigation', 'settings-navigation-en', 'settings-list', 'settings-get', 'settings-fallback']) {
      await runClientChat(baseUrl, token, softwareKey, [], scenario);
    }

    assert.deepEqual(provider.errors, [], `provider assertions failed:\n${provider.errors.join('\n')}`);
    if (settingsOnly) {
      console.log('native settings runtime regression passed: Chinese/English navigation, registered list/get, forced list and synthetic client-result continuation (no real settings changed)');
      return;
    }
    assert.deepEqual(provider.observations.filter(item => item.scenario === 'fallback').map(item => item.body.model), ['gpt-6.2-sol'],
      'a rejected GPT request must not reach another model');
    assert.ok(provider.observations.some((item) => (
      ['limits', 'invalid', 'memory-off'].includes(item.scenario)
        && item.body?.model === 'gpt-6.2-sol'
    )), 'a rejected GPT request must not poison subsequent primary tool requests');
    console.log('skill loader runtime regression passed (GPT 6.2 Sol/Luna/DeepSeek V4.1 Flash/Astra)');
  } catch (error) {
    throw new Error(`${error.stack || error.message}\n--- runtime log tail ---\n${logs.value}`);
  } finally {
    await stopChild(child);
    if (primaryServer) await closeServer(primaryServer);
    await closeServer(provider.server);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch(async (error) => {
  for (const server of activeServers) await closeServer(server);
  console.error(error.stack || error.message || error);
  process.exitCode = 1;
});
