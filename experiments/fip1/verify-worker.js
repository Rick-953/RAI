// One isolated verification, with no access to application session state.
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { verify } = require('./verify');

async function run() {
  const reference = readFileSync(join(__dirname, 'reference/fip1-core.wasm'));
  return verify({ enabled: true, reference, trustedCertificate: workerData.certificate,
    data: workerData.data, signature: workerData.signature }, workerData.now);
}
run().then(valid => parentPort.postMessage(valid === true), () => parentPort.postMessage(false));
