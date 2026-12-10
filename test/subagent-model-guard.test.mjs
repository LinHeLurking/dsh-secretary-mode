import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSubagentModelCall, parentRouteOf, registerSubagentModelGuard } from '../subagent-model-guard.js';

// Pure-logic coverage for the secretary subagent model guard; no DSH runtime needed.
// The installed-runtime integration test covers registration inside the real preset.

const parent = { provider: 'magpie-responses', model: 'codex/gpt-6.2-sol' };
const tiers = [
  'internal-pool/group/pool-deepseek-v4-flash',
  'magpie-responses/codex/gpt-6.2-sol',
  'magpie-responses/codex/gpt-6.2-astra',
];

test('missing provider and model are denied, citing all three tiers in full', () => {
  const reason = checkSubagentModelCall({ description: 'd', prompt: 'p' }, parent);
  assert.match(reason, /缺少 provider 与 model/);
  assert.match(reason, /禁止子代理静默继承主会话模型/);
  for (const id of tiers) assert(reason.includes(id), `denial must cite full model ID ${id}`);
});

test('missing either field alone is denied and names only the missing field', () => {
  assert.match(checkSubagentModelCall({ provider: 'internal-pool' }, parent), /缺少 model(?!.*缺少 provider)/s);
  assert.match(checkSubagentModelCall({ model: 'group/pool-deepseek-v4-flash' }, parent), /缺少 provider(?!.*缺少 model)/s);
});

test('blank or non-string route fields count as missing', () => {
  assert.match(checkSubagentModelCall({ provider: '  ', model: 'x' }, parent), /缺少 provider/);
  assert.match(checkSubagentModelCall({ provider: 'p', model: '' }, parent), /缺少 model/);
  assert.match(checkSubagentModelCall({ provider: 1, model: 'x' }, parent), /缺少 provider/);
});

test('invalid-JSON string arguments count as missing both fields', () => {
  assert.match(checkSubagentModelCall('not json', parent), /缺少 provider 与 model/);
});

test('same route as the parent session is denied, citing the parent route', () => {
  const reason = checkSubagentModelCall({ provider: parent.provider, model: parent.model }, parent);
  assert.match(reason, /不得与主会话模型相同/);
  assert(reason.includes(`${parent.provider}/${parent.model}`));
  for (const id of tiers) assert(reason.includes(id), `denial must cite full model ID ${id}`);
});

test('explicit route differing from the parent model passes', () => {
  assert.equal(checkSubagentModelCall({ provider: 'internal-pool', model: 'group/pool-deepseek-v4-flash' }, parent), undefined);
  // Same provider with a different model is still a different route.
  assert.equal(checkSubagentModelCall({ provider: parent.provider, model: 'codex/gpt-6.2-astra' }, parent), undefined);
});

test('unknown parent route (first request not made yet) only skips the same-route check', () => {
  assert.match(checkSubagentModelCall({}, undefined), /缺少 provider 与 model/);
  assert.equal(checkSubagentModelCall({ provider: 'p', model: 'm' }, undefined), undefined);
});

test('parentRouteOf folds requestHeader() defensively', () => {
  const agent = { session: { requestHeader: () => ({ config: parent }) } };
  assert.deepEqual(parentRouteOf(agent), parent);
  assert.equal(parentRouteOf({ session: { requestHeader: () => undefined } }), undefined);
  assert.equal(parentRouteOf({ session: { requestHeader: () => ({ config: { provider: 1 } }) } }), undefined);
  assert.equal(parentRouteOf({ session: {} }), undefined);
  assert.equal(parentRouteOf({ session: { requestHeader: () => { throw new Error('host mismatch'); } } }), undefined);
  assert.equal(parentRouteOf({}), undefined);
});

test('registration intercepts only the subagent tool in its scope', () => {
  let guard;
  const ctx = { tools: { guard(fn) { guard = fn; return () => {}; } } };
  const dispose = registerSubagentModelGuard(ctx);
  assert.equal(typeof dispose, 'function');
  assert.equal(guard({ name: 'send_message', arguments: {}, agent: undefined }), undefined);
  assert.match(guard({ name: 'subagent', arguments: {}, agent: undefined }), /缺少 provider 与 model/);
  const agent = { session: { requestHeader: () => ({ config: parent }) } };
  assert.match(guard({ name: 'subagent', arguments: parent, agent }), /不得与主会话模型相同/);
  assert.equal(guard({
    name: 'subagent',
    arguments: { provider: 'internal-pool', model: 'group/pool-deepseek-v4-flash' },
    agent,
  }), undefined);
});
