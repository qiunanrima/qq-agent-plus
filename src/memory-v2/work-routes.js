import { object, fail } from './work-common.js';

// Registered on the console's existing authenticated router. Approval decisions
// still pass through its live CLI queue; this route only requests that decision.
export function registerWorkRoutes({ route, context, confirm, audit, memory }) {
  route('POST', '/api/memory-v2/work/records', body => {
    object(body, ['scopeId', 'actorId']);
    const ctx = context(body);
    return { work: memory.work?.list(ctx) || { tasks: [], runs: [], steps: [], approvals: [], projects: [], prospectives: [] } };
  });
  route('POST', '/api/memory-v2/work/operate', async (body, request) => {
    object(body, ['scopeId', 'actorId', 'action', 'input', 'confirm']);
    const ctx = context(body);
    if (!['inspect', 'project.get', 'project.resources', 'task.result'].includes(body.action)) confirm(body);
    if (!memory.work) fail('DISABLED');
    const result = await memory.work.operate(ctx, body.action, body.input);
    audit('work-change', ctx, request);
    return { result };
  });
  route('POST', '/api/memory-v2/work/forget/plan', (body, request) => {
    object(body, ['scopeId', 'actorId', 'roots', 'confirm']); confirm(body);
    const ctx = context(body);
    if (!memory.work || !Array.isArray(body.roots) || body.roots.some(root => !['project', 'task', 'prospective'].includes(root.type))) fail('INVALID_INPUT');
    const plan = memory.work.planForget(ctx, body.roots);
    memory.invalidate(ctx); audit('work-forget-plan', ctx, request); return { plan };
  });
  for (const action of ['commit', 'cancel']) route('POST', `/api/memory-v2/work/forget/${action}`, (body, request) => {
    object(body, ['scopeId', 'actorId', 'planId', 'epoch', 'taskAction', 'minimal', 'confirm']); confirm(body);
    const ctx = context(body);
    if (!memory.work) fail('DISABLED');
    const plan = { planId: body.planId, epoch: body.epoch };
    if (action === 'commit' && !['cancel', 'keep_minimal'].includes(body.taskAction)) fail('TASK_CHOICE_REQUIRED');
    const result = action === 'commit' ? memory.work.commitForget(ctx, plan, { taskAction: body.taskAction, minimal: body.minimal })
      : memory.work.cancelForget(ctx, plan);
    memory.invalidate(ctx); audit(`work-forget-${action}`, ctx, request); return result;
  });
}
