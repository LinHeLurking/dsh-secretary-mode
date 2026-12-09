/**
 * Secretary-only continuation tools for one-shot subagents.
 *
 * The host's own `tool-subagent-control` registers `list_agents`,
 * `send_message` and `interrupt_agent`; all three names collide with the Agent
 * Team tools, so the Team profile layer disables that plugin and it can never
 * coexist with the Team surface. These three renamed tools borrow the same
 * subagent primitives (`sendMessage` / `interrupt` / `listChildren`) so the
 * secretary can steer a running child or resume a settled one, without
 * registering any colliding name.
 */

const emptyParameters = {
  type: 'object',
  properties: {},
  required: [],
  additionalProperties: false,
};

const textRender = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];

function statusOf(ctx, id) {
  try {
    return ctx.get('agents')?.get(id)?.status ?? 'inactive';
  } catch {
    return 'unknown';
  }
}

/**
 * Register the renamed subagent continuation tools in the calling scope.
 * @param ctx - context owning the registrations (the secretary preset scope).
 * @param runtime - root `subagents` service used to reach one-shot children.
 */
export function registerSubagentTools(ctx, runtime) {
  if (runtime === undefined || typeof runtime.sendMessage !== 'function') return;

  ctx.tools.register({
    name: 'subagent_list',
    description: 'List the one-shot subagents you started in this session, with their ids, labels, mode and current status. Finished subagents stay listed; use subagent_send with the id to resume one.',
    parameters: emptyParameters,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          children: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                label: { type: 'string' },
                mode: { type: 'string' },
                status: { type: 'string' },
              },
              required: ['id', 'status'],
            },
          },
        },
        required: ['children'],
      },
      render: textRender,
    },
    async execute(_args, exec) {
      const agent = exec.agent;
      if (!agent) throw new Error('subagent_list 只能在会话内调用。');
      const entries = await runtime.listChildren(agent.session.id, exec.signal);
      const children = (entries ?? []).map(entry => ({
        id: entry.id,
        ...(typeof entry.label === 'string' ? { label: entry.label } : {}),
        ...(typeof entry.mode === 'string' ? { mode: entry.mode } : {}),
        status: statusOf(ctx, entry.id),
      }));
      return { children };
    },
  });

  ctx.tools.register({
    name: 'subagent_send',
    description: 'Send one message to a one-shot subagent you started, addressed by its child session id. A running child receives it at its next step (steer); a settled child is cold-resumed with its own history and continues the conversation. Delivery is confirmed; the answer arrives later as a settlement notice that starts your next turn.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        subagent_id: { type: 'string', description: 'Child session id returned by subagent or listed by subagent_list.' },
        message: { type: 'string', description: 'Self-contained message for the child.' },
      },
      required: ['subagent_id', 'message'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { delivered: { type: 'boolean' } },
        required: ['delivered'],
      },
      render: textRender,
    },
    async execute(args, exec) {
      const agent = exec.agent;
      if (!agent) throw new Error('subagent_send 只能在会话内调用。');
      const id = args?.subagent_id;
      const message = args?.message;
      if (typeof id !== 'string' || !id.trim()) throw new Error('subagent_id 必须是非空字符串。');
      if (typeof message !== 'string' || !message.trim()) throw new Error('message 必须是非空字符串。');
      await runtime.sendMessage(agent, id.trim(), [{ type: 'text', text: message }], { signal: exec.signal });
      return { delivered: true };
    },
  });

  ctx.tools.register({
    name: 'subagent_interrupt',
    description: 'Ask a running subagent to stop its current work. Returns immediately; an already settled child is a no-op (use subagent_send to resume it later). Work it started deeper keeps running.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        subagent_id: { type: 'string', description: 'Child session id returned by subagent or listed by subagent_list.' },
      },
      required: ['subagent_id'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { accepted: { type: 'boolean' } },
        required: ['accepted'],
      },
      render: textRender,
    },
    execute(args, exec) {
      const agent = exec.agent;
      if (!agent) throw new Error('subagent_interrupt 只能在会话内调用。');
      const id = args?.subagent_id;
      if (typeof id !== 'string' || !id.trim()) throw new Error('subagent_id 必须是非空字符串。');
      runtime.interrupt(id.trim(), { kind: 'ancestor', agent });
      return Promise.resolve({ accepted: true });
    },
  });
}
