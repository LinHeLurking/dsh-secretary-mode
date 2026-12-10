import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// DSH_TEST_RUNTIME points to the installed @deepseek-ai/dsh package directory.
// Run in a fresh Node process per installation because DSH_HOME is process-wide.
const runtimePath = process.env.DSH_TEST_RUNTIME;
assert(runtimePath, 'Set DSH_TEST_RUNTIME to the installed @deepseek-ai/dsh directory');
const installAnchor = resolve(runtimePath, 'package.json');
const requireRuntime = createRequire(installAnchor);
const { version } = requireRuntime(installAnchor);
assert(['0.2.2-rc.1', '0.2.2-rc.5'].includes(version), `Unexpected test runtime ${version}`);
const legacy = version === '0.2.2-rc.1';
const packageDir = fileURLToPath(new URL('../', import.meta.url));

// Take these host rows from the installed release's actual Web composition.
// Keep transport, credentials, real model adapters, and telemetry out of the fixture.
const hostRows = new Set([
  'timer', 'llm', 'deepseek-llm-api-extensions', 'session', 'session-log-deepseek',
  'typert', 'user-questions', 'token-meter', 'plugin-manager',
  'agent', 'jobs', 'session-persistence-jsonl', 'session-query-sqlite', 'session-checkpoint-policy',
  'working-directory', 'session-projection',
  'storage', 'storage-json', 'storage-domain', 'subprocess', 'sandbox', 'sandbox-policy',
  'bash-sandbox', 'pwsh-sandbox', 'fs-sandbox', 'approval', 'permission', 'shell-env',
  'skill', 'commands', 'goal', 'subagent', 'agent-team', 'tool-agent-team',
  'subagent-spawn-in-process', 'subagent-fork-in-process', 'web', 'web-fetch-http',
  'tools', 'tool-executor-native', 'system-prompt', 'agent-loop', 'schedule',
  'agent-preset-registry',
]);

async function bootFixture(t) {
  const sandbox = await mkdtemp(join(tmpdir(), 'dsh-secretary-test-'));
  const home = join(sandbox, 'home');
  const cwd = join(sandbox, 'work');
  const dir = join(home, 'profiles', 'secretary-integration');
  const configPath = join(dir, 'cordis.yml');
  const patchPath = join(dir, 'cordis.patch.yml');
  const namespace = join(dir, 'node_modules', '@local');
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'];
  if (legacy) bundles.push('@deepseek-ai/dsh-experimental-agent-team-profile');
  bundles.push('@local/dsh-secretary-mode');

  let ctx;
  let modelPause;
  t.after(async () => {
    try {
      modelPause?.resolve();
      await ctx?.fiber.dispose();
    } finally {
      // Only remove the temporary directory made above by this invocation.
      assert.equal(dirname(sandbox), tmpdir());
      await rm(sandbox, { recursive: true, force: true });
    }
  });
  process.env.DSH_HOME = home;
  process.env.DSH_TELEMETRY_DISABLED = '1';
  await mkdir(namespace, { recursive: true });
  await mkdir(cwd);
  await symlink(packageDir, join(namespace, 'dsh-secretary-mode'), 'junction');
  await writeFile(configPath, '[]\n');
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'secretary-integration',
    private: true,
    dependencies: { '@local/dsh-secretary-mode': `file:${packageDir}` },
    dsh: { profile: { bundles } },
  }));

  const { boot, composeEntries, createRuntimeResolution, loadProfileDirectory, PluginPackages } =
    await import(pathToFileURL(requireRuntime.resolve('@deepseek-ai/dsh-app-boot')).href);
  const profile = loadProfileDirectory('secretary-integration', dir, installAnchor);
  assert.deepEqual(profile.skippedBundles, [], 'All fixture bundles must be compatible and resolvable');
  const host = composeEntries(profile.layers.slice(0, -1).map(layer => layer.patches))
    .filter(row => hostRows.has(row.id));
  const resolution = await createRuntimeResolution({ installAnchor, profile, home });
  const patches = [
    { insert: host },
    { id: 'agent-preset-registry', config: { default: 'execution' } },
    ...profile.layers.at(-1).patches,
  ];
  ctx = await boot('secretary-integration', configPath, patches, async hostCtx => {
    hostCtx.provide('profileContext', {
      name: 'secretary-integration', dir, patchPath, installAnchor, cwd, home,
      startedBundles: bundles, overlays: [], telemetryDisabledEnv: '1',
    });
    await hostCtx.plugin(PluginPackages, { resolution });
  });
  const { LlmAdapter } = await import(pathToFileURL(requireRuntime.resolve('@deepseek-ai/dsh-llm')).href);
  class LocalAdapter extends LlmAdapter {
    async *stream({ signal }) {
      await modelPause?.promise;
      signal?.throwIfAborted();
      const text = 'Local integration response';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: 'stop' };
    }
  }
  ctx.llm.registerAdapter(['local-test'], new LocalAdapter());
  function pauseModel() {
    const pause = Promise.withResolvers();
    modelPause = pause;
    return () => {
      modelPause = undefined;
      pause.resolve();
    };
  }
  return { ctx, cwd, pauseModel };
}

async function createAgent(ctx, cwd, preset) {
  const { agent } = await ctx.agents.create({
    sessionId: `test-${preset}`,
    meta: { cwd, agentPreset: preset },
    agentOptions: { provider: 'local-test', model: 'test' },
    setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, preset); },
  });
  return agent;
}

async function assemblePrompt(ctx, agent, signal) {
  const toolSet = await ctx.tools.resolve({ agent, signal, modelSelection: { provider: 'local-test', model: 'test' } });
  try {
    return await ctx.systemPrompt.assemble({ scope: agent, agent, toolSet, signal });
  } finally {
    toolSet.dispose();
  }
}

async function toolNames(ctx, agent, signal) {
  const prompt = await assemblePrompt(ctx, agent, signal);
  return new Set(prompt.tools.map(tool => tool.name));
}

function makeExecutor(ctx, agent, signal) {
  let id = 0;
  return async (name, args = {}) => {
    const toolSet = await ctx.tools.resolve({ agent, signal, modelSelection: { provider: 'local-test', model: 'test' } });
    try {
      const callId = `test-call-${++id}`;
      const turn = agent.session.snapshotEvents().findLast(event => event.type === 'turn/start')?.data.turn ?? 1;
      const batch = await ctx.tools.execute({
        agent, toolSet, signal, log: { turn, step: id },
        calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      });
      assert.deepEqual(batch.results.map(entry => entry.callId), [callId]);
      return batch.results[0].result;
    } finally {
      toolSet.dispose();
    }
  };
}

function resultText(result) {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
}

async function waitForSettlement(ctx, parent, childId, signal) {
  const matches = event => event.type === 'user/message'
    && event.data.source?.kind === 'subagent-settled'
    && event.data.source.senderSessionId === childId
    && event.data.content.some(block => block.type === 'text' && block.text === 'Local integration response');
  const existing = parent.session.snapshotEvents().find(matches);
  if (existing) return existing;
  const pending = Promise.withResolvers();
  const dispose = ctx.on('session/event', (session, event) => {
    if (session === parent.session && matches(event)) pending.resolve(event);
  });
  const abort = () => pending.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    return await pending.promise;
  } finally {
    dispose();
    signal.removeEventListener('abort', abort);
  }
}

test(`secretary integration on DSH ${version}`, { timeout: 30_000 }, async t => {
  const { ctx, cwd, pauseModel } = await bootFixture(t);
  const signal = AbortSignal.timeout(15_000);
  const catalog = await ctx.agentPresets.list();
  for (const id of ['secretary', 'execution']) {
    const preset = catalog.find(entry => entry.id === id);
    assert(preset, `Missing preset ${id}`);
    assert.equal(preset.broken, undefined, `${id} failed to activate`);
  }

  const secretary = await createAgent(ctx, cwd, 'secretary');
  const execution = await createAgent(ctx, cwd, 'execution');
  assert.equal(ctx.agentPresets.composedPreset(secretary.ctx), 'secretary');
  assert.equal(ctx.agentPresets.composedPreset(execution.ctx), 'execution');
  const shell = process.platform === 'win32' ? 'powershell' : 'bash';
  assert((await toolNames(ctx, execution, signal)).has(shell), `Execution preset must expose ${shell}`);

  const prompt = await assemblePrompt(ctx, secretary, signal);
  const names = new Set(prompt.tools.map(tool => tool.name));
  assert.match(prompt.tools.find(tool => tool.name === 'send_message')?.description ?? '', /历史不会重置/);
  for (const name of ['subagent', 'send_message', 'list_agents', 'interrupt_agent', 'skill']) {
    assert(names.has(name), `Secretary must expose ${name}`);
  }
  for (const name of ['spawn_teammate', 'subagent_send', 'subagent_list', 'subagent_interrupt']) {
    assert.equal(names.has(name), legacy, `${name} must only be exposed on rc.1`);
  }
  for (const name of [shell, 'wait_agent', 'subagent_fork']) {
    assert(!names.has(name), `Secretary must hide ${name}`);
  }

  const execute = makeExecutor(ctx, secretary, signal);
  for (const name of [shell, 'wait_agent']) {
    const result = await execute(name);
    assert.equal(result.isError, true, `Secretary must reject ${name}: ${resultText(result)}`);
  }
  if (!legacy) {
    assert(!names.has('team_task_list'));
    const result = await execute('team_task_list');
    assert.equal(result.isError, true, 'Executor must preserve Team admission when Team mode is disabled');
    await ctx.agentTeams.setEnabled(secretary, true, signal);
  }
  assert((await toolNames(ctx, secretary, signal)).has('team_task_list'));

  secretary.session.append('turn/start', { turn: 1 });
  for (const name of ['list_agents', 'team_task_list', 'list_agents', 'team_task_list']) {
    const result = await execute(name);
    assert(!result.isError, `${name} should execute: ${resultText(result)}`);
  }
  const fifth = await execute('list_agents');
  assert.equal(fifth.isError, true);
  assert.match(resultText(fifth), /查询已达上限/);
  secretary.session.append('turn/start', { turn: 2 });
  const next = await execute('list_agents');
  assert(!next.isError, `Polling must reset at the next turn: ${resultText(next)}`);
  secretary.session.append('turn/end', { turn: 2, reason: 'completed' });

  const worker = { name: 'worker', description: 'Local test worker', prompt: 'Return a local test response.' };
  const childTool = legacy ? 'spawn_teammate' : 'subagent';
  if (legacy) {
    const fork = await execute(childTool, { ...worker, context: 'fork' });
    assert.equal(fork.isError, true);
    assert.match(resultText(fork), /必须使用 fresh/);
  }

  // Model guard fixture: a folded parent route and a host policy authorizing
  // exactly one non-parent route, so explicit selection can pass the host check.
  secretary.session.append('request/header', {
    header: { config: { provider: 'local-test', model: 'test' } },
    reason: 'initial',
  });
  secretary.session.append('subagent/model-selection-policy', {
    allowedModels: [{ provider: 'local-test', model: 'child-model' }],
  });
  // Hard guard: missing route fields or the parent route itself are denied
  // before the host's own allowlist check runs inside the tool.
  const missingRoute = await execute('subagent', worker);
  assert.equal(missingRoute.isError, true, 'Guard must deny a route-less subagent call');
  assert.match(resultText(missingRoute), /缺少 provider 与 model/);
  const parentRouteCall = await execute('subagent', { ...worker, provider: 'local-test', model: 'test' });
  assert.equal(parentRouteCall.isError, true, 'Guard must deny the parent session route');
  assert.match(resultText(parentRouteCall), /不得与主会话模型相同（local-test\/test）/);

  // Keep the child live until its preset and follow-up delivery have been checked.
  const resumeModel = pauseModel();
  const spawn = legacy
    ? await execute(childTool, worker)
    : await execute(childTool, { ...worker, provider: 'local-test', model: 'child-model' });
  assert(!spawn.isError, `${childTool} should execute: ${resultText(spawn)}`);
  const childId = legacy
    ? ctx.agentTeams.listMembers(secretary).find(member => member.name === spawn.value.member.target)?.id
    : await ctx.subagents.resolveName(secretary, spawn.value.name, signal);
  const child = ctx.agents.get(childId);
  assert(child, 'Delegation must create a live Agent');
  assert.equal(child.session.header.parentSession, secretary.id);
  assert.notEqual(child.session.header.isSeeded, true, 'Delegation must use fresh context');
  assert.equal(ctx.agentPresets.composedPreset(child.ctx), 'execution');
  assert((await toolNames(ctx, child, signal)).has(shell));
  const address = legacy ? { target: worker.name } : { agent: worker.name };
  for (let n = 1; n <= 3; n += 1) {
    const result = await execute('send_message', { ...address, message: `Local follow-up ${n}` });
    assert(!result.isError, `send_message ${n} should execute: ${resultText(result)}`);
    if (n < 3) assert.doesNotMatch(resultText(result), /\[提醒\]/);
    else assert.match(resultText(result), /\[提醒\].*「worker」的第 3 条/);
  }
  resumeModel();
  await child.whenIdle();
  assert(child.session.snapshotEvents().some(event => event.type === 'assistant/message'
    && event.data.message.content.some(block => block.type === 'text' && block.text === 'Local integration response')),
  'The real child loop must consume the deterministic local adapter response');
  await waitForSettlement(ctx, secretary, childId, signal);
  await secretary.whenIdle();

  const after = await assemblePrompt(ctx, secretary, signal);
  assert.deepEqual(after.tools.find(tool => tool.name === 'send_message'),
    prompt.tools.find(tool => tool.name === 'send_message'),
    'Follow-up counts must not change the cached tool schema');

  if (legacy) {
    const resumeSubagent = pauseModel();
    const spawnedSubagent = await execute('subagent', {
      description: worker.description,
      prompt: worker.prompt,
      provider: 'local-test',
      model: 'child-model',
    });
    assert(!spawnedSubagent.isError, `subagent should execute: ${resultText(spawnedSubagent)}`);
    const subagent = ctx.agents.get(spawnedSubagent.value.subagentId);
    assert(subagent, 'Legacy subagent tool must create a live Agent');
    assert.equal(ctx.agentPresets.composedPreset(subagent.ctx), 'execution');
    resumeSubagent();
    await waitForSettlement(ctx, secretary, subagent.id, signal);
    await secretary.whenIdle();
  }
  t.diagnostic(`${version}: both presets active; real prompt assembly, tool admission, native dispatch, 4/5 polling boundary, subagent model guard (missing route + parent route denied), fresh execution child on an explicit route, 3rd-send reminder, stable schema, and parent settlement verified`);
});
