'use strict';

const { X509Certificate } = require('node:crypto');
const { readFileSync } = require('node:fs');
const net = require('node:net');
const tls = require('node:tls');
const { parseArgs } = require('node:util');

// The observation is limited to this client's connection to the configured IP and port.
// Cloudflare HTTP Requests Logpush: correlate RayID with ClientTLSKeyExchangeGroup
// and OriginTLSKeyExchangeGroup for the respective hops. Origin UNK may be a cache hit.
// https://developers.cloudflare.com/logs/logpush/logpush-job/datasets/zone/http_requests/
const hybridProfile = { name: 'tls13-hybrid', version: 'TLSv1.3', group: 'X25519MLKEM768' };
const profiles = [
    hybridProfile,
    { name: 'tls13-x25519', version: 'TLSv1.3', group: 'X25519' },
    { name: 'tls13-p256', version: 'TLSv1.3', group: 'P-256' },
    // TLS 1.2 uses the runtime's standard groups and cipher suites.
    { name: 'tls12', version: 'TLSv1.2' }
];
const earlyAlerts = new Set([
    'ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE',
    'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE',
    'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION'
]);
const denialHeader = 'x-rai-tls-policy';
const denialValue = 'pq-required';
const maxHeaderBytes = 16 * 1024;

const usage = `Usage: node ops/origin-pqc/verify-strict.js --ip <IP> --hostname <DNS name> [options]
  --ip                IPv4 or bare IPv6 literal to connect to
  --hostname          HTTP Host and certificate verification name
  --port              TCP port (default 443)
  --sni               TLS SNI DNS name (default --hostname)
  --ca                Use this PEM CA bundle instead of Node's default trust
  --mode              strict (default) or positive (TLS 1.3 X25519MLKEM768 only)
  --expect-status     Exact hybrid HEAD status, 200-499 (default 200)
  --timeout-ms        Deadline per connection, 1-60000 (default 8000)
  --allow-http-denial  Accept a separate HTTP policy verdict in strict mode.
                      Requires a single 403, X-RAI-TLS-Policy: pq-required, and
                      Content-Length: 0. The response must end without a body,
                      Transfer-Encoding, Set-Cookie, or Location.

The strict-handshake verdict requires early negotiation alerts for all three legacy profiles.
Each verified connection sends one direct, credential-free HEAD /.
JSON reports observations for this hop. Exit codes: 0 pass, 1 failed, 2 input/setup error.`;

function dnsName(name, flag) {
    const normalized = name?.replace(/\.$/, '').toLowerCase();
    if (!normalized || normalized.length > 253 || net.isIP(normalized) ||
        !normalized.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
        throw new Error(`${flag} requires an ASCII DNS hostname.`);
    }
    return normalized;
}

function integer(value, flag, min, max) {
    const number = Number(value);
    if (!/^\d+$/.test(value) || number < min || number > max) {
        throw new Error(`${flag} requires an integer from ${min} to ${max}.`);
    }
    return number;
}

function caBundle(file) {
    if (file === undefined) return undefined;
    const pem = readFileSync(file, 'utf8');
    const certificates = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
    if (!certificates) throw new Error('--ca requires a PEM certificate bundle.');
    for (const certificate of certificates) new X509Certificate(certificate);
    return certificates;
}

function parseHead(block) {
    const [line, ...fields] = block.split('\r\n');
    const status = /^HTTP\/1\.[01] ([1-5]\d{2})(?: [\t\x20-\x7e\x80-\xff]*)?$/.exec(line);
    if (!status || status[1] === '101') throw new Error('Invalid or unsupported HTTP status line.');
    const headers = new Map();
    for (const field of fields) {
        const match = /^([!#$%&'*+.^_`|~0-9a-z-]+):([\t\x20-\x7e\x80-\xff]*)$/i.exec(field);
        if (!match) throw new Error('Invalid HTTP header field.');
        const name = match[1].toLowerCase();
        if (!headers.has(name)) headers.set(name, []);
        headers.get(name).push(match[2].replace(/^[ \t]+|[ \t]+$/g, ''));
    }
    return { status: Number(status[1]), headers };
}

function hasHeader(headers, name, value) {
    const values = headers.get(name);
    return values?.length === 1 && values[0] === value;
}

function failureKind(socket, stage, error) {
    const { code } = error;
    if (socket.authorizationError || /_ALERT_(?:[A-Z_]*CERTIFICATE[A-Z_]*|UNKNOWN_CA)$/.test(code)) {
        return 'certificate-error';
    }
    if (error.syscall || code === 'ECONNRESET' || code === 'ERR_SSL_UNEXPECTED_EOF_WHILE_READING') {
        return 'transport-error';
    }
    // A generic handshake_failure can also be sent late, for example by a TLS 1.2 mTLS listener.
    // Require accessible TLS state with no selected cipher or peer certificate before counting an alert.
    if (stage === 'handshake' && earlyAlerts.has(code) && socket.getProtocol() &&
        !socket.getCipher() && !socket.getPeerX509Certificate()) {
        return 'handshake-rejected';
    }
    return 'tls-error';
}

function probe(target, profile, secureContext, { timeoutMs, allowHttpDenial }) {
    return new Promise(resolve => {
        const { ip, hostname, port, sni } = target;
        const authority = port === 443 ? hostname : `${hostname}:${port}`;
        const socket = tls.connect({
            host: ip, port, servername: sni, secureContext, rejectUnauthorized: true,
            checkServerIdentity: (_name, certificate) => tls.checkServerIdentity(hostname, certificate),
            ALPNProtocols: ['http/1.1']
        });
        let stage = 'connect';
        let tlsProof;
        let status;
        let awaitingDenialEnd = false;
        let sawInformational = false;
        let pending = '';
        let headerBytes = 0;
        let finished = false;
        const deadline = setTimeout(() => finish('timeout'), timeoutMs);

        function finish(outcome, detail = {}) {
            if (finished) return;
            finished = true;
            clearTimeout(deadline);
            resolve({
                profile: profile.name, offeredVersion: profile.version, offeredGroup: profile.group,
                stage, outcome, tls: tlsProof, status, ...detail
            });
            socket.destroy();
        }

        socket.once('connect', () => { stage = 'handshake'; });
        socket.once('error', error => {
            if (!finished) finish(failureKind(socket, stage, error), { code: error.code, message: error.message });
        });
        socket.once('end', () => {
            if (awaitingDenialEnd) finish('http-policy-denied', { policyMarker: true });
        });
        socket.once('close', () => finish('transport-error', { code: 'CLOSED_BEFORE_PROOF' }));
        socket.once('secureConnect', () => {
            const protocol = socket.getProtocol();
            const certificate = socket.getPeerX509Certificate();
            if (!socket.authorized || !certificate) return finish('certificate-error');
            if (protocol !== profile.version || socket.isSessionReused() ||
                (socket.alpnProtocol && socket.alpnProtocol !== 'http/1.1')) {
                return finish('tls-error', { code: 'UNEXPECTED_TLS_PARAMETERS' });
            }
            // A fresh TLS 1.3 connection without a PSK must negotiate the only offered group.
            tlsProof = { protocol, keyExchangeGroup: profile.group, fingerprint256: certificate.fingerprint256 };
            stage = 'http';
            socket.write(`HEAD / HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`);
        });
        socket.on('data', data => {
            if (finished || stage !== 'http') return;
            if (awaitingDenialEnd) return finish('http-error', { code: 'UNEXPECTED_HEAD_BODY' });
            pending += data.toString('latin1');
            let boundary;
            while ((boundary = pending.indexOf('\r\n\r\n')) !== -1) {
                headerBytes += boundary + 4;
                if (headerBytes > maxHeaderBytes) return finish('http-error', { code: 'HEADERS_TOO_LARGE' });
                let response;
                try {
                    response = parseHead(pending.slice(0, boundary));
                } catch (error) {
                    return finish('http-error', { code: 'INVALID_HTTP_HEADERS', message: error.message });
                }
                pending = pending.slice(boundary + 4);
                if (response.status < 200) {
                    sawInformational = true;
                    continue;
                }
                status = response.status;
                if (pending.length) return finish('http-error', { code: 'UNEXPECTED_HEAD_BODY' });

                const { headers } = response;
                const policyMarker = hasHeader(headers, denialHeader, denialValue);
                if (allowHttpDenial && profile !== hybridProfile && !sawInformational && status === 403 && policyMarker &&
                    hasHeader(headers, 'content-length', '0') && !headers.has('transfer-encoding') &&
                    !headers.has('set-cookie') && !headers.has('location')) {
                    awaitingDenialEnd = true;
                    return;
                }
                return finish('http-response', { policyMarker });
            }
            if (headerBytes + pending.length > maxHeaderBytes) finish('http-error', { code: 'HEADERS_TOO_LARGE' });
        });
    });
}

function verdict(results, mode, expectedStatus) {
    const [hybrid, ...legacy] = results;
    if (hybrid.outcome !== 'http-response' || hybrid.status !== expectedStatus || hybrid.policyMarker) return 'failed';
    if (mode === 'positive') return 'hybrid-positive';
    if (legacy.every(result => result.outcome === 'handshake-rejected')) return 'strict-handshake';
    if (legacy.every(result => ['handshake-rejected', 'http-policy-denied'].includes(result.outcome))) {
        return 'http-policy-denial';
    }
    return 'failed';
}

async function main() {
    const { values } = parseArgs({ options: {
        ip: { type: 'string' },
        hostname: { type: 'string' },
        port: { type: 'string', default: '443' },
        sni: { type: 'string' },
        ca: { type: 'string' },
        mode: { type: 'string', default: 'strict' },
        'expect-status': { type: 'string', default: '200' },
        'timeout-ms': { type: 'string', default: '8000' },
        'allow-http-denial': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' }
    } });
    if (values.help) { console.log(usage); return; }
    if (!net.isIP(values.ip)) throw new Error('--ip requires an IPv4 or bare IPv6 literal.');
    const hostname = dnsName(values.hostname, '--hostname');
    const target = {
        ip: values.ip, hostname,
        port: integer(values.port, '--port', 1, 65535),
        sni: dnsName(values.sni ?? hostname, '--sni')
    };
    const { mode } = values;
    if (mode !== 'strict' && mode !== 'positive') throw new Error('--mode must be strict or positive.');
    const allowHttpDenial = values['allow-http-denial'] === true;
    if (allowHttpDenial && mode !== 'strict') throw new Error('--allow-http-denial requires strict mode.');
    const expectedStatus = integer(values['expect-status'], '--expect-status', 200, 499);
    const timeoutMs = integer(values['timeout-ms'], '--timeout-ms', 1, 60000);
    const ca = caBundle(values.ca);
    const runtime = { node: process.version, openssl: process.versions.openssl };
    const selected = mode === 'strict' ? profiles : [hybridProfile];
    const configured = selected.map(profile => {
        const { version, group } = profile;
        try {
            const secureContext = tls.createSecureContext({ ca, minVersion: version, maxVersion: version, ecdhCurve: group });
            return { profile, secureContext };
        } catch (error) {
            throw new Error(`Cannot configure ${version} ${group || 'with default groups'} on Node ${runtime.node} / OpenSSL ${runtime.openssl}: ${error.message}`);
        }
    });
    const results = [];
    for (const { profile, secureContext } of configured) {
        results.push(await probe(target, profile, secureContext, { timeoutMs, allowHttpDenial }));
    }
    const outcome = verdict(results, mode, expectedStatus);
    console.log(JSON.stringify({ scope: 'client-to-target', target, mode, runtime, expectedStatus, verdict: outcome, results }, null, 2));
    if (outcome === 'failed') process.exitCode = 1;
}

main().catch(error => {
    console.error(`${error.message}\nUse --help for usage.`);
    process.exitCode = 2;
});
