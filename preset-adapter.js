import { hasUnifiedSubagents } from './host-subagents.js';

export default class SecretaryPreset {
  static inject = ['agentPresets', 'secretaryHostSubagents'];

  // Same Loader marker as dsh-agent-preset. Child expressions belong to their own plugins.
  static [Symbol.for('cordis.group')] = true;

  constructor(ctx, config) {
    this.ctx = ctx;
    this.config = config;
  }

  async *[Symbol.for('cordis.init')]() {
    const { agentPresets, secretaryHostSubagents } = this.ctx;
    const { delegationInstructions, plugins, ...preset } = this.config;
    const unified = hasUnifiedSubagents(secretaryHostSubagents.runtime);
    const instructions = unified ? delegationInstructions.unified : delegationInstructions.legacy;
    const selectedPlugins = plugins
      .filter(plugin => unified || plugin.id !== 'tool-subagent-control')
      .map(plugin => plugin.id === 'persona' ? {
        ...plugin,
        config: {
          ...plugin.config,
          prefix: `${plugin.config.prefix.trimEnd()}\n\n${instructions.trimEnd()}\n`,
        },
      } : plugin);

    yield await agentPresets.register({ ...preset, plugins: selectedPlugins });
  }
}
