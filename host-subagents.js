export const name = 'secretary-host-subagents';
export const inject = ['subagents'];

export function apply(ctx) {
  ctx.provide('secretaryHostSubagents', { runtime: ctx.subagents });
}
