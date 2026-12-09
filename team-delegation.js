import { hasUnifiedSubagents } from './host-subagents.js';

export const name = 'secretary-team-delegation';
export const inject = ['agentPresets', 'secretaryHostSubagents'];

export function apply(ctx) {
  const { runtime } = ctx.secretaryHostSubagents;

  if (hasUnifiedSubagents(runtime)) {
    // The built-in Team service shares the host runtime's subagent tree.
    ctx.provide('subagents', runtime);
    return;
  }

  async function startActivation(spec) {
    const { parent } = spec.request;
    if (ctx.agentPresets.composedPreset(parent.ctx) !== 'secretary') {
      return runtime.startActivation(spec);
    }

    const provider = runtime.getProvider(spec.provider);
    if (!provider?.capabilities.agentPreset || provider.inheritsParentContext) {
      throw new Error('执行队友必须使用支持独立预设的 fresh 后端。');
    }

    spec.signal.throwIfAborted();
    return runtime.startActivation({
      ...spec,
      request: {
        ...spec.request,
        agentPreset: 'execution',
      },
    });
  }

  ctx.provide('subagents', new Proxy({}, {
    get(_target, key) {
      if (key === 'startActivation') return startActivation;
      // Team continuation also calls a symbol-keyed method on the host runtime.
      const value = Reflect.get(runtime, key);
      return typeof value === 'function' ? value.bind(runtime) : value;
    },
  }));
}
