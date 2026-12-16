'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const osvConfig = fs.readFileSync(path.join(root, 'src-tauri', 'osv-scanner.toml'), 'utf8');
const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'security.yml'), 'utf8');
const today = new Date();
today.setUTCHours(0, 0, 0, 0);

const blocks = osvConfig.split(/\[\[IgnoredVulns\]\]/).slice(1);
assert.ok(blocks.length > 0, 'expected documented RustSec exceptions');
const cargoLock = fs.readFileSync(path.join(root, 'src-tauri', 'Cargo.lock'), 'utf8').replace(/\r\n/g, '\n');
const review = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'rustsec-review-20261206.json'), 'utf8'));
const reviewedAt = new Date(`${review.reviewedAt}T00:00:00Z`);
const reviewBy = new Date(`${review.reviewBy}T00:00:00Z`);
assert.ok(Number.isFinite(reviewedAt.getTime()) && Number.isFinite(reviewBy.getTime()));
assert.ok(reviewedAt <= today && reviewBy >= today, 'RustSec review must be current');
assert.ok(reviewBy - reviewedAt > 0 && reviewBy - reviewedAt <= 45 * 86400000, 'review must not silently grant a long exception');
assert.match(review.advisoryDbCommit, /^[0-9a-f]{40}$/);
assert.equal(review.reviewedLockSha256, crypto.createHash('sha256').update(cargoLock).digest('hex'), 'RustSec review must match the current Cargo.lock');
const reviewedIds = review.entries.map(entry => entry.id);
assert.equal(new Set(reviewedIds).size, reviewedIds.length, 'reviewed advisories must be unique');

const documentedIds = [];
for (const block of blocks) {
  const id = block.match(/^\s*id\s*=\s*"([^"]+)"/m)?.[1];
  const expiryText = block.match(/^\s*ignoreUntil\s*=\s*(\d{4}-\d{2}-\d{2})/m)?.[1];
  const reason = block.match(/^\s*reason\s*=\s*"([^"]+)"/m)?.[1];
  assert.ok(id && expiryText && reason, 'each ignored advisory needs id, ignoreUntil, and reason');
  const expiry = new Date(`${expiryText}T00:00:00.000Z`);
  assert.ok(Number.isFinite(expiry.getTime()), `invalid expiry for ${id}`);
  assert.ok(expiry >= today, `${id} exception expired on ${expiryText}`);
  const daysRemaining = Math.ceil((expiry - today) / 86400000);
  assert.ok(daysRemaining <= 120, `${id} exception is too long-lived (${daysRemaining} days)`);
  assert.match(id, /^RUSTSEC-\d{4}-\d+$/);
  documentedIds.push(id);
  const decision = review.entries.find(entry => entry.id === id);
  assert.ok(decision, `missing individual advisory review: ${id}`);
  assert.equal(expiryText, decision.ignoreUntil);
  assert.equal(expiryText, review.reviewBy);
  assert.ok(reason.includes(`${decision.package}@${decision.version}`), `${id} must name its reviewed locked package`);
  assert.ok(reason.includes('docs/rustsec-review-20261206.md'), `${id} must retain its review reference`);
  assert.equal(decision.kind, 'unmaintained');
  assert.deepEqual(decision.fixedVersions, [], `${id}: a new fix requires removing/reviewing the exception`);
}
assert.deepEqual([...documentedIds].sort(), [...reviewedIds].sort(), 'review and scanner must cover exactly the same advisory set');

const cargoRecords = cargoLock.split('[[package]]').slice(1).map(block => ({
  name: block.match(/^name = "([^"]+)"$/m)?.[1],
  version: block.match(/^version = "([^"]+)"$/m)?.[1],
  dependencies: [...(block.match(/^dependencies = \[([\s\S]*?)\]/m)?.[1] || '').matchAll(/"([^"]+)"/g)].map(match => match[1]),
}));
const nodes = new Map(cargoRecords.map(record => [`${record.name}@${record.version}`, record]));
assert.equal(cargoRecords.find(record => record.name === 'tauri')?.version, review.frameworkVersion, 'Tauri updates require an explicit exception review');
for (const removed of review.removedEntries) {
  assert.ok(!cargoRecords.some(record => record.name === removed.package), `removed exception needs review if ${removed.package} returns`);
  assert.ok(!documentedIds.includes(removed.id), 'obsolete ignores must not be retained');
}
for (const decision of review.entries) {
  assert.match(decision.dependencyPath[0], /^rai_desktop@/);
  assert.equal(decision.dependencyPath.at(-1), `${decision.package}@${decision.version}`);
  for (let index = 0; index < decision.dependencyPath.length; index++) {
    const node = nodes.get(decision.dependencyPath[index]);
    assert.ok(node, `reviewed package changed: ${decision.dependencyPath[index]}`);
    if (index === 0) continue;
    const parent = nodes.get(decision.dependencyPath[index - 1]);
    assert.ok(parent.dependencies.some(dependency => dependency === node.name || dependency.startsWith(`${node.name} ${node.version}`)), `reviewed dependency edge changed: ${parent.name} -> ${node.name}`);
  }
}

const workflowIgnore = workflow.match(/^\s*ignore:\s*([^\n]+)$/m)?.[1] || '';
const workflowIds = workflowIgnore.split(',').map((value) => value.trim()).filter(Boolean);
assert.deepStrictEqual([...new Set(workflowIds)].sort(), [...new Set(documentedIds)].sort(), 'RustSec workflow ignores must exactly mirror expiring OSV exceptions');

console.log(`security-exception-expiry-regression ok (exceptions=${documentedIds.length})`);
