import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { hasUnifiedSubagents } from './host-subagents.js';
import { registerSubagentModelGuard } from './subagent-model-guard.js';
import { registerSubagentTools } from './subagent-tools.js';

export const name = 'secretary-policy';
export const inject = ['profileContext', 'systemPrompt', 'tools', 'secretaryHostSubagents'];

const modernAllowedTools = [
  'subagent', 'send_message', 'list_agents', 'interrupt_agent',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
  'create_goal', 'get_goal', 'update_goal',
  'start_followup_session', 'skill',
];
const legacyTools = ['spawn_teammate', 'subagent_send', 'subagent_list', 'subagent_interrupt'];

/** Polling tools throttled per turn; waiting without new information just burns the turn. */
const pollingTools = new Set(['list_agents', 'team_task_list', 'team_task_get']);
const pollingLimit = 4;
const sendReminderFrom = 3;

/** Session-level create_goal budget: unattended goal rounds once manufactured work to look busy. */
const goalBudget = 2;

const pollingDenial = '本回合对团队名册与任务板的查询已达上限，且没有新信息。'
  + '队友完成或子代理结算时宿主会自动唤醒你的下一个回合；请给用户发一句进度说明并结束本轮——这是本模式的正常收尾，不是放弃任务。';

const goalBudgetDenial = '本会话创建的 Goal 已达上限（2 个，含已被清除的）。'
  + '普通任务请用团队任务板跟进，Goal 只用于用户明确要求的长期跟进或离场托管。'
  + '确需新的长期目标时，向用户说明情况，由用户自行通过 /goal 命令创建。';

const sendDescriptionSuffix = '注意：每次 send_message 都在同一队友会话里追加一轮，历史不会重置、只增不减；'
  + '跨任务线请新开队友或改用一次性 subagent，并附一份简短背景摘要。';

const spawnDescriptionSuffix = '新队友是 fresh 上下文，需要自包含背景；一个队友只承接一条任务线。';

const waitPolicy = `本模式允许在队友执行期间先结束本轮。队友发消息或结算时，宿主会唤醒你的下一轮，并在结算时送回队友最后一条文本。
派发后，先推进不依赖结果的协调事项。需要等待结果时，向用户汇报当前进度后结束本轮，收到消息再继续。`;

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

/** Count calls after the latest turn boundary, falling back to the latest user message. */
function countCallsThisTurn(session, names, excludeCallId) {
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
    if (excludeCallId !== undefined && event.data?.callId === excludeCallId) continue;
    if (names.has(event.data?.name)) count += 1;
  }
  return count;
}

/** Count earlier send_message calls addressed to one target, excluding this call. */
function countSendsTo(session, target, excludeCallId) {
  let count = 0;
  for (const event of eventsOf(session)) {
    if (event?.type !== 'tool/call' || event.data?.name !== 'send_message') continue;
    if (excludeCallId !== undefined && event.data?.callId === excludeCallId) continue;
    const args = parseArguments(event.data?.arguments);
    if (args?.target === target || args?.agent === target || args?.agent_id === target) count += 1;
  }
  return count;
}

/** Count create_goal calls across the whole session; cleared goals still count toward the budget. */
function countGoalCreates(session, excludeCallId) {
  let count = 0;
  for (const event of eventsOf(session)) {
    if (event?.type !== 'tool/call' || event.data?.name !== 'create_goal') continue;
    if (excludeCallId !== undefined && event.data?.callId === excludeCallId) continue;
    count += 1;
  }
  return count;
}

/** Static description additions only: dynamic counters must never enter the cached prompt prefix. */
function withDescription(tool, modern) {
  if (tool.name === 'send_message') return { ...tool, description: `${tool.description} ${sendDescriptionSuffix}` };
  if ((modern && tool.name === 'subagent') || (!modern && tool.name === 'spawn_teammate')) {
    return { ...tool, description: `${tool.description} ${spawnDescriptionSuffix}` };
  }
  return tool;
}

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
        const target = exec.arguments?.target ?? exec.arguments?.agent ?? exec.arguments?.agent_id;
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

function decorate(tool, modern) {
  return withSendReminder(withDescription(tool, modern));
}

export async function apply(ctx) {
  const { runtime } = ctx.secretaryHostSubagents;
  const modern = hasUnifiedSubagents(runtime);
  const allowedTools = new Set(modern ? modernAllowedTools : [...modernAllowedTools, ...legacyTools]);
  const resolve = createRequire(ctx.profileContext.installAnchor).resolve;
  const nativeModule = pathToFileURL(resolve('@deepseek-ai/dsh-tool-executor-native'));
  const { NativeToolExecutor } = await import(nativeModule.href);
  const executor = new NativeToolExecutor(ctx);

  ctx.tools.setExecutor({
    describe(tools) {
      return executor.describe(tools.filter(tool => allowedTools.has(tool.name)).map(tool => decorate(tool, modern)));
    },
    execute(input) {
      return executor.execute({
        ...input,
        toolSet: {
          dispose() {},
          view(scope) {
            const visible = new Map();
            if (scope !== input.agent) return visible;
            for (const name of allowedTools) {
              // Preserve the host's per-step admission (including Team mode).
              const tool = ctx.tools.executable(name, scope, input.toolSet);
              if (tool) visible.set(name, decorate(tool, modern));
            }
            return visible;
          },
        },
      });
    },
  });

  if (!modern) registerSubagentTools(ctx, runtime);

  ctx.tools.guard(({ name, arguments: args, agent, callId }) => {
    if (!allowedTools.has(name)) return '秘书只能调用团队协作、子代理、Goal、会话交接和技能工具。';
    if (!modern && name === 'spawn_teammate' && args?.context === 'fork') return '执行队友必须使用 fresh 上下文。请在委派消息中提供所需背景。';
    if (name === 'create_goal' && agent !== undefined) {
      let used = 0;
      try {
        used = countGoalCreates(agent.session, callId);
      } catch {
        used = 0;
      }
      if (used >= goalBudget) return goalBudgetDenial;
    }
    if (pollingTools.has(name) && agent !== undefined) {
      let used = 0;
      try {
        used = countCallsThisTurn(agent.session, pollingTools, callId);
      } catch {
        used = 0;
      }
      if (used >= pollingLimit) return pollingDenial;
    }
    return undefined;
  });

  // Secretary-scope only: explicit per-call route, never the parent session model.
  registerSubagentModelGuard(ctx);

  ctx.systemPrompt.section({
    name: 'secretary:wait-policy',
    order: 700,
    text: modern ? waitPolicy : `旧版 Team 规范要求最终答复前等待队友。等待期间可以先结束当前回合，等结果回传后再给出最终答复。\n${waitPolicy}`,
  });
}
