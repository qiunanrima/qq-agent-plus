import { requestCliApproval } from '../antigravity-cli/approvals.js';
import { normalizeWorkConfig } from './work-config.js';
import { normalizeMaintenanceConfig } from './maintenance-config.js';
import { providerUsage, resourceBucket, textTokenCap } from './maintenance-budget.js';
import { MemoryV2Work } from './work.js';
import { digest, fail, id, integer, object, parsed, sync, text } from './work-common.js';

// Preserve every final field in the existing queue's preview. Its log-oriented
// JSON redactor treats ordinary business keys as credentials; entry pairs avoid
// that ambiguity after the work validator has checked fields and string values.
const approvalData = value => Array.isArray(value) ? value.map(approvalData)
  : value && typeof value === 'object' ? Object.entries(value).map(([name, item]) => [name, approvalData(item)]) : value;

function mailTool(memory) {
  return { risk: 'L0', version: '1', deterministic: true, description: 'Read only the delegated owner mailbox',
    parameters: { type: 'object', properties: { excludeAds: { type: 'boolean' } }, additionalProperties: false },
    validate: args => {
      object(args, ['excludeAds']);
      if (args.excludeAds !== undefined && typeof args.excludeAds !== 'boolean') fail('INVALID_INPUT');
      return args;
    },
    validateRule: rule => { object(rule, ['excludeAds']); if (typeof rule.excludeAds !== 'boolean') fail('INVALID_INPUT'); return rule; },
    applyRules: (args, rules) => ({ ...args, excludeAds: rules.at(-1).excludeAds }),
    resolve: ({ ownerId }) => ({ ownerId, resource: `mail:${ownerId}`, revision: '1', action: 'mail.read', private: true }),
    execute: async ({ ownerId, context, args, beforeCall, signal }) => {
      beforeCall();
      const messages = await memory.readMail({ ownerId, readOnly: true, signal });
      beforeCall();
      if (!Array.isArray(messages) || messages.some(message => !message || !['string', 'number'].includes(typeof message.id)
        || !String(message.id).trim() || message.summary !== undefined && typeof message.summary !== 'string')) fail('INVALID_TOOL_RESULT');
      const rules = memory.store.retrieve(context, { factKey: 'mail.advertisements', conditionKey: 'mail_summary', subjectId: context.actorId, mode: 'tool' });
      const excludeAds = args.excludeAds === undefined ? rules.some(rule => rule.content === 'ignore_advertisements') : args.excludeAds;
      const items = messages.filter(message => !excludeAds || message.category !== 'advertisement').slice(0, 20)
        .map(message => ({ id: text(String(message.id), 160), summary: text(String(message.summary || '').slice(0, 600), 600, true) }));
      return { receipt: { id: id(), summary: `${items.length} messages read`, artifacts: [] }, data: { source: 'external_mail_data', items } };
    } };
}

// The host supplies trusted identity, live channel policy and existing adapters.
// No timer is owned here: the existing reminder tick drains the durable queue.
export class MemoryV2WorkHost extends MemoryV2Work {
  constructor(memory, { adapters = {}, complete = null, descriptor = () => ({}) } = {}) {
    const settings = () => normalizeWorkConfig(memory.config().memoryV2?.work);
    const slots = new Map();
    super({ store: memory.store, now: memory.now, journalDir: memory.journalDir + '-work',
      scheduler: memory.reminders, effects: memory.effects, sender: memory.sender,
      enabled: () => memory.active && !memory.stopped && memory.config().memoryV2?.enabled === true && settings().enabled,
      features: settings, maxRunMs: () => settings().maxRunMs,
      budget: memory.resources?.ledger,
      recordOperation: tier => memory.resources?.operation(tier),
      budgetBucket: ({ tier }) => {
        const request = descriptor(), cap = normalizeMaintenanceConfig(memory.config().memoryV2?.maintenance).dailyCaps[tier];
        return { ...resourceBucket(request), tokens: tier === 'executor' ? 16000 : 2000,
          cap: textTokenCap(request, cap) };
      },
      complete: complete ? async request => {
        const bucket = descriptor(request);
        const result = await complete(request);
        const usage = providerUsage(result);
        return { message: result.message || result.choices?.[0]?.message,
          usage: usage ? { ...usage, ...resourceBucket({ ...bucket, ...result,
            provider: result.provider || result.usage?.provider || bucket.provider,
            model: result.model || result.usage?.model || bucket.model }) } : null };
      } : null,
      authorize: adapters.authorize || memory.authorize,
      verifyOwner: adapters.verifyOwner || (({ context, ownerId }) => ownerId === context.actorId
        && ownerId === String(memory.config().admin?.ownerUin || '')),
      canRun: adapters.canRun || (() => true), tools: { ...(memory.readMail ? { 'mail.read': mailTool(memory) } : {}), ...adapters.tools },
      resolveResource: adapters.resolveResource, resolveEvent: adapters.resolveEvent,
      releaseSlot: ({ context, taskId }) => {
        const handle = slots.get(taskId);
        try { if (handle) memory.topicRouter().completeTask(context, handle); }
        finally { slots.delete(taskId); }
      } });
    this.memory = memory; this.settings = settings; this.slots = slots;
    this.requestApproval = adapters.requestApproval || requestCliApproval;
    this.pendingApprovals = new Map();
  }
  initialize() {
    super.initialize();
    // No ordinary read from the previous host can still finish after startup.
    this.tx(() => this.triggers.recoverMailSummaryRules());
  }
  status() {
    const initialized = this.exists();
    return { ...this.settings(), active: this.active, initialized,
      schemaVersion: initialized ? this.db.prepare('SELECT version FROM work_meta').get().version : null,
      pending: initialized ? this.db.prepare("SELECT count(*) AS n FROM work_runs WHERE status='pending'").get().n : 0,
      needsReconcile: initialized ? this.db.prepare("SELECT count(*) AS n FROM work_steps WHERE status='needs_reconcile'").get().n : 0 };
  }
  actors(scopeId) {
    if (!this.exists()) return [];
    return this.db.prepare(`SELECT caller_id AS actor_id FROM work_tasks WHERE scope_id=?
      UNION SELECT owner_id FROM work_projects WHERE scope_id=? UNION SELECT owner_id FROM work_prospectives WHERE scope_id=?`)
      .all(scopeId, scopeId, scopeId).map(row => row.actor_id);
  }
  dispatchTurn(turn, args) {
    turn.guard();
    object(args, ['title', 'mode', 'steps', 'allowedTools', 'objective', 'projectId', 'schedule', 'delivery']);
    if (args.delivery !== undefined && !['here', 'private'].includes(args.delivery)) fail('INVALID_INPUT');
    const sourceId = turn.topicRoute?.sourceId;
    if (!sourceId) fail('SOURCE_REQUIRED');
    const { delivery = 'here', ...request } = args;
    const destination = delivery === 'private' ? this.store.context({ botId: turn.ctx.botId, kind: 'private',
      peerId: turn.ctx.actorId, actorId: turn.ctx.actorId }).scopeId : turn.ctx.scopeId;
    const task = this.dispatchTask(turn.ctx, { ...request, sourceId, ownerId: turn.ctx.actorId, deliveryScope: destination });
    if (!task.schedule_spec && !this.slots.has(task.task_id)) {
      try { this.slots.set(task.task_id, this.memory.topicRouter().interrupt(turn.ctx, { taskKey: task.task_id, route: turn.topicRoute })); }
      catch { /* A committed task remains queued when the topic workbench is full. */ }
    }
    return { taskId: task.task_id, status: task.status, accepted: true };
  }
  toolDefs(turn) {
    const names = [...this.tools.keys()];
    return [{ name: 'dispatch_task', feature: 'memoryV2',
      description: '将当前请求可靠入队。简单查询直接执行；复杂任务使用隔离上下文。入队仅表示已接收，完成以核验回执为准。私人结果选 private，参数不接受身份或任意投递范围。',
      parameters: { type: 'object', additionalProperties: false, properties: {
        title: { type: 'string', maxLength: 200 }, mode: { type: 'string', enum: ['direct', 'isolated'] },
        delivery: { type: 'string', enum: ['here', 'private'] }, objective: { type: 'string', maxLength: 2000 },
        allowedTools: { type: 'array', maxItems: 16, items: { type: 'string', enum: names } },
        steps: { type: 'array', maxItems: 16, items: { type: 'object', additionalProperties: false, properties: {
          key: { type: 'string' }, tool: { type: 'string', enum: names }, args: { type: 'object' }
        }, required: ['key', 'tool', 'args'] } }
      }, required: ['title', 'mode'] }, execute: async (_ctx, args) => ({ content: JSON.stringify(this.dispatchTurn(turn, args)) }) }];
  }
  observeTopic(ctx, route, event) {
    if (!route.sourceId || !route.slotId || ['ambiguous', 'paused', 'noise', 'reference'].includes(route.reason)
      || this.settings().triggersEnabled === false) return [];
    const content = String(event.content || '').normalize('NFKC').toLocaleLowerCase();
    const fires = [];
    for (const pm of this.triggers.candidates(ctx, 'topic')) {
      const topic = parsed(pm.trigger_spec).topic;
      if (!content.includes(topic)) continue;
      fires.push(...this.triggers.topic(ctx, { sourceId: route.sourceId, topic, entered: true, quoted: false }));
    }
    return fires;
  }
  mailSummaryRules(turn, args) {
    turn.guard();
    const ctx = turn.ctx, scope = this.assert(ctx), generation = this.generation;
    const task = { owner_id: ctx.actorId, delivery_scope: ctx.scopeId };
    const key = `mail-summary:${id()}`;
    // Ordinary reads use the same validation, final resource authorization and
    // receipt settlement as executor steps. A rule never grants a permission.
    const { finalArgs, spec } = this.tx(() => {
      this.resolve(ctx, task, { key, tool: 'mail.read', args });
      const finalArgs = this.triggers.applyToolRules(ctx, 'mail.read', key, args);
      return { finalArgs, spec: this.resolve(ctx, task, { key, tool: 'mail.read', args: finalArgs }) };
    });
    const guard = () => {
      turn.guard();
      const current = this.assert(ctx);
      if (this.generation !== generation || current.epoch !== scope.epoch) fail('STALE_EPOCH');
      if (sync(this.canRun({ context: ctx, task })) !== true) fail('DENIED');
      if (digest(this.resolve(ctx, task, { key, tool: 'mail.read', args: finalArgs })) !== digest(spec)) fail('APPROVAL_MISMATCH');
    };
    return { args: finalArgs, guard, fail: () => this.tx(() => this.triggers.failMailSummaryRules(ctx, key)), settle: () => {
      guard();
      this.tx(() => this.triggers.settleToolRules(ctx, 'mail.read', key, id()));
    } };
  }
  observeEvent(ctx, input) {
    object(input, ['eventId']);
    // Management clients provide only a stable ID. The adapter supplies and
    // verifies every event field; fires and runs are committed before returning.
    return { fires: this.triggers.event(ctx, input.eventId).map(fire => ({
      fireId: fire.fire_id, runId: fire.run_id, status: fire.status
    })) };
  }
  async approve(ctx, input) {
    object(input, ['runId', 'stepKey', 'fingerprint', 'timeoutMs']);
    const timeoutMs = input.timeoutMs === undefined ? 60000 : integer(input.timeoutMs, 60000);
    const key = digest([ctx.scopeId, ctx.actorId, input.runId, input.stepKey]);
    if (this.pendingApprovals.has(key)) fail('APPROVAL_PENDING');
    const check = () => {
      this.assert(ctx);
      const step = this.db.prepare('SELECT * FROM work_steps WHERE run_id=? AND step_key=?').get(input.runId, input.stepKey);
      const run = step && this.db.prepare('SELECT * FROM work_runs WHERE run_id=?').get(step.run_id);
      const task = run && this.task(ctx, run.task_id);
      if (!step || !task || run.status !== 'waiting_user' || step.fingerprint !== input.fingerprint
        || step.risk !== 'L2' || task.owner_id !== ctx.actorId) fail('APPROVAL_MISMATCH');
      this.checkEpochs(ctx, task, run);
      this.owner(ctx, task.owner_id, parsed(step.spec).resource);
      const current = this.resolve(ctx, task, { key: step.step_key, tool: step.tool, args: parsed(step.spec).args });
      if (digest(current) !== digest(parsed(step.spec)) || this.stepFingerprint(task, run.run_id, current) !== step.fingerprint
        || sync(this.canRun({ context: ctx, task })) !== true) fail('APPROVAL_MISMATCH');
      return step;
    };
    const step = check();
    const expiresAt = this.now() + Math.max(1, timeoutMs);
    this.pendingApprovals.set(key, true);
    try {
      const task = this.task(ctx, this.db.prepare('SELECT task_id FROM work_runs WHERE run_id=?').get(step.run_id).task_id);
      const approved = await this.requestApproval({ category: 'native', chatKey: this.chatKey(ctx.scopeId), runId: step.run_id,
        tool: step.tool, args: { fingerprint: step.fingerprint, owner: task.owner_id, caller: task.caller_id,
          origin: this.chatKey(task.scope_id), destination: this.chatKey(task.delivery_scope),
          finalAction: approvalData(parsed(step.spec)) },
        timeoutMs, signal: this.controller.signal, allowed: () => { check(); return true; } });
      if (approved !== true || this.now() >= expiresAt) return { approved: false };
      check();
      return { approved: true, ...this.approveStep(ctx, { runId: step.run_id, stepKey: step.step_key, fingerprint: step.fingerprint, expiresAt }) };
    } finally { this.pendingApprovals.delete(key); }
  }
  run(ctx, runId, options = {}) {
    // Reissue an opaque completion handle from verified local evidence after a
    // restart. Persisted/model-supplied slot IDs never authorize slot mutation.
    const run = this.db.prepare('SELECT task_id,status FROM work_runs WHERE run_id=?').get(runId);
    if (run && ['pending', 'running'].includes(run.status) && !this.slots.has(run.task_id)) {
      try {
        const task = this.task(ctx, run.task_id);
        if (task.source_id && !task.schedule_spec) {
          const source = this.source(ctx, task.source_id);
          const router = this.memory.topicRouter();
          const route = router.routeTurn(ctx, { platformId: source.platform_id, content: source.content, occurredAt: source.occurred_at });
          this.slots.set(task.task_id, router.interrupt(ctx, { taskKey: task.task_id, route }));
        }
      } catch { /* Execution guards still reject unavailable or deleted sources. */ }
    }
    return super.run(ctx, runId, options);
  }
  tick(botId) {
    if (!botId || !this.sync()) return;
    this.recoverSchedules(botId);
    const pending = this.db.prepare(`SELECT r.run_id,t.* FROM work_runs r JOIN work_tasks t USING(task_id)
      JOIN scopes s USING(scope_id) WHERE s.bot_id=? AND s.frozen=0 AND t.scheduler_id IS NULL
      AND r.status IN ('pending','running','dispatching_external') AND t.status NOT IN ('canceled','failed','expired','completed')
      ORDER BY r.created_at LIMIT 4`).all(botId);
    for (const task of pending) {
      if (this.inFlight.has(task.run_id)) continue;
      try {
        const ctx = this.contextFor(task);
        if (sync(this.canRun({ context: ctx, task })) !== true) continue;
        void this.run(ctx, task.run_id).catch(() => {});
      } catch { /* Keep unavailable or frozen work queued. */ }
    }
  }
  linkedPlan(ctx, memoryId) {
    if (!this.exists()) return null;
    this.assert(ctx, { inspect: true, allowFrozen: true });
    const plan = this.db.prepare("SELECT * FROM work_forget_plans WHERE scope_id=? AND actor_id=? AND linked_memory_id IS ? AND status='pending'")
      .get(ctx.scopeId, ctx.actorId, memoryId);
    if (!plan) return null;
    const tasks = parsed(plan.targets).filter(target => target.type === 'task').map(target => {
      const task = this.task(ctx, target.id, { inspect: true, allowFrozen: true });
      return { taskId: task.task_id, schedulerId: task.scheduler_id,
        needsReconcile: Boolean(this.db.prepare("SELECT 1 FROM work_runs WHERE task_id=? AND status='needs_reconcile'").get(task.task_id)) };
    });
    return { planId: plan.plan_id, epoch: plan.epoch, memoryId: plan.linked_memory_id,
      sourceEpoch: plan.linked_epoch, tasks, targetCount: parsed(plan.targets).length };
  }
  linkedMemoryId(ctx) {
    if (!this.exists()) return null;
    this.assert(ctx, { inspect: true, allowFrozen: true });
    return this.db.prepare("SELECT linked_memory_id FROM work_forget_plans WHERE scope_id=? AND actor_id=? AND status='pending'")
      .get(ctx.scopeId, ctx.actorId)?.linked_memory_id || null;
  }
  planLinkedForget(ctx, plan) {
    if (!this.exists()) return null;
    this.assert(ctx, { inspect: true, allowFrozen: true });
    const previous = this.linkedPlan(ctx, plan.memoryId);
    if (previous) {
      this.db.prepare('UPDATE work_forget_plans SET linked_epoch=? WHERE plan_id=?').run(plan.epoch, previous.planId);
      return this.linkedPlan(ctx, plan.memoryId);
    }
    const roots = plan.targets.filter(target => ['event', 'memory'].includes(target.type));
    if (!this.closure(ctx.scopeId, roots).some(target => ['task', 'project', 'prospective'].includes(target.type))) return null;
    const workPlan = this.planForget(ctx, roots);
    this.db.prepare('UPDATE work_forget_plans SET linked_memory_id=?,linked_epoch=? WHERE plan_id=?').run(plan.memoryId, plan.epoch, workPlan.planId);
    return this.linkedPlan(ctx, plan.memoryId);
  }
  commitLinkedForget(ctx, memoryId, complete, options = {}) {
    const plan = this.linkedPlan(ctx, memoryId);
    if (!plan) return complete();
    let result;
    const work = this.commitForget(ctx, plan, { ...options, complete: () => { result = complete(); } });
    return { ...result, work };
  }
  cancelLinkedForget(ctx, memoryId) {
    const plan = this.linkedPlan(ctx, memoryId);
    if (plan) return this.cancelForget(ctx, plan);
  }
  operate(ctx, action, input = {}) {
    const projects = { create: 'create', revise: 'revise', decide: 'decide', item: 'item', resource: 'resource' };
    if (action.startsWith('project.') && Object.hasOwn(projects, action.slice(8))) return this.projects[projects[action.slice(8)]](ctx, input);
    switch (action) {
      case 'inspect': object(input, []); return this.list(ctx);
      case 'project.get': object(input, ['projectId', 'history']); return this.projects.get(ctx, input.projectId, { history: input.history === true });
      case 'project.resources': object(input, ['projectId']); return this.projects.loadResources(ctx, input.projectId);
      case 'task.dispatch': return this.dispatchTask(ctx, input);
      case 'task.run': object(input, ['runId']); return this.run(ctx, input.runId);
      case 'task.cancel': object(input, ['taskId']); return this.cancelTask(ctx, input.taskId);
      case 'task.result': object(input, ['runId']); return this.result(ctx, input.runId);
      case 'task.approve': return this.approve(ctx, input);
      case 'task.reconcile': object(input, ['stepId', 'outcome', 'receipt']); return this.reconcileStep(ctx, input);
      case 'prospective.create': return this.triggers.create(ctx, input);
      case 'prospective.status': object(input, ['pmId', 'expectedRevision', 'status']); return this.triggers.setStatus(ctx, input);
      case 'event.observe': return this.observeEvent(ctx, input);
      default: fail('INVALID_INPUT');
    }
  }
}
