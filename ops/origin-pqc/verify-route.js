'use strict';

// Usage: node verify-route.js --direct|--cloudflare https://rai.example.com [origin-port]
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const https = require('node:https');

async function checkRoute(mode, address, expectedOriginPort) {
    const target = new URL(address);
    if (!['--direct', '--cloudflare'].includes(mode) || target.protocol !== 'https:' ||
        target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
        throw new Error('Expected --direct or --cloudflare followed by an HTTPS origin.');
    }

    const group = 'X25519MLKEM768';
    const originPort = expectedOriginPort ?? (target.port || '443');
    if (!/^[1-9]\d{0,4}$/.test(originPort) || Number(originPort) > 65535) {
        throw new Error('Expected a valid origin TCP port.');
    }
    const nonce = randomBytes(16).toString('hex');
    const probe = new URL(`/.well-known/rai-transport?nonce=${nonce}`, target);
    const response = await new Promise((resolve, reject) => {
        const request = https.request(probe, {
            method: 'HEAD', agent: false, rejectUnauthorized: true,
            minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ecdhCurve: group,
            headers: { 'Cache-Control': 'no-cache, no-store' }
        }, res => {
            const protocol = res.socket.getProtocol();
            res.on('error', reject);
            res.on('end', () => resolve({ protocol, status: res.statusCode, headers: res.headers }));
            res.resume();
        });
        const deadline = setTimeout(() => request.destroy(new Error('Route probe timed out')), 12000);
        request.once('error', reject);
        request.once('close', () => clearTimeout(deadline));
        request.end();
    });

    const { headers } = response;
    assert.equal(response.protocol, 'TLSv1.3', 'Unexpected visitor TLS version');
    assert.equal(response.status, 204, 'Expected the RAI origin probe response');
    assert.equal(headers['x-rai-probe'], nonce, 'Origin response did not match this request');
    assert.match(headers['cache-control'] || '', /(?:^|,)\s*no-store\s*(?:,|$)/i, 'Probe must be uncacheable');
    assert.equal(headers['x-rai-origin-tls'], 'TLSv1.3', 'Unexpected origin TLS version');
    assert.equal(headers['x-rai-origin-port'], originPort, 'Unexpected origin listener');
    const originGroup = headers['x-rai-origin-group'];
    assert.match(originGroup || '', /^(?:X25519MLKEM768|0x11ec)$/i, 'Unexpected origin key exchange group');

    const ray = headers['cf-ray'];
    if (mode === '--cloudflare') {
        assert.match(ray || '', /^[a-f\d]{16,32}-[a-z\d]+$/i, 'Missing Cloudflare Ray ID');
    } else {
        assert.equal(ray, undefined, 'Cloudflare responded on the direct route');
    }
    return { host: target.host, route: mode.slice(2), visitorGroup: group,
        originGroup: group, reportedOriginGroup: originGroup, originPort: Number(originPort), nonce, ...(ray && { ray }) };
}

if (require.main === module) {
    checkRoute(process.argv[2], process.argv[3], process.argv[4]).then(result => console.log(JSON.stringify(result)))
        .catch(error => { console.error(error.message); process.exitCode = 1; });
}
