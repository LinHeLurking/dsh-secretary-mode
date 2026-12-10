/**
 * Hard guard against silent model inheritance on secretary delegations.
 *
 * With no route arguments the built-in subagent tool falls back to pure
 * inheritance of the parent session model, so every execution child would
 * burn the main session's model quota. The secretary preset therefore mounts
 * its tool-subagent with `modelSelection: true` and this guard rejects, in
 * the secretary preset scope only:
 *
 *   1. calls missing `provider` or `model` — no silent fallback, the route
 *      must be chosen explicitly per the workspace AGENTS.md three-tier rule;
 *   2. calls whose route equals the parent session's current model.
 *
 * The guard never picks a route itself: the denial text only cites the
 * AGENTS.md tiers, and out-of-allowlist choices are already rejected by the
 * host's own model-selection policy. The parent route is read synchronously
 * from `agent.session.requestHeader()?.config`, whose shape is identical on
 * DSH 0.2.2-rc.1 and 0.2.2-rc.5 (verified against both releases' type
 * definitions), so no per-version branching is needed.
 */

/** The three dispatch tiers from the workspace AGENTS.md, with full model IDs. */
const ROUTE_GUIDE = '按工作区 AGENTS.md 的三档策略选择：'
  + '简单有界任务用 provider "internal-pool" + model "group/pool-deepseek-v4-flash"'
  + '（完整模型 ID internal-pool/group/pool-deepseek-v4-flash）；'
  + '默认用 provider "magpie-responses" + model "codex/gpt-6.2-sol"'
  + '（完整模型 ID magpie-responses/codex/gpt-6.2-sol）；'
  + '难题用 provider "magpie-responses" + model "codex/gpt-6.2-astra"'
  + '（完整模型 ID magpie-responses/codex/gpt-6.2-astra）。';

/**
 * Pure check of one `subagent` call against the parent route.
 * @param args - parsed tool arguments (a string when the model sent invalid JSON).
 * @param parentRoute - `{ provider, model }` of the calling session, when known.
 * @returns denial reason, or undefined when the call may proceed.
 */
export function checkSubagentModelCall(args, parentRoute) {
  const route = args !== null && typeof args === 'object' ? args : {};
  const provider = typeof route.provider === 'string' && route.provider.trim() !== '' ? route.provider : undefined;
  const model = typeof route.model === 'string' && route.model.trim() !== '' ? route.model : undefined;
  if (provider === undefined || model === undefined) {
    const missing = [provider === undefined ? 'provider' : '', model === undefined ? 'model' : '']
      .filter(field => field !== '')
      .join(' 与 ');
    return `拒绝派单：subagent 调用缺少 ${missing}。秘书模式禁止子代理静默继承主会话模型`
      + `（漏传参一律拒绝，不做兜底），派单必须显式指定 provider 与 model。${ROUTE_GUIDE}`;
  }
  if (parentRoute !== undefined && provider === parentRoute.provider && model === parentRoute.model) {
    return `拒绝派单：子代理模型不得与主会话模型相同（${provider}/${model}），`
      + `否则执行子代理会吃掉主会话模型配额；请改选其他档位。${ROUTE_GUIDE}`;
  }
  return undefined;
}

/**
 * Read the calling session's current route, tolerating sessions that have not
 * issued a first request yet (no header event folded so far) and hosts whose
 * session surface differs; the missing-parameter check above does not depend
 * on this, so a readable failure only skips the same-route comparison.
 * @param agent - calling Agent from the guard invocation.
 * @returns `{ provider, model }`, or undefined when unavailable.
 */
export function parentRouteOf(agent) {
  try {
    const config = agent?.session?.requestHeader?.()?.config;
    if (typeof config?.provider === 'string' && typeof config?.model === 'string') {
      return { provider: config.provider, model: config.model };
    }
  } catch {
    // Fall through: an unreadable parent route must not block explicit selection.
  }
  return undefined;
}

/**
 * Register the guard in the calling scope (the secretary preset scope, so
 * standard-mode sessions are untouched). Other tools pass through unchecked.
 * @param ctx - context owning the registration.
 * @param toolName - subagent tool name to intercept.
 * @returns the guard disposer from `ctx.tools.guard`.
 */
export function registerSubagentModelGuard(ctx, toolName = 'subagent') {
  return ctx.tools.guard(({ name, arguments: args, agent }) => {
    if (name !== toolName) return undefined;
    return checkSubagentModelCall(args, agent === undefined ? undefined : parentRouteOf(agent));
  });
}
