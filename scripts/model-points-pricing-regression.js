'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CHAT_MODEL_IDS, CHAT_MODEL_LIMITS } = require('../lib/chat-model-policy');
const root = path.resolve(__dirname,'..');
const server = fs.readFileSync(path.join(root,'server.js'),'utf8');
const { app } = require('./frontend-sources');
const { IMAGE_MODEL_COSTS, normalizeImageGenerationArgs } = require('../lib/image-generation');
assert.match(server,/if \(definition\) return definition.pointCost/,'catalog pricing must drive dynamic chat pricing');
assert.deepEqual(IMAGE_MODEL_COSTS, {
  'gpt-image-2.6': 100,
  'gpt-image-2.6-flare': 200,
  'gpt-image-2.6-sunburst': 300
});
for (const [legacy, price] of [['gpt-image-2.5', 100], ['gpt-image-2.5-flare', 200], ['gpt-image-2.5-sunburst', 300]]) {
  const { model } = normalizeImageGenerationArgs({ model: legacy, prompt: 'Saturn' });
  assert.equal(IMAGE_MODEL_COSTS[model], price, `existing ${legacy} requests retain their price`);
}
assert.match(server,/RAI_DEEPSEEK_FAST_API_KEY_FILE/);
assert.match(server,/DEEPSEEK_FAST_API_KEY \|\| ENV_API_KEYS.DEEPSEEK_API_KEY/);
assert.match(app,/renderMembershipModelPricing/);
assert.match(app,/shared account-wide|Web 与 CX RAI 共用额度/);
for(const id of CHAT_MODEL_IDS.filter(x=>x.startsWith('gpt')))assert.ok(CHAT_MODEL_LIMITS.free[id]>0);
assert.match(server,/pwaInstall: \{ key: 'pwa_install', points: 10 \}/);
assert.match(server,/inviteUser: \{ keyPrefix: 'invite_user:', points: 50 \}/);
assert.match(server,/bookmarkDomain: \{ key: 'bookmark_domain', points: 10 \}/);
console.log('model_points_pricing_regression_ok: chat allowances replace chat point costs; unrelated rewards/image pricing retained');
