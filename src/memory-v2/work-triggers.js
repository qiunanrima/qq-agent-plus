import { normalizeRepeat, validTimezone } from '../core/reminders.js';
import { digest, fail, id, identifier, integer, json, object, parsed, sync, text } from './work-common.js';

export function normalizeSchedule(raw, now = Date.now(), { allowPast = false } = {}) {
  object(raw, ['at', 'timezone', 'repeat', 'missed', 'graceMs']);
  const at = integer(raw.at);
  if (!allowPast && at <= now || at > now + 30 * 86400000) fail('INVALID_TIME');
  const timezone = String(raw.timezone || 'Asia/Shanghai');
  if (!validTimezone(timezone)) fail('INVALID_TIMEZONE');
  let repeat = null;
  if (raw.repeat != null) {
    object(raw.repeat, ['kind', 'hour', 'minute', 'weekday', 'cron', 'tz']);
    if (raw.repeat.tz !== undefined && raw.repeat.tz !== timezone) fail('INVALID_TIMEZONE');
    for (const [key, max] of [['hour', 23], ['minute', 59], ['weekday', 6]]) {
      if (raw.repeat[key] !== undefined) integer(raw.repeat[key], max);
    }
    try { repeat = normalizeRepeat({ ...raw.repeat, tz: timezone }); } catch { fail('INVALID_TIME'); }
  }
  const missed = raw.missed || 'run';
  if (!['skip', 'run'].includes(missed)) fail('INVALID_INPUT');
  return { at, timezone, repeat, missed, graceMs: raw.graceMs === undefined ? 12 * 3600000 : integer(raw.graceMs, 12 * 3600000) };
}

function triggerSpec(type, raw, now) {
  if (type === 'time') return normalizeSchedule(raw, now);
  if (type === 'topic') {
    object(raw, ['topic', 'match']);
    if (raw.match !== undefined && !['exact', 'fuzzy'].includes(raw.match)) fail('INVALID_INPUT');
    return { topic: text(raw.topic, 200).normalize('NFKC').toLocaleLowerCase(), match: raw.match || 'exact' };
  }
  if (type === 'event') {
    object(raw, ['source', 'eventType', 'field', 'op', 'value']);
    if (raw.field !== undefined && !['senderId', 'category', 'resourceId'].includes(raw.field)) fail('INVALID_INPUT');
    if (raw.op !== undefined && raw.op !== 'eq') fail('INVALID_INPUT');
    return { source: identifier(raw.source), eventType: identifier(raw.eventType),
      ...(raw.field ? { field: raw.field, op: 'eq', value: text(raw.value, 200) } : {}) };
  }
  if (type === 'tool') {
    object(raw, ['tool', 'resource']);
    return { tool: identifier(raw.tool), ...(raw.resource ? { resource: identifier(raw.resource) } : {}) };
  }
  if (type === 'state') {
    object(raw, ['projectId', 'field', 'op', 'value']);
    if (raw.field !== 'pendingItems' || raw.op !== 'becomes' || raw.value !== 0) fail('INVALID_INPUT');
    return { projectId: identifier(raw.projectId), field: 'pendingItems', op: 'becomes', value: 0 };
  }
  fail('INVALID_INPUT');
}

export class WorkTriggers {
  constructor(work) { this.work = work; this.db = work.db; }
  list(ctx) {
    if (!this.work.assert(ctx, { inspect: true, allowFrozen: true })) return [];
    return this.db.prepare(`SELECT pm_id,trigger_type,trigger_spec,intent,action_mode,status,priority,cooldown_until,expires_at,last_fired_at,revision,task_id
      FROM work_prospectives WHERE scope_id=? AND owner_id=? ORDER BY priority DESC,pm_id`).all(ctx.scopeId, ctx.actorId)
      .map(row => ({ ...row, triggerSpec: parsed(row.trigger_spec) }));
  }
  get(ctx, pmId, options = {}) {
    this.work.assert(ctx, options);
    const pm = this.db.prepare('SELECT * FROM work_prospectives WHERE pm_id=? AND scope_id=? AND owner_id=?').get(identifier(pmId), ctx.scopeId, ctx.actorId);
    if (!pm) fail('DENIED');
    return { ...pm };
  }
  create(ctx, input) {
    this.work.feature('triggers');
    this.work.assert(ctx);
    object(input, ['sourceId', 'triggerType', 'triggerSpec', 'intent', 'action', 'firePolicy', 'priority', 'cooldownMs', 'maxFires', 'expiresAt', 'projectId', 'deliveryScope']);
    if (!this.work.store.canStore(ctx, json(input))) fail('NO_STORE');
    const spec = triggerSpec(input.triggerType, input.triggerSpec, this.work.now());
    const source = this.work.source(ctx, input.sourceId);
    const action = object(input.action, ['mode', 'task', 'rule']);
    if (!['hint', 'dispatch', 'rule'].includes(action.mode)) fail('INVALID_INPUT');
    if (input.triggerType === 'topic' && spec.match === 'fuzzy' && action.mode !== 'hint') fail('FUZZY_ACTION_DENIED');
    if (action.mode === 'rule' && input.triggerType !== 'tool') fail('INVALID_INPUT');
    const intent = text(input.intent, action.mode === 'hint' ? 200 : 1000);
    const kind = input.firePolicy || (input.triggerType === 'tool' ? 'each' : 'once');
    if (!['once', 'each', 'cooldown'].includes(kind)) fail('INVALID_INPUT');
    const policy = { kind, cooldownMs: integer(input.cooldownMs || 0, 365 * 86400000), maxFires: input.maxFires === undefined ? (kind === 'once' ? 1 : 1000) : integer(input.maxFires, 10000) };
    if (!policy.maxFires || kind === 'cooldown' && !policy.cooldownMs) fail('INVALID_INPUT');
    const expiresAt = input.expiresAt === undefined ? null : integer(input.expiresAt);
    if (expiresAt !== null && expiresAt <= this.work.now()) fail('INVALID_TIME');
    const destination = identifier(input.deliveryScope || ctx.scopeId);
    if (input.projectId) this.work.projects.get(ctx, input.projectId);
    if (input.triggerType === 'state') this.work.projects.get(ctx, spec.projectId);
    if (input.triggerType === 'event') {
      if (typeof this.work.resolveEvent !== 'function') fail('EVENT_ADAPTER_UNAVAILABLE');
      this.work.owner(ctx, ctx.actorId, `event-source:${spec.source}`);
      this.work.permission(ctx, { ownerId: ctx.actorId, destination, resource: `event-source:${spec.source}`, action: 'event.subscribe', risk: 'L0', args: spec });
    }
    let rule = null;
    if (action.mode === 'rule') {
      const tool = this.work.definition(spec.tool);
      if (typeof tool.validateRule !== 'function' || typeof tool.applyRules !== 'function') fail('RULE_ADAPTER_UNAVAILABLE');
      rule = sync(tool.validateRule(structuredClone(action.rule)));
      json(rule);
    }
    if (action.mode === 'dispatch') object(action.task, ['mode', 'steps', 'allowedTools', 'objective', 'ownerId']);
    const pm = this.work.tx(() => {
      const pmId = id();
      this.db.prepare(`INSERT INTO work_prospectives(pm_id,scope_id,disclosure_scope,owner_id,trigger_type,trigger_spec,intent,action_mode,
        action_spec,project_id,fire_policy,status,priority,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,'active',?,?)`)
        .run(pmId, ctx.scopeId, destination, ctx.actorId, input.triggerType, json(spec), intent, action.mode,
          json(rule || {}), input.projectId || null, json(policy), integer(input.priority || 0, 100), expiresAt);
      this.work.link(ctx, 'prospective', pmId, 'event', source.event_id);
      if (input.projectId) this.work.link(ctx, 'prospective', pmId, 'project', input.projectId);
      if (spec.projectId) this.work.link(ctx, 'prospective', pmId, 'project', spec.projectId);
      if (input.triggerType === 'state') {
        const project = this.work.projects.get(ctx, spec.projectId);
        this.db.prepare('INSERT INTO work_states VALUES(?,?,?)').run(pmId, project.items.filter(item => item.status === 'pending').length, project.revision);
      }
      if (action.mode !== 'rule') {
        const task = this.work.dispatchTask(ctx, { sourceId: source.event_id, title: intent.slice(0, 200), deliveryScope: destination,
          ...(action.mode === 'dispatch' ? action.task : { mode: 'direct', steps: [{ key: 'hint', tool: 'work.notify', args: { text: intent } }] }),
          ...(input.triggerType === 'time' ? { schedule: spec } : {}) }, { requestSuffix: pmId, defer: true, schedule: false });
        this.db.prepare('UPDATE work_prospectives SET task_id=? WHERE pm_id=?').run(task.task_id, pmId);
        this.work.link(ctx, 'task', task.task_id, 'prospective', pmId);
      }
      return this.get(ctx, pmId);
    });
    if (input.triggerType === 'time') this.work.schedule(ctx, this.work.task(ctx, pm.task_id));
    return pm;
  }
  setStatus(ctx, { pmId, expectedRevision, status }) {
    if (!['active', 'paused', 'canceled'].includes(status)) fail('INVALID_INPUT');
    return this.work.tx(() => {
      const pm = this.get(ctx, pmId);
      if (pm.revision !== integer(expectedRevision) || ['completed', 'canceled'].includes(pm.status)) fail('CONFLICT');
      this.db.prepare('UPDATE work_prospectives SET status=?,revision=revision+1 WHERE pm_id=?').run(status, pmId);
      if (status === 'canceled' && pm.task_id) this.work.cancelTask(ctx, pm.task_id);
      return this.get(ctx, pmId);
    });
  }
  assertModule(pm) {
    // Disabling soft triggers must not cancel a deterministic reminder already
    // committed to the existing scheduler. Never exempt model/tool dispatches.
    if (pm.trigger_type === 'time' && pm.action_mode === 'hint' && this.db.prepare(
      'SELECT 1 FROM work_tasks WHERE task_id=? AND scheduler_id IS NOT NULL AND schedule_spec IS NOT NULL'
    ).get(pm.task_id)) return;
    this.work.feature('triggers');
  }
  eligible(ctx, pm) {
    this.work.assert(ctx);
    this.assertModule(pm);
    if (pm.status !== 'active') return false;
    if (pm.expires_at !== null && pm.expires_at <= this.work.now()) {
      this.db.prepare("UPDATE work_prospectives SET status='expired' WHERE pm_id=?").run(pm.pm_id);
      return false;
    }
    if (pm.cooldown_until && pm.cooldown_until > this.work.now()) return false;
    const policy = parsed(pm.fire_policy);
    const { n } = this.db.prepare("SELECT count(*) AS n FROM work_fires WHERE pm_id=? AND status NOT IN ('canceled','failed')").get(pm.pm_id);
    return n < policy.maxFires;
  }
  fire(ctx, pmId, occurrenceKey, eventId = null, run = null) {
    return this.work.tx(() => {
      const pm = this.get(ctx, pmId), key = identifier(occurrenceKey);
      const previous = this.db.prepare('SELECT * FROM work_fires WHERE pm_id=? AND occurrence_key=?').get(pmId, key);
      if (previous) return { ...previous };
      if (!this.eligible(ctx, pm)) return null;
      if (!run && pm.action_mode !== 'rule') run = this.work.enqueueRun(ctx, pm.task_id, key);
      const fireId = id();
      this.db.prepare("INSERT INTO work_fires(fire_id,pm_id,occurrence_key,event_id,run_id,status,fired_at) VALUES(?,?,?,?,?,'pending',?)")
        .run(fireId, pmId, key, eventId, run?.run_id || null, this.work.now());
      this.db.prepare('UPDATE work_prospectives SET cooldown_until=? WHERE pm_id=?').run(this.work.now() + parsed(pm.fire_policy).cooldownMs, pmId);
      return { ...this.db.prepare('SELECT * FROM work_fires WHERE fire_id=?').get(fireId) };
    });
  }
  timeFire(ctx, taskId, run) {
    const pm = this.db.prepare("SELECT * FROM work_prospectives WHERE task_id=? AND trigger_type='time'").get(taskId);
    if (!pm) return null;
    return this.fire(ctx, pm.pm_id, run.occurrence_key, null, run);
  }
  topic(ctx, observation) {
    object(observation, ['sourceId', 'topic', 'entered', 'quoted']);
    this.work.assert(ctx);
    const source = this.work.source(ctx, observation.sourceId);
    if (observation.entered !== true || observation.quoted === true) return [];
    const topic = text(observation.topic, 200).normalize('NFKC').toLocaleLowerCase();
    return this.candidates(ctx, 'topic').flatMap(pm => {
      const spec = parsed(pm.trigger_spec);
      const matches = spec.match === 'exact' ? topic === spec.topic : topic.includes(spec.topic);
      const fire = matches && this.fire(ctx, pm.pm_id, digest(['topic', source.event_id]), source.event_id);
      return fire ? [fire] : [];
    });
  }
  trustedEvent(ctx, eventId) {
    if (typeof this.work.resolveEvent !== 'function') fail('EVENT_ADAPTER_UNAVAILABLE');
    const event = sync(this.work.resolveEvent({ context: ctx, eventId: identifier(eventId) }));
    if (!event || event.verified !== true || event.ownerId !== ctx.actorId || event.scopeId !== ctx.scopeId
      || event.botId !== ctx.botId || event.id !== eventId) fail('UNVERIFIED_EVENT');
    if (event.expiresAt !== undefined && integer(event.expiresAt) <= this.work.now()) fail('EVENT_EXPIRED');
    return event;
  }
  eventPermission(ctx, pm) {
    const spec = parsed(pm.trigger_spec), resource = `event-source:${spec.source}`;
    this.work.owner(ctx, ctx.actorId, resource);
    for (const action of ['event.subscribe', 'event.read']) {
      this.work.permission(ctx, { ownerId: ctx.actorId, destination: pm.disclosure_scope,
        resource, action, risk: 'L0', args: spec });
      this.work.permission(ctx, { ownerId: ctx.actorId, destination: pm.disclosure_scope,
        resource, action, risk: 'L0', args: spec, phase: 'delivery' });
    }
  }
  matchesEvent(pm, event) {
    const spec = parsed(pm.trigger_spec);
    return event.source === spec.source && event.eventType === spec.eventType
      && (!spec.field || event.fields?.[spec.field] === spec.value);
  }
  event(ctx, eventId) {
    this.work.assert(ctx);
    this.work.feature('triggers');
    const event = this.trustedEvent(ctx, eventId);
    return this.candidates(ctx, 'event').flatMap(pm => {
      if (!this.matchesEvent(pm, event)) return [];
      if (pm.expires_at !== null && pm.expires_at <= this.work.now()) { this.eligible(ctx, pm); return []; }
      this.eventPermission(ctx, pm);
      const fire = this.fire(ctx, pm.pm_id, digest(['event', event.source, event.id]), event.id);
      return fire ? [fire] : [];
    });
  }
  candidates(ctx, type) {
    return this.db.prepare("SELECT * FROM work_prospectives WHERE scope_id=? AND owner_id=? AND trigger_type=? AND status='active' ORDER BY priority DESC,pm_id")
      .all(ctx.scopeId, ctx.actorId, type);
  }
  projectState(ctx, projectId, before, after, revision, sourceId) {
    const fires = [];
    for (const pm of this.candidates(ctx, 'state')) {
      if (parsed(pm.trigger_spec).projectId !== projectId) continue;
      const previous = this.db.prepare('SELECT * FROM work_states WHERE pm_id=?').get(pm.pm_id);
      if (previous && previous.version >= revision) continue;
      this.db.prepare('INSERT INTO work_states VALUES(?,?,?) ON CONFLICT(pm_id) DO UPDATE SET value=excluded.value,version=excluded.version').run(pm.pm_id, after, revision);
      if (before > 0 && after === 0) {
        const fire = this.fire(ctx, pm.pm_id, digest(['state', projectId, revision]), sourceId);
        if (fire) fires.push(fire);
      }
    }
    return fires;
  }
  applyToolRules(ctx, tool, occurrenceKey, args) {
    const definition = this.work.definition(tool);
    let normalized = sync(definition.validate(structuredClone(args)));
    const rules = this.toolRules(ctx, tool, occurrenceKey, normalized);
    if (rules.length) {
      if (typeof definition.validateRule !== 'function' || typeof definition.applyRules !== 'function') fail('RULE_ADAPTER_UNAVAILABLE');
      const checked = rules.map(entry => sync(definition.validateRule(structuredClone(entry.rule))));
      normalized = sync(definition.validate(sync(definition.applyRules(structuredClone(normalized), checked))));
    }
    json(normalized);
    return normalized;
  }
  toolRules(ctx, tool, occurrenceKey, args = null) {
    this.work.assert(ctx);
    if (sync(this.work.features()).triggersEnabled === false) return [];
    return this.candidates(ctx, 'tool').flatMap(pm => {
      const spec = parsed(pm.trigger_spec);
      if (spec.tool !== tool) return [];
      if (spec.resource) {
        const definition = this.work.definition(tool);
        const resolved = sync(definition.resolve({ context: ctx, ownerId: ctx.actorId, args: structuredClone(args), destination: ctx.scopeId }));
        if (resolved?.resource !== spec.resource) return [];
      }
      const previous = this.db.prepare('SELECT * FROM work_fires WHERE pm_id=? AND occurrence_key=?').get(pm.pm_id, digest(['tool', occurrenceKey]));
      const fire = previous || this.fire(ctx, pm.pm_id, digest(['tool', occurrenceKey]));
      return fire && pm.action_mode === 'rule' ? [{ pmId: pm.pm_id, fireId: fire.fire_id, rule: parsed(pm.action_spec) }] : [];
    });
  }
  settleToolRules(ctx, tool, occurrenceKey, receiptId) {
    this.work.assert(ctx);
    for (const pm of this.candidates(ctx, 'tool')) {
      if (parsed(pm.trigger_spec).tool !== tool) continue;
      const fire = this.db.prepare("SELECT * FROM work_fires WHERE pm_id=? AND occurrence_key=? AND status='pending'").get(pm.pm_id, digest(['tool', occurrenceKey]));
      if (fire && pm.action_mode === 'rule') this.settle(pm, fire, receiptId);
    }
  }
  failMailSummaryRules(ctx, occurrenceKey) {
    // Internal L0 cleanup must also work after a permission/epoch/disable fence.
    // The random ordinary-read key cannot release another concurrent read.
    this.db.prepare(`UPDATE work_fires SET status='failed' WHERE occurrence_key=? AND status='pending'
      AND run_id IS NULL AND event_id IS NULL AND pm_id IN (
        SELECT pm_id FROM work_prospectives WHERE scope_id=? AND owner_id=? AND trigger_type='tool'
        AND action_mode='rule' AND json_extract(trigger_spec,'$.tool')='mail.read')`)
      .run(digest(['tool', occurrenceKey]), ctx.scopeId, ctx.actorId);
  }
  recoverMailSummaryRules() {
    // Tool-rule fires for executor steps also have a NULL run_id. prepareStep
    // commits each fire and its step atomically, so preserve every matching key,
    // regardless of step/run status (especially an unknown external outcome).
    const executorKeys = new Set(this.db.prepare("SELECT run_id,step_key FROM work_steps WHERE tool='mail.read'").all()
      .map(step => digest(['tool', `${step.run_id}:${step.step_key}`])));
    const pending = this.db.prepare(`SELECT f.fire_id,f.occurrence_key FROM work_fires f
      JOIN work_prospectives p USING(pm_id) WHERE f.status='pending' AND f.run_id IS NULL AND f.event_id IS NULL
      AND p.trigger_type='tool' AND p.action_mode='rule' AND json_extract(p.trigger_spec,'$.tool')='mail.read'`).all();
    for (const fire of pending) {
      if (!executorKeys.has(fire.occurrence_key)) this.db.prepare("UPDATE work_fires SET status='failed' WHERE fire_id=? AND status='pending'").run(fire.fire_id);
    }
  }
  settle(pm, fire, receiptId) {
    this.db.prepare("UPDATE work_fires SET status='completed',receipt=? WHERE fire_id=? AND status='pending'").run(identifier(receiptId), fire.fire_id);
    const policy = parsed(pm.fire_policy);
    const { n } = this.db.prepare("SELECT count(*) AS n FROM work_fires WHERE pm_id=? AND status='completed'").get(pm.pm_id);
    this.db.prepare('UPDATE work_prospectives SET last_fired_at=?,status=? WHERE pm_id=?').run(this.work.now(),
      n >= policy.maxFires ? 'completed' : 'active', pm.pm_id);
  }
  settleRun(ctx, runId, receiptId) {
    for (const fire of this.db.prepare("SELECT * FROM work_fires WHERE run_id=? AND status='pending'").all(runId)) this.settle(this.get(ctx, fire.pm_id), fire, receiptId);
  }
  assertTask(ctx, taskId, runId = null) {
    const pm = this.db.prepare('SELECT * FROM work_prospectives WHERE task_id=?').get(taskId);
    if (!pm) return;
    this.assertModule(pm);
    if (pm.status !== 'active' || pm.expires_at !== null && pm.expires_at <= this.work.now()) fail('CANCELED');
    if (pm.trigger_type === 'event') {
      this.eventPermission(ctx, pm);
      const fire = runId && this.db.prepare('SELECT event_id FROM work_fires WHERE pm_id=? AND run_id=?').get(pm.pm_id, runId);
      if (fire && !this.matchesEvent(pm, this.trustedEvent(ctx, fire.event_id))) fail('UNVERIFIED_EVENT');
    }
  }
}
