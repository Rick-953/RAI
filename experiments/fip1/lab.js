'use strict';
const form = document.querySelector('form');
const action = form.querySelector('button');
const statusLine = form.querySelector('output');
const fields = Array.from(form.querySelectorAll('input'));
let selection = 0;

function show(result, message) {
  statusLine.dataset.result = result;
  statusLine.textContent = message;
}

form.addEventListener('change', () => {
  selection++;
  action.disabled = fields.some(input => input.files.length !== 1);
  show('idle', action.disabled ? 'Select all four files to begin.' : 'Ready to check the selected files.');
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (action.disabled) return;
  const version = selection;
  action.disabled = true;
  show('checking', 'Checking certificate and signatures…');
  let verified = false;
  try {
    const api = window.RAIFip1;
    const [core, certificate, original, proof] = fields.map(input => input.files[0]);
    if (core.size !== api.coreSize || certificate.size < 410 || certificate.size > 922 ||
        original.size < 1 || original.size > api.dataLimit || proof.size !== api.signatureSize) {
      show('rejected', 'Check the file sizes and formats.');
      return;
    }
    const [reference, trustedCertificate, data, signature] = await Promise.all(
      [core, certificate, original, proof].map(async file => new Uint8Array(await file.arrayBuffer()))
    );
    if (selection !== version) return;
    const valid = await api.verify({ enabled: true, reference, trustedCertificate, data, signature });
    verified = valid === true && api.validAt(trustedCertificate, Date.now());
  } catch (_) {
    verified = false;
  } finally {
    if (version === selection) action.disabled = false;
  }
  if (version !== selection) return;
  if (verified) show('verified', 'All four signatures match this file and the selected test certificate.');
  else show('rejected', 'Verification failed. Check the files, certificate dates and WebAssembly support.');
});
