import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { registerSubagentTools } from './subagent-tools.js';

export const name = 'secretary-policy';
export const inject = ['profileContext', 'systemPrompt', 'tools', 'secretaryHostSubagents'];

const allowedTools = new Set([
  'spawn_teammate', 'send_message', 'list_agents', 'interrupt_agent',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
  'create_goal', 'get_goal', 'update_goal',
  'start_followup_session', 'skill',
  'subagent', 'subagent_send', 'subagent_list', 'subagent_interrupt',
]);

/** Polling tools throttled per turn; waiting without new information just burns the turn. */
const pollingTools = new Set(['list_agents', 'team_task_list', 'team_task_get']);
const pollingLimit = 4;
const sendReminderFrom = 3;

const pollingDenial = '本回合对团队名册与任务板的查询已达上限，且没有新信息。'
  + '队友完成或子代理结算时宿主会自动唤醒你的下一个回合；请给用户发一句进度说明并结束本轮——这是本模式的正常收尾，不是放弃任务。';

const sendDescriptionSuffix = '注意：每次 send_message 都在同一队友会话里追加一轮，历史不会重置、只增不减；'
  + '跨任务线请新开队友或改用一次性 subagent，并附一份简短背景摘要。';

const spawnDescriptionSuffix = '新队友是 fresh 上下文，需要自包含背景；一个队友只承接一条任务线。';

const waitPolicy = `本模式覆盖团队规范中 "The Lead must wait for required teammates" 一句：你不需要也不应该等待队友。
队友发消息或结束时，宿主会自动唤醒你的下一个回合（即使你已经结束本轮），你会收到它的结算通知与最后一条文本。wait_agent 只返回"是否发生了团队变化"，不返回任何队友内容，不能用来等结果；因此本模式下不提供该工具。
派发后的正确姿势是二选一：① 推进不依赖该结果的协调事项；② 给用户发一句进度说明并结束本轮——这是本模式的正常收尾，不是放弃任务。
子代理同理：它结束时会自动把最后一条文本作为结算通知送回来，不需要你等待或轮询。`;

function eventsOf(session) {
  try {
    const events = session.snapshotEvents();
    return Array.isArray(events) ? events : [];
  } catch {
    return [];
  }
}

function parseArguments(raw) {
  if (raw !== null && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * Count calls of the named tools after the latest turn boundary.
 * `turn/start` is the authoritative boundary; a user message is the fallback
 * for logs whose turn marker is absent, so the counter cannot leak across turns.
 */
function countCallsThisTurn(session, names) {
  const events = eventsOf(session);
  let from = -1;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const type = events[index]?.type;
    if (type === 'turn/start') {
      from = index;
      break;
    }
    if (from === -1 && type === 'user/message') from = index;
  }
  let count = 0;
  for (let index = from + 1; index < events.length; index += 1) {
    const event = events[index];
    if (event?.type !== 'tool/call') continue;
    if (names.has(event.data?.name)) count += 1;
  }
  return count;
}

/** Count earlier send_message calls addressed to one target, excluding the current call. */
function countSendsTo(session, target, excludeCallId) {
  let count = 0;
  for (const event of eventsOf(session)) {
    if (event?.type !== 'tool/call') continue;
    if (event.data?.name !== 'send_message') continue;
    if (excludeCallId !== undefined && event.data?.callId === excludeCallId) continue;
    const args = parseArguments(event.data?.arguments);
    if (args?.target === target) count += 1;
  }
  return count;
}

/** Static description additions only: dynamic counters must never enter the cached prompt prefix. */
function withDescription(tool) {
  if (tool.name === 'send_message') return { ...tool, description: `${tool.description} ${sendDescriptionSuffix}` };
  if (tool.name === 'spawn_teammate') return { ...tool, description: `${tool.description} ${spawnDescriptionSuffix}` };
  return tool;
}

/** Append a reuse reminder to the send_message result once one teammate is being reused heavily. */
function withSendReminder(tool) {
  if (tool.name !== 'send_message') return tool;
  const inner = tool.finalizeContent;
  return {
    ...tool,
    finalizeContent(exec, result) {
      let content;
      try {
        content = inner === undefined ? result.content : inner(exec, result) ?? result.content;
      } catch {
        content = result.content;
      }
      try {
        const target = exec.arguments?.target;
        if (typeof target !== 'string' || exec.agent === undefined) return content;
        const nth = countSendsTo(exec.agent.session, target, exec.callId) + 1;
        if (nth < sendReminderFrom) return content;
        return [...content, {
          type: 'text',
          text: `[提醒] 这是本会话发给「${target}」的第 ${nth} 条追加消息。同一队友的上下文只增不减，`
            + '若这是新的任务线或新的交付物，请新开队友或改用一次性 subagent，并附 10 行以内背景摘要。',
        }];
      } catch {
        return content;
      }
    },
  };
}

function decorate(tool) {
  return withSendReminder(withDescription(tool));
}

export async function apply(ctx) {
  const resolve = createRequire(ctx.profileContext.installAnchor).resolve;
  const nativeModule = pathToFileURL(resolve('@deepseek-ai/dsh-tool-executor-native'));
  const { NativeToolExecutor } = await import(nativeModule.href);
  const executor = new NativeToolExecutor(ctx);

  ctx.tools.setExecutor({
    describe(tools) {
      return executor.describe(tools.filter(tool => allowedTools.has(tool.name)).map(decorate));
    },
    execute(input) {
      return executor.execute({
        ...input,
        toolSet: {
          dispose() {},
          view(scope) {
            const allowed = new Map();
            if (scope !== input.agent) return allowed;
            for (const name of allowedTools) {
              const tool = ctx.tools.executable(name, scope, input.toolSet);
              if (tool) allowed.set(name, decorate(tool));
            }
            return allowed;
          },
        },
      });
    },
  });

  registerSubagentTools(ctx, ctx.secretaryHostSubagents?.runtime);

  ctx.tools.guard(({ name, arguments: args, agent }) => {
    if (!allowedTools.has(name)) return '秘书只能调用团队协作、子代理、Goal、会话交接和技能工具。';
    if (name === 'spawn_teammate' && args?.context === 'fork') return '执行队友必须使用 fresh 上下文。请在委派消息中提供所需背景。';
    if (pollingTools.has(name) && agent !== undefined) {
      let used = 0;
      try {
        used = countCallsThisTurn(agent.session, pollingTools);
      } catch {
        used = 0;
      }
      if (used >= pollingLimit) return pollingDenial;
    }
    return undefined;
  });

  ctx.systemPrompt.section({
    name: 'secretary:wait-policy',
    order: 700,
    text: waitPolicy,
  });
}
