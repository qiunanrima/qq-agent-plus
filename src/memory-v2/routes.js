import { memoryError } from './store.js';
import { registerWorkRoutes } from './work-routes.js';

// The host router authenticates every route. These identity selectors belong to
// the console administrator; model tools never accept scope or actor overrides.
export function registerMemoryV2Routes(router, { json, readBody, memory, auditWrite }) {
  const route = (method, pathname, action) => router.add(method, pathname, async (req, res) => {
    try {
      const body = method === 'GET' ? {} : await readBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw memoryError('INVALID_INPUT');
      return json(res, 200, { ok: true, ...await action(body, req) });
    } catch (error) {
      const code = /^[A-Z_]+$/u.test(error.code || '') ? error.code : 'STORAGE_UNAVAILABLE';
      return json(res, error.httpStatus || 503, { ok: false, error: code, code });
    }
  });
  const context = body => memory.scopeContext(body);
  const confirm = body => { if (body.confirm !== true) throw memoryError('CONFIRMATION_REQUIRED'); };
  const audit = (action, ctx, req) => auditWrite(`memory-v2.${action}`, ctx.scopeId, { req, ok: true });
  registerWorkRoutes({ route, context, confirm, audit, memory });

  route('GET', '/api/memory-v2/status', () => memory.status());
  route('GET', '/api/memory-v2/scopes', () => ({ scopes: memory.scopes() }));
  route('POST', '/api/memory-v2/records', body => memory.records(context(body)));
  route('POST', '/api/memory-v2/simulate', body => {
    const ctx = context(body);
    if (!['current', 'explicit', 'history', 'automatic'].includes(body.mode)) throw memoryError('INVALID_INPUT');
    return { memories: memory.store.retrieve(ctx, { query: String(body.query || ''), mode: body.mode }) };
  });
  route('POST', '/api/memory-v2/source', body => ({ sources: memory.sources(context(body), body.memoryId) }));
  route('POST', '/api/memory-v2/pin', (body, req) => {
    confirm(body); const ctx = context(body);
    const pin = memory.store.pin(ctx, String(body.memoryId || ''), { expectedRevision: body.revision });
    memory.invalidate(ctx); audit('pin', ctx, req); return { pin };
  });
  route('POST', '/api/memory-v2/unpin', (body, req) => {
    confirm(body); const ctx = context(body);
    memory.store.unpin(ctx, String(body.pinId || ''));
    memory.invalidate(ctx); audit('unpin', ctx, req); return {};
  });
  route('POST', '/api/memory-v2/mention-policy', (body, req) => {
    confirm(body); const ctx = context(body);
    memory.store.setMentionPolicy(ctx, String(body.memoryId || ''), body.policy, body.revision);
    memory.invalidate(ctx); audit('mention-policy', ctx, req); return {};
  });
  route('POST', '/api/memory-v2/no-store', (body, req) => {
    confirm(body); const ctx = context(body);
    if (typeof body.enabled !== 'boolean') throw memoryError('INVALID_INPUT');
    memory.store.setNoStore(ctx, '*', body.enabled);
    memory.invalidate(ctx); audit('no-store', ctx, req); return {};
  });
  route('POST', '/api/memory-v2/forget/plan', (body, req) => {
    confirm(body); const ctx = context(body);
    const plan = memory.planForget(ctx, String(body.memoryId || ''));
    audit('forget-plan', ctx, req);
    return { plan: { memoryId: plan.memoryId, epoch: plan.epoch, targetCount: plan.targets.length, reminders: plan.reminders,
      ...(plan.work ? { work: plan.work } : {}) } };
  });
  route('POST', '/api/memory-v2/forget/commit', (body, req) => {
    confirm(body); const ctx = context(body);
    const plan = memory.recoverForgetPlan(ctx, body.memoryId, body.epoch);
    if (!plan || plan.memoryId !== body.memoryId || plan.epoch !== body.epoch) throw memoryError('CONFLICT');
    const result = memory.commitForget(ctx, plan, body.taskAction, body.minimal);
    audit('forget-commit', ctx, req); return result;
  });
  route('POST', '/api/memory-v2/forget/cancel', (body, req) => {
    confirm(body); const ctx = context(body);
    memory.cancelForget(ctx, body.epoch);
    memory.invalidate(ctx); audit('forget-cancel', ctx, req); return {};
  });
  route('POST', '/api/memory-v2/reminders/cancel', (body, req) => {
    confirm(body); const ctx = context(body);
    const result = memory.cancelReminder(ctx, String(body.schedulerId || ''));
    audit('reminder-cancel', ctx, req); return result;
  });
  route('POST', '/api/memory-v2/reminders/reconcile', (body, req) => {
    confirm(body); const ctx = context(body);
    const result = memory.reconcileReminder(ctx, String(body.schedulerId || ''), body.outcome);
    audit('reminder-reconcile', ctx, req); return result;
  });
  route('POST', '/api/memory-v2/evolution/records', (body, req) => {
    const ctx = context(body);
    return { ...memory.evolution.operate(req, ctx, 'inspect'), sources: memory.evolution.sourceList(req, ctx) };
  });
  route('POST', '/api/memory-v2/evolution/source', (body, req) => {
    const ctx = context(body);
    return { source: memory.evolution.sourceDetails(req, ctx, body.source) };
  });
  route('POST', '/api/memory-v2/evolution/operate', (body, req) => {
    confirm(body);
    if (Object.keys(body).some(key => !['scopeId', 'actorId', 'action', 'input', 'confirm'].includes(key))) throw memoryError('INVALID_INPUT');
    const ctx = context(body);
    const result = memory.evolution.operate(req, ctx, body.action, body.input);
    audit('evolution-change', ctx, req); return { result };
  });
  route('POST', '/api/memory-v2/evolution/forget/plan', (body, req) => {
    confirm(body); const ctx = context(body);
    const plan = memory.evolution.planSourceForget(req, ctx, body.sources);
    audit('evolution-forget-plan', ctx, req); return { plan };
  });
  for (const action of ['commit', 'cancel']) route('POST', `/api/memory-v2/evolution/forget/${action}`, (body, req) => {
    confirm(body); const ctx = context(body);
    const result = memory.evolution.finishSourceForget(req, ctx, { planId: body.planId, cancel: action === 'cancel' });
    audit(`evolution-forget-${action}`, ctx, req); return result;
  });
}
