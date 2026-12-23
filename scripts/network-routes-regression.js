'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { create, routes } = require('../public/network-routes');
const origin = 'https://rai.rick.sarl';
const auth = { headers: { Authorization: 'Bearer test' } };

function fixture(prefix, available, endpoints = routes) {
  const page = { location: { origin }, document: { baseURI: origin + '/' }, navigator: {},
    addEventListener() {}, setTimeout() {}, clearTimeout() {} };
  const probes = [], calls = [];
  let time = 1000;
  const fetchRaw = async (url, options = {}) => {
    if (String(url).includes('network/endpoints') || options.method === 'HEAD') {
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers, undefined);
      if (options.method === 'GET') return Response.json({ version: 2, endpoints });
      const route = routes.find(item => url === item.base + prefix + item.health);
      probes.push(route.name);
      if (!available.has(route.name)) throw new Error('offline');
      return Response.json({ ok: true });
    }
    calls.push({ url, options });
    if (options.body === 'broken') throw new Error('disconnected');
    return new Response('data: ok\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  };
  return { router: create(fetchRaw, prefix, page, () => time), probes, calls,
    advance(ms) { time += ms; } };
}

test('parallel primary tier, strict fallback order, recovery and JP NAT port', async () => {
  const available = new Set(['hk']);
  const { router, probes, advance, calls } = fixture('/beta', available);
  await router.ready;
  assert.deepEqual(probes, ['us1', 'us2', 'us3', 'jp', 'hk']);
  assert.equal(router.current, 'hk');
  available.add('jp');
  advance(15000);
  await router.refresh();
  await router.fetch('/beta/api/sessions?limit=1', auth);
  assert.equal(calls[0].url, 'https://rai-jp.rick.sarl:50505/beta/api/sessions?limit=1');
  available.add('us2');
  advance(30000);
  await router.refresh();
  assert.equal(router.current, 'us2');
  assert.deepEqual(probes.slice(-2), ['us1', 'us2']);
});

test('only explicit bearer business requests use a route, streams and abort signals survive', async () => {
  const { router, calls, probes } = fixture('', new Set(['us1', 'us2']));
  await router.ready;
  assert.deepEqual(probes, ['us1', 'us2']);
  assert.equal(router.current, 'us1');
  for (const url of ['/api/auth/refresh', '/api/user/config', '/beta/api/chat/stream',
    'https://example.org/api/sessions', 'https://rai.rick.sarl:8443/api/sessions']) {
    await router.fetch(url, auth);
    assert.equal(calls.at(-1).url, url);
  }
  await router.fetch('/api/sessions');
  assert.equal(calls.at(-1).url, '/api/sessions');
  const controller = new AbortController();
  const response = await router.fetch('/api/chat/stream', { ...auth, method: 'POST', body: 'chat', signal: controller.signal });
  assert.equal(await response.text(), 'data: ok\n\n');
  const { url, options } = calls.at(-1);
  assert.equal(url, routes[0].base + '/api/chat/stream');
  assert.equal(options.signal, controller.signal);
  assert.equal(options.credentials, 'omit');
  assert.equal(options.redirect, 'error');
  assert.equal(options.body, 'chat');
});

test('a failed operation is sent once, the next request uses the other healthy primary', async () => {
  const { router, calls } = fixture('', new Set(['us1', 'us2']));
  await router.ready;
  await assert.rejects(router.fetch('/api/agent/tool-results', { ...auth, method: 'POST', body: 'broken' }), /disconnected/);
  assert.equal(calls.length, 1);
  await router.fetch(new Request(origin + '/api/sessions', auth));
  assert.equal(calls[1].url, routes[1].base + '/api/sessions');
});

test('manifest can disable a route but cannot inject an origin', async () => {
  const { router, probes } = fixture('', new Set(['us1', 'us2']), [{ name: 'us1', base: 'https://example.org' }, routes[1]]);
  await router.ready;
  assert.deepEqual(probes, ['us2']);
  assert.equal(router.current, 'us2');
  assert.equal(create(null, '', { location: { origin: 'https://example.org' } }), null);
});
