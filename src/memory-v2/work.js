import fs from 'node:fs';
import path from 'node:path';
import { ForgetJournal } from './forget-journal.js';
import { ResourceLedger } from './resource-ledger.js';
import { WORK_SCHEMA, WORK_SCHEMA_VERSION } from './work-schema.js';
import { WorkProjects } from './work-projects.js';
import { WorkTriggers, normalizeSchedule } from './work-triggers.js';
import { WorkExecutor } from './work-executor.js';
import { digest, fail, id, identifier, integer, json, object, parsed, receipt, sync, terminal, text } from './work-common.js';

// P2's only writer. Contexts, permissions, resource ownership, tool adapters and
// approval decisions come from the host, never from model-supplied identity.
// No timer or due-time scan: the existing ReminderStore owns time selection.
export class MemoryV2Work {
  constructor({ store, enabled = () => true, scheduler = null, effects = null, sender = null,
    authorize = () => false, verifyOwner = () => false, tools = {}, complete = null,
    resolveResource = null, resolveEvent = null, verifyDelivery = () => false,
    budget = null, budgetBucket = () => null, deletionJournal = null, journalDir = null,
    releaseSlot = () => {}, recordOperation = () => {}, canRun = () => true, features = () => ({}), maxRunMs = () => 120000,
    now = store?.now || Date.now } = {}) {
    if (!store?.db || typeof enabled !== 'function') fail('ADAPTER_REQUIRED');
    Object.assign(this, { store, db: store.db, enabled, scheduler, effects, sender, authorize, verifyOwner,
      complete, resolveResource, resolveEvent, verifyDelivery, budget, budgetBucket, journalDir, releaseSlot, recordOperation, canRun, features, maxRunMs, now });
    this.tools = new Map(Object.entries(tools));
    this.journal = deletionJournal; this.ownsJournal = false;
    this.ready = false; this.active = false; this.generation = 0; this.controller = null; this.stopped = false;
    this.inFlight = new Map(); this.projects = new WorkProjects(this); this.triggers = new WorkTriggers(this);
    this.executor = new WorkExecutor(this);
    // Delivery uses the same permission and effect checks as every other tool.
    this.tools.set('work.notify', { risk: 'L1', version: '1', deterministic: true,
      validate: args => { object(args, ['text']); return { text: text(args.text, 200) }; },
      resolve: ({ context, ownerId, destination }) => ({ ownerId, resource: `qq:${destination}`, action: 'message.send', private: context.kind === 'private', revision: '1' }),
      execute: async ({ args, destination, beforeCall, signal }) => {
        if (!this.sender) fail('DELIVERY_ADAPTER_UNAVAILABLE');
        const scope = this.db.prepare('SELECT kind,peer_id FROM scopes WHERE scope_id=?').get(destination);
        if (!scope) fail('DENIED');
        const result = await this.sender.sendTextBatch(`${scope.kind}:${scope.peer_id}`, [args.text], {
          signal, privateContext: true, beforeSend: beforeCall
        });
        const messages = result?.sent;
        if (!Array.isArray(messages) || !messages.length || result.failed?.length
          || messages.some(message => !message.messageId)) fail('DELIVERY_UNKNOWN');
        return { receipt: { id: String(messages[0].messageId), summary: 'Reminder delivered', artifacts: [] } };
      } });
  }

  tx(fn) { return this.store.transaction(fn); }
  exists() { return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_meta'").get()); }
  sync() {
    if (this.stopped) return false;
    const active = sync(this.enabled()) === true;
    if (active !== this.active) {
      this.active = active; this.generation++;
      this.controller?.abort(); this.controller = active ? new AbortController() : null;
    }
    if (active && !this.ready) this.initialize();
    return active;
  }
  initialize() {
    if (!this.exists()) {
      let name = '';
      if (!this.journal) {
        if (!this.journalDir) fail('DELETION_JOURNAL_REQUIRED');
        fs.mkdirSync(this.journalDir, { recursive: true, mode: 0o700 });
        name = `${id()}.sqlite`;
        this.journal = ForgetJournal.create(path.join(this.journalDir, name)); this.ownsJournal = true;
      }
      this.tx(() => {
        this.db.exec(WORK_SCHEMA);
        this.db.prepare('INSERT INTO work_meta VALUES(1,?,?,?)').run(WORK_SCHEMA_VERSION, name, identifier(this.journal.id));
      });
    }
    const meta = this.db.prepare('SELECT * FROM work_meta WHERE singleton=1').get();
    if (meta?.version !== WORK_SCHEMA_VERSION) fail('NEWER_SCHEMA');
    if (!this.journal) {
      if (!this.journalDir || !/^[a-f0-9-]{36}\.sqlite$/u.test(meta.journal_name)) fail('DELETION_JOURNAL_REQUIRED');
      this.journal = ForgetJournal.open(path.join(this.journalDir, meta.journal_name), meta.journal_id); this.ownsJournal = true;
    }
    if (this.journal.id !== meta.journal_id) fail('DELETION_JOURNAL_MISMATCH');
    // Replay before any project read, lease claim or scheduler recovery.
    this.journal.replayInto(this.db, (_db, entry) => {
      this.erase(entry.scope, this.closure(entry.scope, [{ type: entry.kind, id: entry.target }]), 'replay');
      return true;
    });
    this.budget ||= new ResourceLedger(this.db);
    this.ready = true;
  }
  stop() { this.stopped = true; this.active = false; this.generation++; this.controller?.abort(); }
  close() { this.stop(); if (this.ownsJournal) { this.journal?.close(); this.journal = null; this.ownsJournal = false; } }
  async drain() { await Promise.allSettled([...this.inFlight.values()]); }
  assert(ctx, { inspect = false, allowFrozen = false } = {}) {
    if (inspect) {
      if (!this.ready) {
        if (!this.exists()) return null;
        this.initialize();
      }
    } else if (!this.sync()) fail('DISABLED');
    this.store.assertContext(ctx, { allowFrozen });
    this.db.prepare('INSERT OR IGNORE INTO work_scopes(scope_id) VALUES(?)').run(ctx.scopeId);
    const scope = this.db.prepare('SELECT * FROM work_scopes WHERE scope_id=?').get(ctx.scopeId);
    if (!allowFrozen && scope.frozen) fail('SCOPE_FROZEN');
    return scope;
  }
  feature(name) { if (sync(this.features())[`${name}Enabled`] === false) fail('MODULE_DISABLED'); }
  source(ctx, sourceId, { allowFrozen = false, inspect = false } = {}) {
    this.assert(ctx, { allowFrozen, inspect });
    const source = this.db.prepare('SELECT * FROM raw_events WHERE event_id=? AND scope_id=? AND actor_id=? AND kind=\'user\'')
      .get(identifier(sourceId), ctx.scopeId, ctx.actorId);
    if (!source || this.deleted(ctx.scopeId, 'event', sourceId)) fail('DELETED_SOURCE');
    if (!this.store.canStore(ctx, source.content)) fail('NO_STORE');
    return source;
  }
  deleted(scopeId, type, targetId) {
    return Boolean(this.db.prepare('SELECT 1 FROM work_tombstones WHERE scope_id=? AND type=? AND target_id=?').get(scopeId, type, targetId));
  }
  link(ctx, childType, childId, parentType, parentId) {
    if (this.deleted(ctx.scopeId, parentType, parentId)) fail('DELETED_SOURCE');
    this.db.prepare('INSERT OR IGNORE INTO work_links VALUES(?,?,?,?,?)').run(childType, childId, parentType, parentId, ctx.scopeId);
  }
  owner(ctx, ownerId, resource) {
    if (sync(this.verifyOwner({ context: ctx, ownerId, resource })) !== true) fail('OWNER_UNVERIFIED');
  }
  permission(ctx, { ownerId, destination, resource, action, risk, args, phase = 'call' }) {
    this.store.assertContext(ctx);
    const target = this.db.prepare('SELECT * FROM scopes WHERE scope_id=? AND bot_id=? AND frozen=0').get(destination, ctx.botId);
    if (!target) fail('DENIED');
    let allowed;
    try { allowed = sync(this.authorize({ context: ctx, ownerId, callerId: ctx.actorId, origin: ctx.scopeId,
      destination, resource, action, risk, parameters: args, phase })); }
    catch { fail('PERMISSION_UNAVAILABLE'); }
    if (allowed !== true) fail('DENIED');
    return target;
  }
  definition(name) {
    const tool = this.tools.get(name);
    if (!tool || !['L0', 'L1', 'L2'].includes(tool.risk) || typeof tool.validate !== 'function'
      || typeof tool.resolve !== 'function' || typeof tool.execute !== 'function') fail('TOOL_UNAVAILABLE');
    return tool;
  }
  validateSteps(steps, mode) {
    if (!Array.isArray(steps) || steps.length > 16 || (!steps.length && mode === 'direct')) fail('INVALID_INPUT');
    const keys = new Set();
    return steps.map(step => {
      object(step, ['key', 'tool', 'args']);
      const key = identifier(step.key), name = identifier(step.tool);
      if (keys.has(key)) fail('INVALID_INPUT'); keys.add(key);
      const tool = this.definition(name);
      const args = sync(tool.validate(structuredClone(step.args)));
      json(args);
      return { key, tool: name, args };
    });
  }
  dispatchTask(ctx, input, { requestSuffix = '', defer = false, schedule: bridgeSchedule = true } = {}) {
    this.assert(ctx);
    object(input, ['sourceId', 'title', 'mode', 'steps', 'allowedTools', 'objective', 'deliveryScope', 'ownerId', 'projectId', 'schedule', 'slotId']);
    const mode = input.mode || 'direct';
    if (!['direct', 'isolated'].includes(mode)) fail('INVALID_INPUT');
    if (mode === 'isolated') this.feature('executor');
    const ownerId = identifier(input.ownerId || ctx.actorId), destination = identifier(input.deliveryScope || ctx.scopeId);
    const steps = this.validateSteps(input.steps || [], mode);
    const allowedTools = mode === 'isolated' ? (input.allowedTools || steps.map(step => step.tool)) : [];
    if (!Array.isArray(allowedTools) || !allowedTools.length && mode === 'isolated' || allowedTools.length > 16) fail('INVALID_INPUT');
    for (const name of allowedTools) this.definition(identifier(name));
    const title = text(input.title, 200), objective = text(input.objective || title, 2000);
    const schedule = input.schedule ? normalizeSchedule(input.schedule, this.now(), { allowPast: true }) : null;
    const payload = { steps, allowedTools: [...new Set(allowedTools)], objective,
      ...(input.slotId ? { slotId: identifier(input.slotId) } : {}) };
    if (!this.store.canStore(ctx, json({ title, payload }))) fail('NO_STORE');
    const source = this.source(ctx, input.sourceId);
    const requestKey = digest([ctx.botId, ctx.scopeId, ctx.actorId, source.event_id, requestSuffix]);
    const saved = this.tx(() => {
      this.assert(ctx);
      const existing = this.db.prepare('SELECT * FROM work_tasks WHERE request_key=?').get(requestKey);
      if (existing) {
        if (existing.payload !== json(payload) || existing.delivery_scope !== destination || existing.owner_id !== ownerId
          || existing.mode !== mode || existing.title !== title || existing.project_id !== (input.projectId || null)
          || existing.schedule_spec !== (schedule ? json(schedule) : null)) fail('CONFLICT');
        return { ...existing, duplicate: true };
      }
      if (schedule && schedule.at <= this.now()) fail('INVALID_TIME');
      if (input.projectId) this.projects.get(ctx, identifier(input.projectId));
      // Validate every known final action before accepting the queue entry.
      for (const step of steps) this.resolve(ctx, { owner_id: ownerId, delivery_scope: destination }, step);
      if (!steps.length) {
        this.owner(ctx, ownerId, 'isolated-task');
        this.permission(ctx, { ownerId, destination, resource: 'isolated-task', action: 'task.dispatch', risk: 'L1', args: {} });
      }
      const taskId = id();
      this.db.prepare(`INSERT INTO work_tasks(task_id,request_key,scope_id,owner_id,caller_id,delivery_scope,title,mode,payload,status,
        timezone,schedule_spec,next_run_at,project_id,source_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?,?)`)
        .run(taskId, requestKey, ctx.scopeId, ownerId, ctx.actorId, destination, title, mode, json(payload),
          schedule?.timezone || null, schedule ? json(schedule) : null, schedule?.at || null, input.projectId || null, source.event_id, this.now());
      this.link(ctx, 'task', taskId, 'event', source.event_id);
      if (input.projectId) this.link(ctx, 'task', taskId, 'project', input.projectId);
      if (!schedule && !defer) this.enqueueRun(ctx, taskId, source.event_id);
      return this.task(ctx, taskId);
    });
    // A durable scheduling outbox is already committed. A failed bridge leaves
    // it pending for host recovery; acknowledgement never pretends it ran.
    if (schedule && bridgeSchedule) this.schedule(ctx, saved);
    return this.task(ctx, saved.task_id);
  }
  task(ctx, taskId, { allowFrozen = false, inspect = false } = {}) {
    this.assert(ctx, { allowFrozen, inspect });
    const task = this.db.prepare('SELECT * FROM work_tasks WHERE task_id=? AND scope_id=? AND caller_id=?')
      .get(identifier(taskId), ctx.scopeId, ctx.actorId);
    if (!task) fail('DENIED');
    return { ...task };
  }
  contextFor(task) {
    const scope = this.db.prepare('SELECT * FROM scopes WHERE scope_id=?').get(task.scope_id);
    if (!scope) fail('DENIED');
    return this.store.context({ botId: scope.bot_id, kind: scope.kind, peerId: scope.peer_id, actorId: task.caller_id });
  }
  enqueueRun(ctx, taskId, occurrenceKey) {
    const scope = this.assert(ctx), task = this.task(ctx, taskId);
    if (terminal(task.status) || task.status === 'paused_by_forget') fail('CANCELED');
    const destination = this.db.prepare('SELECT cache_epoch,frozen FROM scopes WHERE scope_id=?').get(task.delivery_scope);
    if (!destination || destination.frozen) fail('SCOPE_FROZEN');
    this.db.prepare(`INSERT OR IGNORE INTO work_runs(run_id,task_id,occurrence_key,status,expected_epoch,source_epoch,delivery_epoch,created_at)
      VALUES(?,?,?,'pending',?,?,?,?)`).run(id(), taskId, identifier(occurrenceKey), scope.epoch,
        this.store.ticket(ctx).epoch, destination.cache_epoch, this.now());
    return { ...this.db.prepare('SELECT * FROM work_runs WHERE task_id=? AND occurrence_key=?').get(taskId, occurrenceKey) };
  }
  resolve(ctx, task, step) {
    const tool = this.definition(step.tool);
    const args = sync(tool.validate(structuredClone(step.args)));
    json(args);
    const resource = sync(tool.resolve({ context: ctx, ownerId: task.owner_id, args: structuredClone(args), destination: task.delivery_scope }));
    object(resource, ['ownerId', 'resource', 'action', 'private', 'revision']);
    if (resource.ownerId !== task.owner_id || typeof resource.private !== 'boolean') fail('OWNER_UNVERIFIED');
    this.owner(ctx, task.owner_id, identifier(resource.resource));
    const target = this.permission(ctx, { ownerId: task.owner_id, destination: task.delivery_scope,
      resource: identifier(resource.resource), action: identifier(resource.action), risk: tool.risk, args });
    this.permission(ctx, { ownerId: task.owner_id, destination: task.delivery_scope,
      resource: resource.resource, action: resource.action, risk: tool.risk, args, phase: 'delivery' });
    if (resource.private && (target.kind !== 'private' || target.peer_id !== task.owner_id)) fail('PRIVATE_DELIVERY_REQUIRED');
    return { key: step.key, tool: step.tool, version: identifier(tool.version), risk: tool.risk,
      resource: resource.resource, action: resource.action, resourceRevision: identifier(resource.revision), args };
  }
  stepFingerprint(task, runId, spec) {
    return digest({ taskId: task.task_id, runId, step: spec,
      owner: task.owner_id, caller: task.caller_id, origin: task.scope_id, destination: task.delivery_scope });
  }
  claim(ctx, runId, workerId, leaseMs = 30000) {
    this.recoverRuns(ctx);
    return this.tx(() => {
      this.assert(ctx);
      const run = this.db.prepare('SELECT * FROM work_runs WHERE run_id=?').get(identifier(runId));
      if (!run) fail('DENIED');
      const task = this.task(ctx, run.task_id);
      // A disabled optional executor must not claim a lease or spend attempts.
      // Deterministic direct work and existing reminders remain independent.
      if (task.mode === 'isolated') this.feature('executor');
      if (!['pending', 'running', 'dispatching_external'].includes(run.status) || terminal(task.status)) return null;
      this.checkEpochs(ctx, task, run);
      const uncertain = this.db.prepare("SELECT 1 FROM work_steps WHERE run_id=? AND status IN ('dispatching_external','needs_reconcile')").get(runId);
      if (uncertain) {
        if (run.lease_expires_at <= this.now() || run.status === 'needs_reconcile') {
          this.db.prepare("UPDATE work_steps SET status='needs_reconcile' WHERE run_id=? AND status='dispatching_external'").run(runId);
          this.db.prepare("UPDATE work_runs SET status='needs_reconcile',lease_epoch=lease_epoch+1 WHERE run_id=?").run(runId);
        }
        return null;
      }
      const changed = this.db.prepare(`UPDATE work_runs SET status='running',lease_owner=?,lease_epoch=lease_epoch+1,
        lease_expires_at=?,attempt_count=attempt_count+1 WHERE run_id=? AND attempt_count<max_attempts
        AND (status='pending' OR (status='running' AND lease_expires_at<=?))`)
        .run(identifier(workerId), this.now() + Math.max(100, integer(leaseMs, 300000)), runId, this.now());
      if (!changed.changes) return null;
      this.db.prepare("UPDATE work_tasks SET status='running' WHERE task_id=?").run(task.task_id);
      return { ...this.db.prepare('SELECT * FROM work_runs WHERE run_id=?').get(runId), generation: this.generation };
    });
  }
  checkEpochs(ctx, task, run) {
    const scope = this.assert(ctx);
    const delivery = this.db.prepare('SELECT cache_epoch,frozen FROM scopes WHERE scope_id=?').get(task.delivery_scope);
    if (scope.epoch !== run.expected_epoch || this.store.ticket(ctx).epoch !== run.source_epoch
      || delivery?.frozen || delivery?.cache_epoch !== run.delivery_epoch) fail('STALE_EPOCH');
    if (terminal(task.status) || task.status === 'paused_by_forget') fail('CANCELED');
    if (task.scheduler_id) {
      const item = this.scheduler?.items.find(item => item.id === task.scheduler_id);
      if (!item || ['canceled', 'expired'].includes(item.status) || item.occurrenceId !== run.occurrence_key) fail('CANCELED');
    }
    this.triggers.assertTask(ctx, task.task_id, run.run_id);
    if (task.source_id) this.source(ctx, task.source_id);
    else if (this.store.noStorePolicy(ctx).includes('*')) fail('NO_STORE');
  }
  lease(ctx, claimed) {
    if (!this.sync() || claimed.generation !== this.generation) fail('DISABLED');
    if (claimed.signal?.aborted) fail('EXECUTION_ABORTED');
    const run = this.db.prepare('SELECT * FROM work_runs WHERE run_id=?').get(claimed.run_id);
    const task = run && this.task(ctx, run.task_id);
    if (claimed.isCurrentIdentity && sync(claimed.isCurrentIdentity(ctx)) !== true) fail('DENIED');
    if (!run || run.lease_epoch !== claimed.lease_epoch || run.lease_owner !== claimed.lease_owner
      || run.lease_expires_at <= this.now() || !['running', 'dispatching_external'].includes(run.status)) fail('STALE_LEASE');
    this.checkEpochs(ctx, task, run);
    if (sync(this.canRun({ context: ctx, task })) !== true) fail('DENIED');
    if (task.mode === 'isolated') this.feature('executor');
    return { run, task };
  }
  renew(ctx, claimed, leaseMs = 30000) {
    return this.tx(() => {
      this.lease(ctx, claimed);
      this.db.prepare('UPDATE work_runs SET lease_expires_at=? WHERE run_id=?').run(this.now() + Math.max(100, integer(leaseMs, 300000)), claimed.run_id);
    });
  }
  prepareStep(ctx, claimed, step) {
    return this.tx(() => {
      const { task } = this.lease(ctx, claimed);
      const normalized = this.validateSteps([step], 'direct')[0];
      normalized.args = this.triggers.applyToolRules(ctx, normalized.tool, `${claimed.run_id}:${normalized.key}`, normalized.args);
      // Rules may alter arguments, never the owner, permission, or final target.
      const spec = this.resolve(ctx, task, normalized);
      const fingerprint = this.stepFingerprint(task, claimed.run_id, spec);
      let saved = this.db.prepare('SELECT * FROM work_steps WHERE run_id=? AND step_key=?').get(claimed.run_id, spec.key);
      if (saved && saved.fingerprint !== fingerprint) fail('APPROVAL_MISMATCH');
      if (!saved) {
        const stepId = id(), idemKey = digest([claimed.run_id, spec.key]);
        this.db.prepare(`INSERT INTO work_steps(step_id,run_id,step_key,idem_key,tool,risk,fingerprint,spec,status)
          VALUES(?,?,?,?,?,?,?,?,'pending')`).run(stepId, claimed.run_id, spec.key, idemKey, spec.tool, spec.risk, fingerprint, json(spec));
        saved = this.db.prepare('SELECT * FROM work_steps WHERE step_id=?').get(stepId);
      }
      return { ...saved };
    });
  }
  approveStep(ctx, { runId, stepKey, fingerprint, expiresAt }) {
    this.assert(ctx);
    return this.tx(() => {
      const step = this.db.prepare('SELECT * FROM work_steps WHERE run_id=? AND step_key=?').get(identifier(runId), identifier(stepKey));
      const run = step && this.db.prepare('SELECT * FROM work_runs WHERE run_id=?').get(runId);
      const task = run && this.task(ctx, run.task_id);
      if (!step || !task || step.risk !== 'L2' || !['pending', 'failed'].includes(step.status)
        || step.fingerprint !== identifier(fingerprint) || !['waiting_user', 'pending'].includes(run.status)) fail('APPROVAL_MISMATCH');
      if (ctx.actorId !== task.owner_id) fail('DENIED');
      this.owner(ctx, task.owner_id, parsed(step.spec).resource);
      this.checkEpochs(ctx, task, run);
      const saved = parsed(step.spec), current = this.resolve(ctx, task, { key: step.step_key, tool: step.tool, args: saved.args });
      if (digest(current) !== digest(saved) || this.stepFingerprint(task, runId, current) !== step.fingerprint) fail('APPROVAL_MISMATCH');
      const until = integer(expiresAt);
      if (until <= this.now() || until > this.now() + 3600000) fail('INVALID_TIME');
      const token = id();
      this.db.prepare("UPDATE work_approvals SET status='revoked' WHERE step_id=? AND status='pending'").run(step.step_id);
      this.db.prepare("INSERT INTO work_approvals VALUES(?,?,?,?,'pending',?,NULL)").run(token, step.step_id, ctx.actorId, fingerprint, until);
      this.db.prepare("UPDATE work_runs SET status='pending' WHERE run_id=?").run(runId);
      this.db.prepare("UPDATE work_tasks SET status='pending' WHERE task_id=?").run(task.task_id);
      return { tokenId: token, fingerprint, expiresAt: until };
    });
  }
  startStep(ctx, claimed, stepId, reservationId = null) {
    return this.tx(() => {
      const { task } = this.lease(ctx, claimed);
      const step = this.db.prepare('SELECT * FROM work_steps WHERE step_id=? AND run_id=?').get(stepId, claimed.run_id);
      if (!step || !['pending', 'failed'].includes(step.status)) fail('CONFLICT');
      const saved = parsed(step.spec), current = this.resolve(ctx, task, { key: step.step_key, tool: step.tool, args: saved.args });
      if (digest(current) !== digest(saved) || this.stepFingerprint(task, claimed.run_id, current) !== step.fingerprint) fail('APPROVAL_MISMATCH');
      if (step.risk === 'L2') {
        const approval = this.db.prepare("SELECT * FROM work_approvals WHERE step_id=? AND status='pending' AND fingerprint=? AND expires_at>? ORDER BY expires_at DESC LIMIT 1")
          .get(stepId, step.fingerprint, this.now());
        if (!approval) {
          this.db.prepare("UPDATE work_runs SET status='waiting_user',lease_epoch=lease_epoch+1,attempt_count=max(0,attempt_count-1) WHERE run_id=?").run(claimed.run_id);
          this.db.prepare("UPDATE work_tasks SET status='waiting_user' WHERE task_id=?").run(task.task_id);
          return null;
        }
        if (approval.approver_id !== task.owner_id) fail('DENIED');
        this.owner(ctx, approval.approver_id, current.resource);
        this.db.prepare("UPDATE work_approvals SET status='consumed',consumed_at=? WHERE token_id=? AND status='pending'").run(this.now(), approval.token_id);
      }
      const external = step.risk !== 'L0';
      const status = external ? 'dispatching_external' : 'running';
      this.db.prepare('UPDATE work_steps SET status=?,attempt_count=attempt_count+1 WHERE step_id=?').run(status, stepId);
      this.db.prepare('UPDATE work_runs SET status=? WHERE run_id=?').run(external ? 'dispatching_external' : 'running', claimed.run_id);
      this.db.prepare(`INSERT INTO work_executions(exec_id,step_id,attempt_no,tool,risk,status,reservation_id,started_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(id(), stepId, step.attempt_count + 1, step.tool, step.risk, status, reservationId, this.now());
      return { ...step, status, attempt_count: step.attempt_count + 1 };
    });
  }
  finishStep(ctx, claimed, step, verifiedReceipt) {
    const result = receipt(verifiedReceipt);
    return this.tx(() => {
      this.lease(ctx, claimed);
      const changed = this.db.prepare("UPDATE work_steps SET status='completed',receipt=? WHERE step_id=? AND status IN ('running','dispatching_external')")
        .run(json(result), step.step_id);
      if (!changed.changes) fail('CONFLICT');
      this.db.prepare("UPDATE work_executions SET status='completed',finished_at=? WHERE step_id=? AND attempt_no=?")
        .run(this.now(), step.step_id, step.attempt_count);
      this.db.prepare("UPDATE work_runs SET status='running' WHERE run_id=?").run(claimed.run_id);
      this.triggers.settleToolRules(ctx, step.tool, `${claimed.run_id}:${step.step_key}`, result.id);
      return result;
    });
  }
  completeRun(ctx, claimed) {
    return this.tx(() => {
      const { task } = this.lease(ctx, claimed);
      const steps = this.db.prepare("SELECT * FROM work_steps WHERE run_id=? AND status!='canceled' ORDER BY rowid").all(claimed.run_id);
      if (!steps.length || steps.some(step => step.status !== 'completed' || !step.receipt)) fail('UNVERIFIED_RESULT');
      const receipts = steps.map(step => ({ stepId: step.step_id, tool: step.tool, ...parsed(step.receipt) }));
      const result = { status: 'completed', receipts: receipts.slice(0, 4).map(({ stepId, tool, id: receiptId, artifacts }) => ({ stepId, tool, id: receiptId, artifacts: artifacts.slice(0, 2) })),
        summary: receipts.map(item => item.summary).filter(Boolean).join(' · ').slice(0, 400) };
      this.db.prepare("UPDATE work_runs SET status='completed',result=?,lease_epoch=lease_epoch+1 WHERE run_id=?").run(json(result), claimed.run_id);
      this.triggers.settleRun(ctx, claimed.run_id, receipts[0].id);
      const prospective = this.db.prepare('SELECT status FROM work_prospectives WHERE task_id=?').get(task.task_id);
      this.db.prepare('UPDATE work_tasks SET status=? WHERE task_id=?')
        .run(prospective ? prospective.status === 'completed' ? 'completed' : 'pending' : task.schedule_spec ? 'pending' : 'completed', task.task_id);
      return result;
    });
  }
  result(ctx, runId) {
    this.assert(ctx, { inspect: true });
    const run = this.db.prepare('SELECT * FROM work_runs WHERE run_id=?').get(identifier(runId));
    if (!run) fail('DENIED');
    const task = this.db.prepare('SELECT * FROM work_tasks WHERE task_id=? AND caller_id=? AND delivery_scope=?').get(run.task_id, ctx.actorId, ctx.scopeId);
    if (!task || terminal(task.status) && task.status !== 'completed') fail('DENIED');
    const origin = this.contextFor(task);
    // Delivery authorization also gates generation of the result card itself.
    // A completed one-shot prospective is valid for reading its settled receipt.
    this.assert(origin, { inspect: true });
    const scope = this.db.prepare('SELECT epoch FROM work_scopes WHERE scope_id=?').get(origin.scopeId);
    if (scope.epoch !== run.expected_epoch || this.store.ticket(origin).epoch !== run.source_epoch
      || this.store.ticket(ctx).epoch !== run.delivery_epoch) fail('STALE_EPOCH');
    if (task.source_id) this.source(origin, task.source_id, { inspect: true });
    this.owner(origin, task.owner_id, `task:${task.task_id}`);
    this.permission(ctx, { ownerId: task.owner_id, destination: ctx.scopeId, resource: `task:${task.task_id}`,
      action: 'task.result', risk: 'L0', args: {}, phase: 'delivery' });
    if (ctx.scopeId !== task.delivery_scope) fail('PRIVATE_DELIVERY_REQUIRED');
    return { taskId: task.task_id, runId, status: run.status, ...parsed(run.result) };
  }
  run(ctx, runId, options = {}) {
    if (this.inFlight.has(runId)) {
      const run = this.db.prepare('SELECT task_id FROM work_runs WHERE run_id=?').get(runId);
      if (!run) fail('DENIED');
      this.task(ctx, run.task_id);
      return this.inFlight.get(runId);
    }
    const promise = this.executor.run(ctx, runId, options).then(result => {
      if (result.status === 'completed') {
        const run = this.db.prepare('SELECT * FROM work_runs WHERE run_id=?').get(runId);
        const task = this.task(ctx, run.task_id);
        const item = task.scheduler_id && this.scheduler?.items.find(item => item.id === task.scheduler_id);
        if (item) this.settleSchedule(task, item, runId);
      }
      return result;
    });
    this.inFlight.set(runId, promise);
    void promise.finally(() => this.inFlight.delete(runId)).catch(() => {});
    return promise;
  }
  list(ctx) {
    const scope = this.assert(ctx, { inspect: true, allowFrozen: true });
    if (!scope) return { tasks: [], runs: [], steps: [], approvals: [], prospectives: [], projects: [] };
    const frozen = scope.frozen || this.store.assertContext(ctx, { allowFrozen: true }).frozen;
    return { tasks: this.db.prepare(`SELECT task_id,title,status,mode,revision,scheduler_id,delivery_scope FROM work_tasks
      WHERE scope_id=? AND caller_id=? ORDER BY created_at DESC LIMIT 100`).all(ctx.scopeId, ctx.actorId)
      .map(task => frozen ? { ...task, title: '' } : task),
    runs: this.db.prepare(`SELECT r.run_id,r.task_id,r.status,r.occurrence_key,r.attempt_count FROM work_runs r JOIN work_tasks t USING(task_id)
      WHERE t.scope_id=? AND t.caller_id=? ORDER BY r.created_at DESC LIMIT 100`).all(ctx.scopeId, ctx.actorId),
    // Metadata supports per-step reconciliation even while disabled or frozen.
    // Private receipt bodies remain behind result()'s delivery/epoch guards.
    steps: this.db.prepare(`SELECT s.step_id,s.run_id,s.step_key,s.tool,s.risk,s.status,s.attempt_count
      FROM work_steps s JOIN work_runs r USING(run_id) JOIN work_tasks t USING(task_id)
      WHERE t.scope_id=? AND t.caller_id=? ORDER BY r.created_at DESC,s.rowid LIMIT 1600`).all(ctx.scopeId, ctx.actorId),
    approvals: frozen ? [] : this.db.prepare(`SELECT s.step_id,s.run_id,s.step_key,s.fingerprint,s.spec FROM work_steps s JOIN work_runs r USING(run_id)
      JOIN work_tasks t USING(task_id) WHERE t.scope_id=? AND t.caller_id=? AND r.status='waiting_user' AND s.risk='L2'`)
      .all(ctx.scopeId, ctx.actorId).map(step => ({ ...step, spec: parsed(step.spec) })),
    prospectives: frozen ? [] : this.triggers.list(ctx), projects: frozen ? [] : this.projects.list(ctx) };
  }
  cancelTask(ctx, taskId) {
    const result = this.tx(() => {
      const task = this.task(ctx, taskId, { allowFrozen: true, inspect: true });
      if (task.scheduler_id) this.scheduler?.cancel({ id: task.scheduler_id, chatKey: this.chatKey(task.delivery_scope), scrub: true });
      const uncertain = this.db.prepare("SELECT step_id FROM work_steps WHERE run_id IN (SELECT run_id FROM work_runs WHERE task_id=?) AND status IN ('dispatching_external','needs_reconcile')").all(taskId);
      this.db.prepare(`UPDATE work_steps SET status=CASE WHEN status IN ('dispatching_external','needs_reconcile') THEN 'needs_reconcile'
        WHEN status='completed' THEN status ELSE 'canceled' END WHERE run_id IN (SELECT run_id FROM work_runs WHERE task_id=?)`).run(taskId);
      this.db.prepare("UPDATE work_tasks SET status='canceled',payload='{}',title='',revision=revision+1 WHERE task_id=?").run(taskId);
      this.db.prepare("UPDATE work_runs SET status=CASE WHEN status IN ('dispatching_external','needs_reconcile') THEN 'needs_reconcile' ELSE 'canceled' END,lease_epoch=lease_epoch+1,result='{}' WHERE task_id=?").run(taskId);
      this.db.prepare("UPDATE work_approvals SET status='revoked' WHERE step_id IN (SELECT s.step_id FROM work_steps s JOIN work_runs r USING(run_id) WHERE r.task_id=?) AND status='pending'").run(taskId);
      return { canceled: true, needsReconcile: uncertain.map(step => step.step_id) };
    });
    try { sync(this.releaseSlot({ context: ctx, taskId })); } catch { /* A stale topic handle cannot reopen canceled work. */ }
    return result;
  }
  chatKey(scopeId) {
    const scope = this.db.prepare('SELECT kind,peer_id FROM scopes WHERE scope_id=?').get(scopeId);
    if (!scope) fail('DENIED');
    return `${scope.kind}:${scope.peer_id}`;
  }
  schedule(ctx, task) {
    this.assert(ctx);
    if (!task.schedule_spec || task.scheduler_id || terminal(task.status)) return;
    if (!this.scheduler) fail('SCHEDULER_UNAVAILABLE');
    const schedule = parsed(task.schedule_spec);
    const item = this.scheduler.add({ chatKey: this.chatKey(task.delivery_scope), at: schedule.at, text: 'Scheduled work',
      repeat: schedule.repeat, recovery: true, requestKey: `memory-v2-work:${task.request_key}`,
      memoryV2: { botId: ctx.botId, actorId: ctx.actorId, scopeId: ctx.scopeId, workTaskId: task.task_id } });
    this.tx(() => {
      this.assert(ctx);
      this.db.prepare('UPDATE work_tasks SET scheduler_id=?,next_run_at=? WHERE task_id=? AND scheduler_id IS NULL').run(item.id, item.at, task.task_id);
    });
  }
  recoverSchedules(botId) {
    if (!this.sync() || !this.scheduler) return;
    for (const task of this.db.prepare('SELECT t.* FROM work_tasks t JOIN scopes s USING(scope_id) WHERE s.bot_id=? AND t.schedule_spec IS NOT NULL').all(botId)) {
      const ctx = this.contextFor(task);
      if (terminal(task.status)) {
        if (task.scheduler_id) this.scheduler.cancel({ id: task.scheduler_id, chatKey: this.chatKey(task.delivery_scope), scrub: true });
        continue;
      }
      try {
        this.assert(ctx);
        this.recoverRuns(ctx);
        if (!task.scheduler_id) this.schedule(ctx, task);
        const item = this.scheduler.items.find(item => item.id === task.scheduler_id);
        if (item && ['canceled', 'expired'].includes(item.status)) {
          const expired = item.status === 'expired';
          this.cancelTask(ctx, task.task_id);
          if (expired) this.db.prepare("UPDATE work_tasks SET status='expired' WHERE task_id=?").run(task.task_id);
        }
        if (item?.status === 'failed' && item.occurrenceId) {
          const run = this.db.prepare("SELECT * FROM work_runs WHERE task_id=? AND occurrence_key=? AND status IN ('pending','waiting_user')")
            .get(task.task_id, item.occurrenceId);
          const steps = run && this.db.prepare('SELECT * FROM work_steps WHERE run_id=?').all(run.run_id);
          // Finish a durable owner decision whose scheduler projection failed.
          if (steps?.length && !steps.some(step => ['dispatching_external', 'needs_reconcile'].includes(step.status))
            && steps.some(step => { const effect = this.effects?.get('memory-v2-work', step.idem_key);
              return ['sent', 'failed'].includes(effect?.state) && effect.detail.resolvedBy === 'manual'; })) this.scheduler.rearmReconciledWork(item.id);
        }
      } catch { /* Keep pending and frozen work; no network and no content logging. */ }
    }
  }
  async dispatchDue(item, botId, { isCurrentIdentity = () => true } = {}) {
    if (!this.sync() || item.memoryV2?.botId !== botId) fail('DENIED');
    const task = this.db.prepare('SELECT * FROM work_tasks WHERE task_id=?').get(item.memoryV2.workTaskId);
    if (!task || task.scheduler_id !== item.id || item.chatKey !== this.chatKey(task.delivery_scope)
      || item.memoryV2.scopeId !== task.scope_id || item.status !== 'pending') fail('CANCELED');
    const ctx = this.contextFor(task); this.assert(ctx);
    if (sync(isCurrentIdentity(ctx)) !== true) fail('DENIED');
    const delivery = this.db.prepare('SELECT bot_id,frozen FROM scopes WHERE scope_id=?').get(task.delivery_scope);
    if (delivery?.bot_id !== botId || delivery.frozen) fail('DENIED');
    const schedule = parsed(task.schedule_spec);
    const occurrence = this.scheduler.ensureOccurrenceId(item.id);
    const previous = this.db.prepare('SELECT * FROM work_runs WHERE task_id=? AND occurrence_key=?').get(task.task_id, occurrence);
    if (previous?.status === 'completed') {
      this.settleSchedule(task, item, previous.run_id);
      return { status: 'completed', runId: previous.run_id };
    }
    this.triggers.assertTask(ctx, task.task_id);
    if (!previous && schedule.missed === 'skip' && this.now() > item.at + schedule.graceMs) {
      this.scheduler.skipOccurrence(item.id, this.now());
      this.db.prepare('UPDATE work_tasks SET status=?,next_run_at=? WHERE task_id=?')
        .run(item.repeat ? 'pending' : 'expired', item.repeat ? item.at : null, task.task_id);
      return { status: 'expired' };
    }
    const run = this.tx(() => this.enqueueRun(ctx, task.task_id, occurrence));
    const prospective = this.db.prepare('SELECT pm_id FROM work_prospectives WHERE task_id=?').get(task.task_id);
    if (prospective && !this.triggers.timeFire(ctx, task.task_id, run)) return { status: 'pending' };
    let result;
    if (run.status === 'completed') result = { status: 'completed' };
    else result = await this.run(ctx, run.run_id, { isCurrentIdentity });
    if (result?.status === 'completed') {
      this.settleSchedule(task, item, run.run_id);
    } else if (result?.status === 'needs_reconcile') this.scheduler.failDelivery(item.id, 'needs_reconcile');
    return result;
  }
  settleSchedule(task, item, runId) {
    const run = this.db.prepare('SELECT * FROM work_runs WHERE run_id=? AND task_id=?').get(runId, task.task_id);
    if (!run || run.status !== 'completed' || run.occurrence_key !== item.occurrenceId || !['pending', 'failed'].includes(item.status)) return;
    this.scheduler.markFired(item.id, this.now());
    const pm = this.db.prepare('SELECT status FROM work_prospectives WHERE task_id=?').get(task.task_id);
    const done = !item.repeat || pm?.status === 'completed';
    if (item.repeat && done) this.scheduler.cancel({ id: item.id, chatKey: item.chatKey, scrub: true });
    this.db.prepare('UPDATE work_tasks SET next_run_at=?,status=? WHERE task_id=?')
      .run(done ? null : item.at, done ? 'completed' : 'pending', task.task_id);
  }

  recoverRuns(ctx) {
    this.assert(ctx);
    return this.tx(() => {
      for (const run of this.db.prepare(`SELECT r.* FROM work_runs r JOIN work_tasks t USING(task_id) WHERE t.scope_id=? AND t.caller_id=?
        AND r.status IN ('running','dispatching_external') AND r.lease_expires_at<=?`).all(ctx.scopeId, ctx.actorId, this.now())) {
        let uncertain = false;
        for (const step of this.db.prepare("SELECT * FROM work_steps WHERE run_id=? AND status IN ('running','dispatching_external')").all(run.run_id)) {
          const effect = step.risk === 'L0' ? null : this.effects?.get('memory-v2-work', step.idem_key);
          if (effect?.state === 'sent' && effect.detail.receiptId) {
            this.db.prepare("UPDATE work_steps SET status='completed',receipt=? WHERE step_id=?")
              .run(json({ id: effect.detail.receiptId, summary: '', artifacts: [] }), step.step_id);
          } else if (step.risk === 'L0' || effect?.state === 'failed') {
            this.db.prepare("UPDATE work_steps SET status='failed' WHERE step_id=?").run(step.step_id);
          } else {
            uncertain = true;
            this.db.prepare("UPDATE work_steps SET status='needs_reconcile' WHERE step_id=?").run(step.step_id);
          }
          // A crashed attempt has stopped even when its external outcome is
          // unknown. Keep the execution ledger aligned with the recovered step.
          this.db.prepare(`UPDATE work_executions SET status=(SELECT status FROM work_steps WHERE step_id=?),finished_at=?
            WHERE step_id=? AND attempt_no=? AND status IN ('running','dispatching_external')`)
            .run(step.step_id, this.now(), step.step_id, step.attempt_count);
        }
        const status = uncertain ? 'needs_reconcile' : run.attempt_count < run.max_attempts ? 'pending' : 'failed';
        this.db.prepare('UPDATE work_runs SET status=?,lease_epoch=lease_epoch+1 WHERE run_id=?').run(status, run.run_id);
        this.db.prepare('UPDATE work_tasks SET status=? WHERE task_id=?').run(status, run.task_id);
      }
    });
  }
  reconcileStep(ctx, { stepId, outcome, receipt: proof }) {
    this.assert(ctx, { inspect: true, allowFrozen: true });
    if (!['sent', 'not_sent', 'unknown'].includes(outcome)) fail('INVALID_INPUT');
    const step = this.db.prepare('SELECT * FROM work_steps WHERE step_id=?').get(identifier(stepId));
    const run = step && this.db.prepare('SELECT * FROM work_runs WHERE run_id=?').get(step.run_id);
    const task = run && this.task(ctx, run.task_id, { inspect: true, allowFrozen: true });
    if (!step || !task || step.status !== 'needs_reconcile' || run.status !== 'needs_reconcile' || ctx.actorId !== task.owner_id) fail('CONFLICT');
    this.owner(ctx, task.owner_id, `task:${task.task_id}`);
    if (outcome === 'unknown') return { status: 'needs_reconcile' };
    const verified = outcome === 'sent' ? receipt(proof) : null;
    let effect = this.effects?.get('memory-v2-work', step.idem_key);
    if (effect?.state === 'planned') {
      this.effects.settle(effect.id, 'unknown', { code: 'LEASE_EXPIRED' });
      effect = this.effects.get('memory-v2-work', step.idem_key);
    }
    if (effect?.state === 'unknown' && !this.effects.resolve(effect.id, outcome === 'sent' ? 'sent' : 'failed', verified ? { receiptId: verified.id } : {})) fail('CONFLICT');
    // The effect decision commits before the local projection; replaying this
    // same owner decision after a crash is safe and never sends a second copy.
    if (effect && !['unknown', outcome === 'sent' ? 'sent' : 'failed'].includes(effect.state)) fail('CONFLICT');
    const result = this.tx(() => {
      const stopped = terminal(task.status) ? task.status : task.status === 'paused_by_forget' ? 'paused_by_forget' : null;
      this.db.prepare('UPDATE work_steps SET status=?,receipt=? WHERE step_id=?').run(outcome === 'sent' ? 'completed' : 'failed', verified ? json(verified) : null, stepId);
      this.db.prepare(`UPDATE work_executions SET status=?,finished_at=coalesce(finished_at,?)
        WHERE step_id=? AND attempt_no=? AND status IN ('running','dispatching_external','needs_reconcile')`)
        .run(outcome === 'sent' ? 'completed' : 'failed', this.now(), stepId, step.attempt_count);
      const remaining = this.db.prepare("SELECT 1 FROM work_steps WHERE run_id=? AND status IN ('dispatching_external','needs_reconcile')").get(run.run_id);
      const status = remaining ? 'needs_reconcile' : stopped ||
        (outcome === 'not_sent' && step.risk === 'L2' ? 'waiting_user' : 'pending');
      this.db.prepare('UPDATE work_runs SET status=?,lease_epoch=lease_epoch+1 WHERE run_id=?').run(status, run.run_id);
      if (!stopped) this.db.prepare('UPDATE work_tasks SET status=? WHERE task_id=?').run(status, task.task_id);
      return { status, outcome };
    });
    if (task.scheduler_id && ['pending', 'waiting_user'].includes(result.status)) this.scheduler.rearmReconciledWork(task.scheduler_id);
    return result;
  }

  closure(scopeId, roots) {
    const found = new Map(), pending = [...roots];
    while (pending.length) {
      const target = pending.pop(), key = json([target.type, target.id]);
      if (found.has(key)) continue;
      found.set(key, target);
      for (const edge of this.db.prepare('SELECT child_type,child_id FROM work_links WHERE scope_id=? AND parent_type=? AND parent_id=?').all(scopeId, target.type, target.id)) {
        pending.push({ type: edge.child_type, id: edge.child_id });
      }
    }
    return [...found.values()];
  }
  planForget(ctx, roots) {
    this.assert(ctx, { inspect: true, allowFrozen: true });
    if (!Array.isArray(roots) || !roots.length || roots.length > 1000) fail('INVALID_INPUT');
    roots = roots.map(root => {
      object(root, ['type', 'id']);
      if (!['event', 'memory', 'project', 'task', 'prospective'].includes(root.type)) fail('INVALID_SOURCE');
      return { type: root.type, id: identifier(root.id) };
    });
    return this.tx(() => {
      if (this.db.prepare("SELECT 1 FROM work_forget_plans WHERE scope_id=? AND status='pending'").get(ctx.scopeId)) fail('DELETION_PENDING');
      // Verify ownership of roots; a group participant cannot freeze another's work.
      for (const root of roots) {
        const mapping = { event: ['raw_events', 'event_id', 'actor_id', 'scope_id'], memory: ['memories', 'memory_id', 'subject_id', 'source_scope'],
          project: ['work_projects', 'project_id', 'owner_id', 'scope_id'], task: ['work_tasks', 'task_id', 'caller_id', 'scope_id'],
          prospective: ['work_prospectives', 'pm_id', 'owner_id', 'scope_id'] }[root.type];
        const [table, key, owner, scope] = mapping;
        if (!this.db.prepare(`SELECT 1 FROM ${table} WHERE ${key}=? AND ${owner}=? AND ${scope}=?`).get(root.id, ctx.actorId, ctx.scopeId)) fail('DENIED');
      }
      this.db.prepare('UPDATE work_scopes SET frozen=1,epoch=epoch+1 WHERE scope_id=?').run(ctx.scopeId);
      // The shared scope is quarantined as a unit. Fence every old worker now,
      // including unrelated tasks that will be rebased from fresh sources later.
      for (const run of this.db.prepare(`SELECT r.* FROM work_runs r JOIN work_tasks t USING(task_id)
        WHERE t.scope_id=? AND r.status IN ('pending','running','waiting_user','dispatching_external')`).all(ctx.scopeId)) {
        const status = run.status === 'dispatching_external' ? 'needs_reconcile' : run.status === 'running' ? 'pending' : run.status;
        this.db.prepare('UPDATE work_runs SET status=?,lease_epoch=lease_epoch+1 WHERE run_id=?').run(status, run.run_id);
        this.db.prepare("UPDATE work_steps SET status=CASE WHEN status='dispatching_external' THEN 'needs_reconcile' ELSE 'failed' END WHERE run_id=? AND status IN ('running','dispatching_external')").run(run.run_id);
        this.db.prepare('UPDATE work_tasks SET status=? WHERE task_id=?').run(status, run.task_id);
      }
      const epoch = this.db.prepare('SELECT epoch FROM work_scopes WHERE scope_id=?').get(ctx.scopeId).epoch;
      const targets = this.closure(ctx.scopeId, roots);
      const tasks = [];
      for (const target of targets) {
        if (target.type === 'task') {
          const task = this.task(ctx, target.id, { inspect: true, allowFrozen: true });
          const runs = this.db.prepare('SELECT status FROM work_runs WHERE task_id=?').all(task.task_id);
          if (!terminal(task.status)) {
            this.db.prepare("UPDATE work_tasks SET status='paused_by_forget' WHERE task_id=?").run(task.task_id);
            this.db.prepare(`UPDATE work_runs SET status=CASE WHEN status IN ('dispatching_external','needs_reconcile') THEN 'needs_reconcile'
              WHEN status IN ('pending','running','waiting_user') THEN 'paused_by_forget' ELSE status END,lease_epoch=lease_epoch+1 WHERE task_id=?`).run(task.task_id);
            tasks.push({ taskId: task.task_id, schedulerId: task.scheduler_id, needsReconcile: runs.some(run => ['dispatching_external', 'needs_reconcile'].includes(run.status)) });
          }
        }
      }
      const planId = id();
      this.db.prepare("INSERT INTO work_forget_plans(plan_id,scope_id,actor_id,epoch,roots,targets,status) VALUES(?,?,?,?,?,?,'pending')")
        .run(planId, ctx.scopeId, ctx.actorId, epoch, json(roots, 200000), json(targets, 1000000));
      return { planId, epoch, scopeId: ctx.scopeId, tasks, targetCount: targets.length };
    });
  }
  cancelForget(ctx, { planId, epoch }) {
    this.assert(ctx, { inspect: true, allowFrozen: true });
    return this.tx(() => {
      const plan = this.db.prepare("SELECT * FROM work_forget_plans WHERE plan_id=? AND scope_id=? AND actor_id=? AND epoch=? AND status='pending'").get(identifier(planId), ctx.scopeId, ctx.actorId, epoch);
      const scope = this.db.prepare('SELECT * FROM work_scopes WHERE scope_id=?').get(ctx.scopeId);
      if (!plan || scope.epoch !== epoch || !scope.frozen) fail('CONFLICT');
      this.db.prepare('UPDATE work_scopes SET frozen=0,epoch=epoch+1 WHERE scope_id=?').run(ctx.scopeId);
      const sourceEpoch = this.store.assertContext(ctx, { allowFrozen: true }).cache_epoch;
      for (const target of parsed(plan.targets).filter(target => target.type === 'task')) {
        const task = this.task(ctx, target.id, { inspect: true, allowFrozen: true });
        const deliveryEpoch = this.db.prepare('SELECT cache_epoch FROM scopes WHERE scope_id=?').get(task.delivery_scope).cache_epoch;
        this.db.prepare("UPDATE work_runs SET status=CASE WHEN status='paused_by_forget' THEN 'pending' ELSE status END,expected_epoch=?,source_epoch=?,delivery_epoch=? WHERE task_id=? AND status IN ('paused_by_forget','needs_reconcile')")
          .run(epoch + 1, sourceEpoch, deliveryEpoch, task.task_id);
        this.db.prepare("UPDATE work_tasks SET status='pending' WHERE task_id=? AND status='paused_by_forget'").run(task.task_id);
      }
      this.db.prepare("UPDATE work_forget_plans SET status='canceled',roots='[]',targets='[]' WHERE plan_id=?").run(planId);
      this.rebaseSurvivors(ctx.scopeId);
      return { canceled: true };
    });
  }
  commitForget(ctx, plan, { taskAction = 'cancel', minimal = [], complete = null } = {}) {
    this.assert(ctx, { inspect: true, allowFrozen: true });
    return this.tx(() => {
      const saved = this.db.prepare("SELECT * FROM work_forget_plans WHERE plan_id=? AND scope_id=? AND actor_id=? AND status='pending'").get(plan.planId, ctx.scopeId, ctx.actorId);
      const scope = this.db.prepare('SELECT * FROM work_scopes WHERE scope_id=?').get(ctx.scopeId);
      if (!saved || saved.epoch !== plan.epoch || scope.epoch !== saved.epoch || !scope.frozen) fail('CONFLICT');
      if (!['cancel', 'keep_minimal'].includes(taskAction)) fail('TASK_CHOICE_REQUIRED');
      const targets = this.closure(ctx.scopeId, parsed(saved.roots));
      const retained = new Map();
      if (taskAction === 'keep_minimal') {
        if (!Array.isArray(minimal) || minimal.length > 100) fail('INVALID_INPUT');
        for (const entry of minimal) {
          object(entry, ['taskId', 'text']);
          if (!targets.some(target => target.type === 'task' && target.id === entry.taskId)) fail('DENIED');
          const task = this.task(ctx, entry.taskId, { inspect: true, allowFrozen: true });
          if (this.db.prepare("SELECT 1 FROM work_runs WHERE task_id=? AND status='needs_reconcile'").get(task.task_id)) fail('RECONCILIATION_REQUIRED');
          // Explicitly retained data is a fresh deterministic reminder. No old
          // mail/file payload, approval, project, receipt or inference survives.
          retained.set(entry.taskId, { text: text(entry.text, 200) });
        }
        for (const target of targets.filter(target => target.type === 'task')) {
          if (!retained.has(target.id) && this.db.prepare("SELECT 1 FROM work_tasks WHERE task_id=? AND status='paused_by_forget'").get(target.id)) fail('TASK_CHOICE_REQUIRED');
        }
      }
      // Journal first: a failed subsequent local transaction remains isolated,
      // and restore/restart will conservatively cancel, never resurrect it.
      this.journal.record(targets.map(target => ({ scope: ctx.scopeId, kind: target.type, target: target.id })));
      const uncertain = this.erase(ctx.scopeId, targets, taskAction, retained);
      sync(complete?.());
      this.db.prepare("UPDATE work_forget_plans SET status='completed',roots='[]',targets='[]' WHERE plan_id=?").run(saved.plan_id);
      this.db.prepare('UPDATE work_scopes SET frozen=0,epoch=epoch+1 WHERE scope_id=?').run(ctx.scopeId);
      this.resumeMinimal(ctx);
      this.rebaseSurvivors(ctx.scopeId);
      for (const target of targets.filter(target => target.type === 'task' && !retained.has(target.id))) {
        try { sync(this.releaseSlot({ context: ctx, taskId: target.id })); } catch { /* Source deletion may already have removed the slot. */ }
      }
      return { deleted: true, retained: [...retained.keys()], needsReconcile: uncertain,
        externalCleanup: uncertain.length ? 'External actions require reconciliation; delivered data was not recalled' : 'Delivered data and backups require separate cleanup' };
    });
  }
  resumeMinimal(ctx) {
    const scope = this.db.prepare('SELECT * FROM work_scopes WHERE scope_id=?').get(ctx.scopeId);
    const source = this.store.assertContext(ctx, { allowFrozen: true });
    for (const task of this.db.prepare("SELECT * FROM work_tasks WHERE scope_id=? AND caller_id=? AND retained=1 AND status IN ('pending','paused_by_forget')").all(ctx.scopeId, ctx.actorId)) {
      const delivery = this.db.prepare('SELECT cache_epoch FROM scopes WHERE scope_id=?').get(task.delivery_scope);
      this.db.prepare("UPDATE work_runs SET status='pending',expected_epoch=?,source_epoch=?,delivery_epoch=?,result='{}',attempt_count=0 WHERE task_id=? AND status IN ('pending','paused_by_forget')")
        .run(scope.epoch, source.cache_epoch, delivery.cache_epoch, task.task_id);
      this.db.prepare("UPDATE work_tasks SET status='pending' WHERE task_id=?").run(task.task_id);
    }
  }
  rebaseSurvivors(scopeId) {
    for (const task of this.db.prepare("SELECT * FROM work_tasks WHERE scope_id=? AND status NOT IN ('canceled','expired','failed','paused_by_forget')").all(scopeId)) {
      try {
        const ctx = this.contextFor(task);
        this.assert(ctx, { inspect: true });
        if (task.source_id) this.source(ctx, task.source_id, { inspect: true });
        const workEpoch = this.db.prepare('SELECT epoch FROM work_scopes WHERE scope_id=?').get(scopeId).epoch;
        const delivery = this.db.prepare('SELECT cache_epoch,frozen FROM scopes WHERE scope_id=?').get(task.delivery_scope);
        if (!delivery || delivery.frozen) continue;
        this.db.prepare('UPDATE work_runs SET expected_epoch=?,source_epoch=?,delivery_epoch=? WHERE task_id=?')
          .run(workEpoch, this.store.ticket(ctx).epoch, delivery.cache_epoch, task.task_id);
      } catch { /* A deleted or unavailable source stays fenced. */ }
    }
  }
  erase(scopeId, targets, action, retained = new Map()) {
    const uncertain = [];
    for (const target of targets) {
      this.db.prepare('INSERT OR IGNORE INTO work_tombstones VALUES(?,?,?)').run(scopeId, target.type, target.id);
      if (target.type === 'task') {
        const task = this.db.prepare('SELECT * FROM work_tasks WHERE task_id=? AND scope_id=?').get(target.id, scopeId);
        if (!task) continue;
        if (action === 'replay' && task.retained === 1) continue;
        this.db.prepare('DELETE FROM work_turns WHERE run_id IN (SELECT run_id FROM work_runs WHERE task_id=?)').run(task.task_id);
        for (const step of this.db.prepare('SELECT s.* FROM work_steps s JOIN work_runs r USING(run_id) WHERE r.task_id=?').all(task.task_id)) {
          if (['dispatching_external', 'needs_reconcile'].includes(step.status)) uncertain.push(step.step_id);
          this.db.prepare("UPDATE work_steps SET spec='{}',receipt=NULL,status=CASE WHEN status IN ('dispatching_external','needs_reconcile') THEN 'needs_reconcile' ELSE 'canceled' END WHERE step_id=?").run(step.step_id);
          this.db.prepare("UPDATE work_approvals SET status='revoked' WHERE step_id=?").run(step.step_id);
        }
        const minimal = retained.get(task.task_id);
        if (action === 'keep_minimal' && minimal) {
          // Old steps are gone; retained execution gets new step identities.
          const payload = { objective: 'Retained reminder', allowedTools: [], steps: [{ key: `retained:${id()}`, tool: 'work.notify', args: minimal }] };
          this.db.prepare("UPDATE work_tasks SET title='Retained reminder',payload=?,mode='direct',source_id='',retained=1,project_id=NULL,status='paused_by_forget',revision=revision+1 WHERE task_id=?")
            .run(json(payload), task.task_id);
          this.db.prepare('UPDATE work_prospectives SET task_id=NULL WHERE task_id=?').run(task.task_id);
          // Completed/canceled old steps cannot be mistaken for the new plan.
          this.db.prepare('DELETE FROM work_executions WHERE step_id IN (SELECT s.step_id FROM work_steps s JOIN work_runs r USING(run_id) WHERE r.task_id=?)').run(task.task_id);
          this.db.prepare('DELETE FROM work_approvals WHERE step_id IN (SELECT s.step_id FROM work_steps s JOIN work_runs r USING(run_id) WHERE r.task_id=?)').run(task.task_id);
          this.db.prepare('DELETE FROM work_steps WHERE run_id IN (SELECT run_id FROM work_runs WHERE task_id=?)').run(task.task_id);
        } else {
          if (task.scheduler_id) this.scheduler?.cancel({ id: task.scheduler_id, chatKey: this.chatKey(task.delivery_scope), scrub: true });
          this.db.prepare("UPDATE work_tasks SET title='',payload='{}',source_id='',project_id=NULL,status='canceled',revision=revision+1 WHERE task_id=?").run(task.task_id);
          this.db.prepare("UPDATE work_runs SET result='{}',status=CASE WHEN status IN ('dispatching_external','needs_reconcile') THEN 'needs_reconcile' ELSE 'canceled' END,lease_epoch=lease_epoch+1 WHERE task_id=?").run(task.task_id);
        }
      } else if (target.type === 'project') {
        this.db.prepare('DELETE FROM work_project_revisions WHERE project_id=?').run(target.id);
        this.db.prepare('DELETE FROM work_decisions WHERE project_id=?').run(target.id);
        this.db.prepare('DELETE FROM work_items WHERE project_id=?').run(target.id);
        this.db.prepare('DELETE FROM work_resources WHERE project_id=?').run(target.id);
        this.db.prepare("UPDATE work_projects SET title='',goal='',progress_summary='',status='deleted',revision=revision+1 WHERE project_id=? AND scope_id=?").run(target.id, scopeId);
      } else if (target.type === 'prospective') {
        this.db.prepare("UPDATE work_prospectives SET intent='',trigger_spec='{}',action_spec='{}',status='canceled',revision=revision+1 WHERE pm_id=? AND scope_id=?").run(target.id, scopeId);
        this.db.prepare("UPDATE work_fires SET status=CASE WHEN status='needs_reconcile' THEN status ELSE 'canceled' END,receipt=NULL WHERE pm_id=?").run(target.id);
      }
    }
    for (const target of targets) this.db.prepare('DELETE FROM work_links WHERE scope_id=? AND ((child_type=? AND child_id=?) OR (parent_type=? AND parent_id=?))')
      .run(scopeId, target.type, target.id, target.type, target.id);
    return uncertain;
  }
}
