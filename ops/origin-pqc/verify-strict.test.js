'use strict';

// Run with the release Node and openssl on PATH, or set OPENSSL_BIN for certificate generation.
// node --test ops/origin-pqc/verify-strict.test.js
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { X509Certificate } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const tls = require('node:tls');

const ip = '127.0.0.1';
const hostname = 'site.rai.test';
const sni = 'route.rai.test';
const hybrid = 'X25519MLKEM768';
const cli = path.join(__dirname, 'verify-strict.js');
const ok = 'HTTP/1.1 200 OK\r\nContent-Length: 12\r\nConnection: close\r\n\r\n';
const deny = 'HTTP/1.1 403 Forbidden\r\nX-RAI-TLS-Policy: pq-required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
const handshakeFailure = /^ERR_SSL_(?:SSL\/TLS|SSLV3)_ALERT_HANDSHAKE_FAILURE$/;
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(NODE_OPTIONS|NODE_TLS_REJECT_UNAUTHORIZED|NODE_EXTRA_CA_CERTS)$/i.test(name)));
let directory;
let caFile;
let identity;
let fingerprint;

before(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rai-strict-tls-'));
    const file = name => path.join(directory, name);
    caFile = file('ca.pem');
    const openssl = (...args) => execFileSync(process.env.OPENSSL_BIN || 'openssl', args, {
        env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' }, timeout: 10000, stdio: ['ignore', 'ignore', 'pipe']
    });
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=RAI strict fixture CA',
        '-keyout', file('ca.key'), '-out', caFile, '-addext', 'basicConstraints=critical,CA:TRUE',
        '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
    openssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', `/CN=${hostname}`,
        '-keyout', file('site.key'), '-out', file('site.csr'), '-addext', `subjectAltName=DNS:${hostname}`);
    openssl('x509', '-req', '-in', file('site.csr'), '-CA', caFile, '-CAkey', file('ca.key'),
        '-set_serial', '1', '-days', '1', '-copy_extensions', 'copy', '-out', file('site.pem'));
    identity = { key: fs.readFileSync(file('site.key')), cert: fs.readFileSync(file('site.pem')) };
    fingerprint = new X509Certificate(identity.cert).fingerprint256;
});

after(() => {
    if (!directory) return;
    for (const filename of fs.readdirSync(directory)) fs.unlinkSync(path.join(directory, filename));
    fs.rmdirSync(directory);
});

async function listen(t, server, address = ip) {
    const sockets = new Set();
    server.on('connection', socket => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
    });
    await once(server.listen(0, address), 'listening');
    t.after(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => server.close(resolve));
    });
    return server.address().port;
}

async function service(t, { tlsOptions, respond = socket => socket.end(ok), address } = {}) {
    const requests = [];
    const tlsErrors = [];
    const server = tls.createServer({
        ...identity, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3', ecdhCurve: `${hybrid}:X25519:P-256`,
        ALPNProtocols: ['http/1.1'], ...tlsOptions
    }, socket => {
        socket.on('error', () => {});
        let text = '';
        socket.on('data', function onData(data) {
            text += data.toString('latin1');
            if (!text.includes('\r\n\r\n')) return;
            socket.removeListener('data', onData);
            requests.push({ text, sni: socket.servername, protocol: socket.getProtocol() });
            respond(socket, requests.length - 1);
        });
    });
    server.on('tlsClientError', error => tlsErrors.push(error.code));
    return { port: await listen(t, server, address), requests, tlsErrors };
}

async function run(port, extra = [], { useCa = true, trace = false, env = {} } = {}) {
    // A file keeps OpenSSL's native trace intact even for the larger hybrid ClientHello.
    const traceFile = path.join(directory, 'client.trace');
    const traceFd = trace ? fs.openSync(traceFile, 'w', 0o600) : undefined;
    const child = spawn(process.execPath, [
        ...(trace ? ['--trace-tls'] : []), cli, '--ip', ip, '--hostname', hostname, '--port', String(port),
        '--timeout-ms', '2000', ...(useCa ? ['--ca', caFile] : []), ...extra
    ], { env: { ...cleanEnv, ...env }, stdio: ['ignore', 'pipe', traceFd ?? 'pipe'], timeout: 12000 });
    if (trace) fs.closeSync(traceFd);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const [code, signal] = await once(child, 'close');
    assert.equal(signal, null, stderr);
    return { code, report: stdout && JSON.parse(stdout), stderr, trace: trace && fs.readFileSync(traceFile, 'utf8') };
}

function expectVerdict(result, expected) {
    assert.equal(result.code, expected === 'failed' ? 1 : 0, result.stderr || JSON.stringify(result.report));
    assert.equal(result.report.verdict, expected, JSON.stringify(result.report));
    assert.equal(result.report.scope, 'client-to-target');
    return result.report.results;
}

function helloGroups(hello) {
    const list = hello.match(/extension_type=supported_groups\(10\), length=\d+\r?\n((?:[ \t]+[^:\r\n]+\(\d+\)\r?\n)+)/)?.[1];
    assert.ok(list, 'supported_groups extension missing');
    return [...list.matchAll(/\((\d+)\)\r?\n/g)].map(match => Number(match[1]));
}

function keyShares(hello) {
    return [...hello.matchAll(/NamedGroup: [^\r\n]+ \((\d+)\)/g)].map(match => Number(match[1]));
}

test('strict negotiation pins each ClientHello and reaches the site only over the hybrid handshake', async t => {
    const { port, requests, tlsErrors } = await service(t, { tlsOptions: { minVersion: 'TLSv1.3', ecdhCurve: hybrid } });
    const result = await run(port, ['--sni', sni], { trace: true });
    const [positive, ...negative] = expectVerdict(result, 'strict-handshake');
    assert.deepEqual(result.report.target, { ip, hostname, port, sni });
    assert.deepEqual(positive.tls, { protocol: 'TLSv1.3', keyExchangeGroup: hybrid, fingerprint256: fingerprint });
    assert.equal(positive.status, 200);
    assert.deepEqual(negative.map(entry => entry.profile), ['tls13-x25519', 'tls13-p256', 'tls12']);
    assert.ok(negative.every(entry => entry.outcome === 'handshake-rejected' && entry.stage === 'handshake' && !entry.tls));
    assert.match(negative[0].code, handshakeFailure);
    assert.match(negative[1].code, handshakeFailure);
    assert.equal(negative[2].code, 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION');
    assert.deepEqual(tlsErrors, ['ERR_SSL_NO_SUITABLE_KEY_SHARE', 'ERR_SSL_NO_SUITABLE_KEY_SHARE', 'ERR_SSL_UNSUPPORTED_PROTOCOL']);
    assert.deepEqual(requests, [{ text: `HEAD / HTTP/1.1\r\nHost: ${hostname}:${port}\r\nConnection: close\r\n\r\n`, sni, protocol: 'TLSv1.3' }]);

    const clientHellos = [...result.trace.matchAll(/^    ClientHello, Length=\d+\r?\n([\s\S]*?)(?=\r?\n\r?\n)/gm)].map(match => match[1]);
    assert.equal(clientHellos.length, 4);
    for (const [index, id] of [4588, 29, 23].entries()) {
        assert.deepEqual(helloGroups(clientHellos[index]), [id]);
        assert.deepEqual(keyShares(clientHellos[index]), [id]);
        assert.match(clientHellos[index], /extension_type=supported_versions\(43\), length=3\s+TLS 1\.3 \(772\)/);
    }
    assert.match(clientHellos[3], /client_version=0x303 \(TLS 1\.2\)/);
    assert.doesNotMatch(clientHellos[3], /extension_type=(?:key_share|supported_versions)/);
    assert.ok(!helloGroups(clientHellos[3]).includes(4588));
    const serverHellos = [...result.trace.matchAll(/^    ServerHello, Length=\d+\r?\n([\s\S]*?)(?=\r?\n\r?\n)/gm)];
    assert.equal(serverHellos.length, 1);
    assert.deepEqual(keyShares(serverHellos[0][1]), [4588]);
    t.diagnostic(`ServerHello group 4588 and HTTP ${positive.status}. Legacy client alerts ${negative.map(entry => entry.code).join(', ')}.`);
});

test('compatible listener fails strict and passes positive with one verified HEAD', async t => {
    const { port, requests } = await service(t, {
        respond: socket => socket.end('HTTP/1.1 103 Early Hints\r\n\r\n' + ok.replace('200 OK', '301 Moved').replace(
            'Connection: close', 'Location: /elsewhere\r\nConnection: close'))
    });
    const strict = expectVerdict(await run(port, ['--expect-status', '301']), 'failed');
    assert.deepEqual(strict.map(entry => entry.status), [301, 301, 301, 301]);
    assert.deepEqual(strict.map(entry => entry.tls.protocol), ['TLSv1.3', 'TLSv1.3', 'TLSv1.3', 'TLSv1.2']);
    const positiveRun = await run(port, ['--mode', 'positive', '--expect-status', '301']);
    const [proof] = expectVerdict(positiveRun, 'hybrid-positive');
    assert.equal(positiveRun.report.results.length, 1);
    assert.equal(proof.tls.keyExchangeGroup, hybrid);
    assert.equal(proof.status, 301);
    assert.equal(requests.length, 5);
    assert.ok(requests.every(request => request.sni === hostname && request.text.startsWith('HEAD / HTTP/1.1\r\n')));
    const [unexpected] = expectVerdict(await run(port, ['--mode', 'positive']), 'failed');
    assert.equal(unexpected.status, 301);
});

test('HTTP policy denial requires opt-in and stays distinct from handshake rejection', async t => {
    const { port } = await service(t, { respond: (socket, index) => socket.end(index % 4 === 0 ? ok : deny) });
    const legacy = expectVerdict(await run(port), 'failed').slice(1);
    assert.ok(legacy.every(entry => entry.outcome === 'http-response' && entry.status === 403 && entry.policyMarker));
    const policy = expectVerdict(await run(port, ['--allow-http-denial']), 'http-policy-denial').slice(1);
    assert.ok(policy.every(entry => entry.outcome === 'http-policy-denied' && entry.status === 403 && entry.tls.fingerprint256 === fingerprint));
});

test('one accepted legacy profile fails strict even when the other two get TLS alerts', async t => {
    const { port } = await service(t, {
        tlsOptions: { minVersion: 'TLSv1.3', ecdhCurve: `${hybrid}:X25519` },
        respond: (socket, index) => socket.end(index === 3 ? deny : ok)
    });
    const allowed = expectVerdict(await run(port, ['--allow-http-denial']), 'failed').slice(1);
    assert.deepEqual(allowed.map(entry => entry.outcome), ['http-response', 'handshake-rejected', 'handshake-rejected']);
    assert.equal(allowed[0].status, 200);
    const denied = expectVerdict(await run(port, ['--allow-http-denial']), 'http-policy-denial').slice(1);
    assert.deepEqual(denied.map(entry => entry.outcome), ['http-policy-denied', 'handshake-rejected', 'handshake-rejected']);
});

test('generic or ambiguous HTTP statuses and a duplicate policy marker fail closed', async t => {
    const { port } = await service(t, { respond: (socket, index) => socket.end([
        ok, deny.replace('X-RAI-TLS-Policy: pq-required\r\n', ''), deny.replace('403 Forbidden', '426 Upgrade Required'),
        deny.replace('Content-Length: 0', 'x-rai-tls-policy: pq-required\r\nContent-Length: 0')
    ][index]) });
    const legacy = expectVerdict(await run(port, ['--allow-http-denial']), 'failed').slice(1);
    assert.deepEqual(legacy.map(entry => [entry.status, entry.policyMarker]), [[403, false], [426, true], [403, false]]);
    assert.ok(legacy.every(entry => entry.outcome === 'http-response'));
});

test('HTTP policy proof requires a lone complete response', async t => {
    const { port } = await service(t, { respond: (socket, index) => {
        if (index === 2) socket.write(deny);
        else socket.end([ok, 'HTTP/1.1 103 Early Hints\r\nLink: </fixture>\r\n\r\n' + deny, null, deny][index]);
    } });
    const legacy = expectVerdict(await run(port, ['--allow-http-denial', '--timeout-ms', '500']), 'failed').slice(1);
    assert.deepEqual(legacy.map(entry => entry.outcome), ['http-response', 'timeout', 'http-policy-denied']);
    assert.ok(legacy.every(entry => entry.stage === 'http' && entry.status === 403));
});

test('marked response with body data, representation length or a cookie fails policy proof', async t => {
    const { port } = await service(t, { respond: (socket, index) => {
        if (index === 1) {
            socket.write(deny);
            setTimeout(() => socket.end('unexpected fixture body'), 20);
            return;
        }
        socket.end([ok, null, deny.replace('Content-Length: 0', 'Content-Length: 4'),
            deny.replace('Content-Length: 0', 'Content-Length: 0\r\nSet-Cookie: fixture=value')][index]);
    } });
    const legacy = expectVerdict(await run(port, ['--allow-http-denial']), 'failed').slice(1);
    assert.equal(legacy[0].code, 'UNEXPECTED_HEAD_BODY');
    assert.ok(legacy.slice(1).every(entry => entry.outcome === 'http-response' && entry.policyMarker));
});

test('untrusted chain and wrong DNS identity are certificate errors before any HEAD', async t => {
    const { port, requests } = await service(t);
    const [untrusted] = expectVerdict(await run(port, ['--mode', 'positive'], {
        useCa: false, env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }
    }), 'failed');
    assert.equal(untrusted.outcome, 'certificate-error');
    assert.match(untrusted.code, /UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY/);
    const [wrongName] = expectVerdict(await run(port, ['--mode', 'positive', '--hostname', 'wrong.rai.test', '--sni', sni]), 'failed');
    assert.equal(wrongName.outcome, 'certificate-error');
    assert.equal(wrongName.code, 'ERR_TLS_CERT_ALTNAME_INVALID');
    assert.equal(requests.length, 0);
    expectVerdict(await run(port, ['--mode', 'positive'], { useCa: false, env: { NODE_EXTRA_CA_CERTS: caFile } }), 'hybrid-positive');
});

test('a TLS 1.2 mTLS late handshake_failure does not count as an early refusal', async t => {
    const { port, tlsErrors, requests } = await service(t, {
        tlsOptions: { requestCert: true, rejectUnauthorized: true, ca: fs.readFileSync(caFile) }
    });
    const results = expectVerdict(await run(port), 'failed');
    assert.equal(results[0].outcome, 'certificate-error');
    assert.equal(results[0].code, 'ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED');
    assert.equal(results[3].outcome, 'tls-error');
    assert.match(results[3].code, handshakeFailure);
    assert.ok(tlsErrors.every(code => code === 'ERR_SSL_PEER_DID_NOT_RETURN_A_CERTIFICATE'));
    assert.equal(requests.length, 0);
});

test('silent close, refused TCP connection and handshake timeout fail separately from TLS alerts', async t => {
    const drop = await listen(t, net.createServer(socket => socket.end()));
    const hang = await listen(t, net.createServer(() => {}));
    const closed = net.createServer();
    await once(closed.listen(0, ip), 'listening');
    const refused = closed.address().port;
    await new Promise(resolve => closed.close(resolve));

    const [dropped] = expectVerdict(await run(drop, ['--mode', 'positive']), 'failed');
    assert.equal(dropped.outcome, 'transport-error');
    assert.equal(dropped.code, 'ECONNRESET');
    const [unreachable] = expectVerdict(await run(refused, ['--mode', 'positive']), 'failed');
    assert.equal(unreachable.outcome, 'transport-error');
    assert.equal(unreachable.code, 'ECONNREFUSED');
    const [timeout] = expectVerdict(await run(hang, ['--mode', 'positive', '--timeout-ms', '250']), 'failed');
    assert.equal(timeout.outcome, 'timeout');
    assert.equal(timeout.stage, 'handshake');
});

test('plaintext on the TLS port and malformed HTTP over TLS are errors', async t => {
    const plain = await listen(t, net.createServer(socket => socket.once('data', () => socket.end(ok))));
    const [tlsError] = expectVerdict(await run(plain, ['--mode', 'positive']), 'failed');
    assert.equal(tlsError.outcome, 'tls-error');
    const { port } = await service(t, { respond: socket => socket.end('HTTP/1.1 200 OK\r\nMalformed\r\n\r\n') });
    const [httpError] = expectVerdict(await run(port, ['--mode', 'positive']), 'failed');
    assert.equal(httpError.outcome, 'http-error');
    assert.equal(httpError.code, 'INVALID_HTTP_HEADERS');
    assert.equal(httpError.tls.fingerprint256, fingerprint);
});

test('IPv6 target uses the specified SNI and stays direct with an ambient proxy', async t => {
    let site;
    try {
        site = await service(t, { address: '::1' });
    } catch (error) {
        if (!['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) throw error;
        t.skip('IPv6 loopback unavailable');
        return;
    }
    const proxy = 'http://127.0.0.1:1';
    const result = await run(site.port, ['--mode', 'positive', '--ip', '::1', '--sni', sni], {
        env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: '' }
    });
    expectVerdict(result, 'hybrid-positive');
    assert.deepEqual(result.report.target, { ip: '::1', hostname, port: site.port, sni });
    assert.equal(site.requests.length, 1);
    assert.equal(site.requests[0].sni, sni);
});

test('invalid IP, port, Host, SNI, and CA fail before connecting', async t => {
    const { port, requests, tlsErrors } = await service(t);
    const badCa = path.join(directory, 'bad-ca.pem');
    fs.writeFileSync(badCa, 'invalid fixture');
    for (const args of [
        ['--ip', 'site.rai.test'], ['--port', '65536'], ['--hostname', 'site.rai.test\r\nCookie: injected'],
        ['--sni', 'https://route.rai.test'], ['--ca', badCa]
    ]) {
        const result = await run(port, args);
        assert.equal(result.code, 2, result.stderr);
        assert.match(result.stderr, new RegExp(args[0]));
        assert.equal(result.report, '');
    }
    assert.equal(requests.length + tlsErrors.length, 0);
});
