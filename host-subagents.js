export const name = 'secretary-host-subagents';
export const inject = ['subagents'];

export function hasUnifiedSubagents(runtime) {
  return typeof runtime.resolveName === 'function';
}

export function apply(ctx) {
  ctx.provide('secretaryHostSubagents', { runtime: ctx.subagents });
}
