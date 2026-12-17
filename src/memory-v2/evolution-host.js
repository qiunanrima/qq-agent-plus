import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { MemoryV2Evolution } from './evolution.js';
import { normalizeEvolutionHostConfig } from './config.js';
import { ForgetJournal } from './forget-journal.js';
import { deletionClosure, replayDeletion } from './store-recovery.js';
import { replayWorkDeletion, workDeletionClosure } from './work-deletion.js';
import { memoryError } from './store.js';

export const EVOLUTION_TOOL_VERSIONS = Object.freeze({ 'mail.read': '1' });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const eventProof = row => digest([row.event_id, row.scope_id, row.actor_id, row.kind, row.content, row.occurred_at]);
const exists = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
const linkedP1Source = (db, entry) => db.prepare('SELECT sources FROM evo_host_forgets WHERE scope_id=? AND memory_id IS NOT NULL')
  .all(entry.scope).some(plan => JSON.parse(plan.sources).some(source => source.type === entry.kind && source.id === entry.target));
const validRef = ref => ref && typeof ref === 'object' && !Array.isArray(ref)
  && Object.keys(ref).every(key => ['type', 'id'].includes(key)) && ['event', 'execution'].includes(ref.type)
  && typeof ref.id === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/u.test(ref.id);
const SCHEMA = `
CREATE TABLE evo_host_binding (singleton INTEGER PRIMARY KEY CHECK(singleton=1), schema_version INTEGER NOT NULL,
  name TEXT NOT NULL, identity TEXT NOT NULL);
CREATE TABLE evo_host_events (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, actor_id TEXT NOT NULL,
  proof TEXT NOT NULL, kind TEXT NOT NULL);
CREATE TABLE evo_host_runs (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, actor_id TEXT NOT NULL,
  source_id TEXT NOT NULL, procedure_id TEXT NOT NULL, spec_id TEXT NOT NULL, tool_versions TEXT NOT NULL,
  outcome TEXT NOT NULL, receipt_id TEXT, occurred_at INTEGER NOT NULL,
  UNIQUE(scope_id,actor_id,source_id,spec_id));
CREATE INDEX evo_host_run_source ON evo_host_runs(source_id);
CREATE TABLE evo_host_forgets (plan_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, actor_id TEXT NOT NULL,
  memory_id TEXT, sources TEXT NOT NULL);
`;

// Trusted application adapter. No model or HTTP body can supply a verified
// event, execution outcome, tool version, reviewer identity or authentication.
// All P3 tables share the P1 backup/transaction boundary, but the independently
// retained journal has its own binding and never enters the P1 deletion walker.
export class MemoryV2EvolutionHost {
  #store;
  #config;
  #authorizeConsole;
  #journalDir;
  #journal = null;
  #domain = null;
  #credentials = new WeakMap();
  #runs = new WeakMap();
  #snapshots = new WeakMap();
  #now;
  #invalidate;
  #state = '';
  #generation = 0;

  constructor({ store, journalDir, config, authorizeConsole = () => null, now = Date.now, invalidate = () => {} }) {
    this.#store = store; this.#journalDir = journalDir; this.#config = config;
    this.#authorizeConsole = authorizeConsole; this.#now = now; this.#invalidate = invalidate;
  }
  #settings() {
    const config = this.#config();
    const p3 = normalizeEvolutionHostConfig(config.memoryV2?.evolution);
    return { ...p3, enabled: config.memoryV2?.enabled === true && p3.enabled };
  }
  sync() {
    let config;
    try { config = this.#settings(); }
    catch (error) { this.#generation++; this.#state = ''; throw error; }
    const state = JSON.stringify(config);
    if (state !== this.#state) { this.#generation++; this.#state = state; }
    const db = this.#store.db;
    if (!this.#domain) {
      // The retained binding is anchored to P1's stable journal identity. Even
      // a backup predating P3 enablement must discover and replay later erasures.
      const manifest = path.join(this.#journalDir, `${this.#store.journal.id}.json`);
      const bound = exists(db, 'evo_host_binding');
      const local = bound ? db.prepare('SELECT * FROM evo_host_binding WHERE singleton=1').get() : null;
      const retained = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')) : null;
      if (bound && (!local || local.schema_version !== 1 || !retained || local.name !== retained.name || local.identity !== retained.identity)) {
        throw memoryError('DELETION_JOURNAL_MISMATCH');
      }
      if (!config.enabled && !bound && !retained) return config;
      this.#journal?.close(); this.#journal = null;
      let binding = retained;
      if (binding) {
        if (binding.version !== 1 || binding.parent !== this.#store.journal.id
          || !/^[a-f0-9-]{36}\.sqlite$/u.test(binding.name) || typeof binding.identity !== 'string') {
          throw memoryError('DELETION_JOURNAL_MISMATCH');
        }
        this.#journal = ForgetJournal.open(path.join(this.#journalDir, binding.name), binding.identity);
      } else {
        fs.mkdirSync(this.#journalDir, { recursive: true, mode: 0o700 });
        const name = `${randomUUID()}.sqlite`;
        this.#journal = ForgetJournal.create(path.join(this.#journalDir, name));
        binding = { version: 1, parent: this.#store.journal.id, name, identity: this.#journal.id };
        const fd = fs.openSync(manifest, 'wx', 0o600);
        try { fs.writeFileSync(fd, JSON.stringify(binding)); fs.fsyncSync(fd); }
        finally { fs.closeSync(fd); }
      }
      if (!bound) this.#store.transaction(() => {
        db.exec(SCHEMA);
        db.prepare('INSERT INTO evo_host_binding VALUES(1,1,?,?)').run(binding.name, binding.identity);
      });
      this.#domain = new MemoryV2Evolution({ db, transaction: fn => this.#store.transaction(fn),
        restoreRequired: Boolean(retained),
        authenticate: token => this.#authenticate(token), resolveEvidence: input => this.#resolve(input),
        now: this.#now, config: () => {
          const current = this.#settings();
          return { enabled: current.enabled, crossScopeEnabled: current.crossScopeEnabled };
        }, deletionJournal: { id: this.#journal.id, record: entries => {
          // Include platform echo tombstones in the SAME durable append. A
          // snapshot from before ingestion has no row from which to recover the
          // platform ID, and a new raw-event UUID must not bypass the deletion.
          // A snapshot can predate this event yet contain older family revisions.
          // Retain their IDs too; the event alone cannot discover that family in
          // such a snapshot. Linked P1 deletions keep their own journal boundary.
          const closures = entries.filter(entry => entry.kind === 'event' && !linkedP1Source(db, entry))
            .map(entry => ({ scope:entry.scope, targets:deletionClosure(db, entry) }));
          const platforms = [...entries, ...closures.flatMap(closure => closure.targets)]
            .filter(entry => entry.kind === 'event').flatMap(entry => {
              const row = db.prepare('SELECT scope_id,platform_id FROM raw_events WHERE event_id=? AND scope_id=?').get(entry.target, entry.scope);
              return row ? [{ scope: row.scope_id, kind: 'platform_event', target: digest([row.scope_id, row.platform_id]) }] : [];
            });
          const derived = closures.flatMap(closure => closure.targets).filter(entry => entry.kind !== 'event');
          const work = closures.flatMap(closure => workDeletionClosure(db, closure.scope,
            closure.targets.map(entry => ({ type:entry.kind, id:entry.target })))
            .filter(target => ['project', 'task', 'prospective'].includes(target.type))
            .map(target => ({ scope:closure.scope, kind:target.type, target:target.id })));
          this.#journal.record([...platforms, ...derived, ...work, ...entries]);
        },
          replayInto: (database, apply) => this.#journal.replayInto(database, (connection, entry) => {
            if (['project', 'task', 'prospective'].includes(entry.kind)) {
              replayWorkDeletion(connection, entry.scope, [{ type:entry.kind, id:entry.target }]);
              return true;
            }
            if (!['event', 'execution'].includes(entry.kind)) return replayDeletion(connection, entry);
            if (apply(connection, entry) !== true) return false;
            // A linked P1 preview may not have reached its own journal append.
            // Keep its source/root frozen so the P1 walker can resume the entire
            // closure, including older non-P3 evidence and scheduler references.
            const linked = linkedP1Source(db, entry);
            if (!linked) this.#eraseSource(entry);
            return true;
          }) } });
    }
    // Every consumer, including disabled inspection, passes restore replay.
    this.#domain?.sync();
    return config;
  }
  close() { this.#generation++; this.#journal?.close(); this.#journal = null; this.#domain = null; }
  #token(ctx, request = null) {
    this.#store.assertContext(ctx, { allowFrozen: true });
    const principal = request ? this.#authorizeConsole(request) : null;
    if (request && (typeof principal !== 'string' || !principal)) throw memoryError('DENIED');
    const token = Object.freeze({});
    this.#credentials.set(token, { ctx, request, principal });
    return token;
  }
  #administrator(ctx, request) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw memoryError('DENIED');
    return this.#token(ctx, request);
  }
  #authenticate(token) {
    const entry = this.#credentials.get(token);
    if (!entry) throw memoryError('DENIED');
    const { ctx, request, principal } = entry;
    this.#store.assertContext(ctx, { allowFrozen: true });
    if (request && this.#authorizeConsole(request) !== principal) throw memoryError('DENIED');
    return { botId: ctx.botId, scopeId: ctx.scopeId, actorId: principal || ctx.actorId, isAdmin: Boolean(request) };
  }
  #resolve({ actor, ref, purpose, scopeId = actor.scopeId }) {
    const db = this.#store.db;
    const scope = db.prepare('SELECT * FROM scopes WHERE scope_id=? AND bot_id=?').get(scopeId, actor.botId);
    if (!scope || (scope.frozen && purpose !== 'deletion')) return null;
    if (purpose !== 'validate' && !actor.isAdmin && scopeId !== actor.scopeId) return null;
    let source, event;
    if (ref.type === 'event') {
      event = db.prepare(`SELECT r.*,h.proof,h.kind AS verified_kind FROM raw_events r
        JOIN evo_host_events h ON h.id=r.event_id AND h.scope_id=r.scope_id AND h.actor_id=r.actor_id
        WHERE r.event_id=? AND r.scope_id=?`).get(ref.id, scopeId);
      if (!event || event.proof !== eventProof(event)) return null;
      const directive = /^以后回复格式[：:]\s*(.{1,500})$/u.exec(event.content);
      const rework = /^返工执行\s+([a-f0-9-]{36})[。！]?$/u.exec(event.content);
      source = { kind: event.verified_kind, occurredAt: event.occurred_at,
        ...(directive ? { directive: { kind: 'procedure_format', outputFormat: directive[1].trim() } } : {}),
        ...(rework ? { directive: { kind: 'rework', runId: rework[1] } } : {}) };
    } else if (ref.type === 'execution') {
      const run = db.prepare('SELECT * FROM evo_host_runs WHERE id=? AND scope_id=?').get(ref.id, scopeId);
      if (!run) return null;
      event = db.prepare(`SELECT r.*,h.proof FROM raw_events r JOIN evo_host_events h ON h.id=r.event_id
        WHERE r.event_id=? AND r.scope_id=? AND r.actor_id=?`).get(run.source_id, scopeId, run.actor_id);
      if (!event || event.proof !== eventProof(event)) return null;
      source = { kind: 'execution', occurredAt: run.occurred_at, outcome: run.outcome,
        procedureId: run.procedure_id, runId: run.id, receiptId: run.receipt_id,
        toolVersions: JSON.parse(run.tool_versions) };
    } else return null;
    if (purpose !== 'validate' && !actor.isAdmin && event.actor_id !== actor.actorId) return null;
    const rules = db.prepare("SELECT selector FROM memory_policy_rules WHERE scope_id=? AND actor_id=? AND rule_type='no_store'")
      .all(scopeId, event.actor_id);
    const normalized = event.content.normalize('NFKC').toLocaleLowerCase();
    if (purpose !== 'deletion' && rules.some(rule => rule.selector === '*' || normalized.includes(rule.selector))) return null;
    return { ...source, type: ref.type, id: ref.id, botId: actor.botId, scopeId, actorId: event.actor_id,
      revision: 1, verified: true, status: 'active' };
  }
  retainEvent(ctx, event) {
    if (!this.sync().enabled) return;
    this.#store.assertContext(ctx);
    // Called only with the row returned by the real ingress/store path. Direct
    // store inserts, model reports and console bodies are never auto-promoted.
    const row = this.#store.db.prepare('SELECT * FROM raw_events WHERE event_id=? AND scope_id=? AND actor_id=?')
      .get(event.event_id, ctx.scopeId, ctx.actorId);
    if (!row || eventProof(row) !== eventProof(event) || !this.#store.canStore(ctx, row.content)) throw memoryError('INVALID_SOURCE');
    // An interaction proves that communication occurred, never that the user's
    // account of a purchase or other real-world action was true.
    const kind = row.kind === 'user' && !/^(?:以后回复格式[：:]|返工执行\s)/u.test(row.content) ? 'interaction' : row.kind;
    this.#store.db.prepare('INSERT OR IGNORE INTO evo_host_events VALUES(?,?,?,?,?)')
      .run(row.event_id, ctx.scopeId, ctx.actorId, eventProof(row), kind);
  }
  sourceList(request, ctx) {
    this.#administrator(ctx, request); this.sync();
    if (!this.#domain) return [];
    const events = this.#store.db.prepare(`SELECT h.id,'event' AS type,h.kind,r.occurred_at AS occurredAt
      FROM evo_host_events h JOIN raw_events r ON r.event_id=h.id WHERE h.scope_id=? AND h.actor_id=?
      ORDER BY r.occurred_at DESC LIMIT 100`).all(ctx.scopeId, ctx.actorId);
    const runs = this.#store.db.prepare(`SELECT id,'execution' AS type,'execution' AS kind,outcome,
      occurred_at AS occurredAt FROM evo_host_runs WHERE scope_id=? AND actor_id=? ORDER BY occurred_at DESC LIMIT 100`)
      .all(ctx.scopeId, ctx.actorId);
    return [...events, ...runs];
  }
  sourceDetails(request, ctx, source) {
    this.#administrator(ctx, request); this.sync(); this.#store.assertContext(ctx);
    if (!validRef(source)) throw memoryError('INVALID_INPUT');
    if (!this.#domain || this.status().blocked) throw memoryError('DELETION_PENDING');
    const actor = this.#authenticate(this.#token(ctx));
    const canonical = this.#resolve({ actor, ref: source, purpose: 'evidence' });
    if (!canonical) throw memoryError('INVALID_SOURCE');
    return source.type === 'event' ? { ...canonical, content: this.#store.db.prepare('SELECT content FROM raw_events WHERE event_id=?').get(source.id).content,
      interpretation: canonical.kind === 'interaction' ? 'Only the communication occurred; claims in its text remain user reports.' : 'Preserve the source classification.' }
      : canonical;
  }
  status() {
    const config = this.sync();
    const blocked = this.#domain && Boolean(this.#store.db.prepare('SELECT blocked FROM evo_meta WHERE singleton=1').get()?.blocked);
    return { ...config, initialized: Boolean(this.#domain), blocked: Boolean(blocked),
      toolVersions: EVOLUTION_TOOL_VERSIONS, journal: 'independently-retained', learning: 'verified-events-and-receipts' };
  }
  actors(scopeId) {
    this.sync();
    if (!this.#domain) return [];
    return this.#store.db.prepare(`SELECT owner_id AS actor FROM evo_families WHERE scope_id=? AND kind!='publication'
      UNION SELECT actor_id AS actor FROM evo_host_forgets WHERE scope_id=?`).all(scopeId, scopeId).map(row => row.actor);
  }
  compile(ctx) {
    const config = this.sync();
    this.#store.assertContext(ctx);
    if (!config.enabled || !this.#domain) return null;
    const token = this.#token(ctx);
    if (config.proceduresEnabled) this.#domain.syncToolVersions(token, EVOLUTION_TOOL_VERSIONS);
    const compiled = this.#domain.compile(token, { maxChars: config.maxContextChars });
    const source = this.#store.db.prepare(`SELECT h.id FROM evo_host_events h JOIN raw_events r ON r.event_id=h.id
      WHERE h.scope_id=? AND h.actor_id=? ORDER BY r.sequence DESC LIMIT 1`).get(ctx.scopeId, ctx.actorId);
    const snapshot = { token, ticket: compiled.ticket, generation: this.#generation, items: compiled.items,
      procedures: [], sourceId: source?.id || null };
    this.#snapshots.set(snapshot, ctx);
    if (config.proceduresEnabled) {
      const chat = this.#domain.loadProcedures(token, { trigger: 'chat', toolVersions: EVOLUTION_TOOL_VERSIONS });
      snapshot.procedures.push(chat.ticket);
      let used = snapshot.items.reduce((n, item) => n + item.text.length, 0);
      for (const procedure of chat.procedures.filter(p => p.explicitFormat)) {
        if (used + procedure.outputFormat.length > config.maxContextChars) continue;
        snapshot.items.push({ text: procedure.outputFormat, domain: 'output_format',
          epistemicType: 'scoped_user_instruction', tense: 'requested_format' });
        used += procedure.outputFormat.length;
      }
    }
    return snapshot;
  }
  assertCurrent(ctx, snapshot) {
    this.#store.assertContext(ctx);
    this.sync();
    if (snapshot) {
      if (this.#snapshots.get(snapshot) !== ctx) throw memoryError('DENIED');
      if (snapshot.generation !== this.#generation) throw memoryError('STALE_EVOLUTION');
      this.#domain.assertCurrent(snapshot.token, snapshot.ticket);
      for (const ticket of snapshot.procedures) this.#domain.assertCurrent(snapshot.token, ticket);
    }
    return true;
  }
  procedures(ctx, snapshot, trigger) {
    if (!snapshot || !this.sync().proceduresEnabled) return [];
    this.assertCurrent(ctx, snapshot);
    this.#domain.syncToolVersions(snapshot.token, EVOLUTION_TOOL_VERSIONS);
    // A tool upgrade intentionally invalidates this turn if anything was paused.
    this.assertCurrent(ctx, snapshot);
    const loaded = this.#domain.loadProcedures(snapshot.token, { trigger, toolVersions: EVOLUTION_TOOL_VERSIONS, includeCandidates: true });
    snapshot.procedures.push(loaded.ticket);
    // Candidate mail recipes can collect real read receipts, but never enter
    // model guidance until independently verified. The supported host recipe
    // is deliberately limited to the actual read-only mail adapter.
    return loaded.procedures.filter(p => p.stage !== 'candidate' || this.#mailRecipe(p)).slice(0, 1);
  }
  #mailRecipe(spec) {
    return spec?.trigger === 'mail_summary' && Array.isArray(spec.steps) && spec.steps.length === 1 && spec.steps[0] === 'mail.read'
      && Array.isArray(spec.preconditions) && !spec.preconditions.length && Array.isArray(spec.effects) && spec.effects.every(effect => effect === 'read')
      && JSON.stringify(spec.toolVersions) === JSON.stringify(EVOLUTION_TOOL_VERSIONS);
  }
  beginExecution(ctx, snapshot, procedure) {
    this.assertCurrent(ctx, snapshot);
    if (!this.#mailRecipe(procedure)) return null;
    const version = this.#store.db.prepare(`SELECT v.* FROM evo_versions v JOIN evo_families f ON f.id=v.family_id
      WHERE v.id=? AND v.is_current=1 AND v.status='active' AND f.bot_id=? AND f.scope_id=? AND f.owner_id=?`)
      .get(procedure.id, ctx.botId, ctx.scopeId, ctx.actorId);
    if (!version) throw memoryError('STALE_EVOLUTION');
    const body = JSON.parse(version.body);
    if (!this.#mailRecipe(body)) throw memoryError('UNSUPPORTED_HOST_PROCEDURE');
    const event = this.#store.db.prepare(`SELECT h.id FROM evo_host_events h JOIN raw_events r ON r.event_id=h.id
      WHERE h.id=? AND h.scope_id=? AND h.actor_id=?`).get(snapshot.sourceId, ctx.scopeId, ctx.actorId);
    if (!event) return null;
    if (this.#store.db.prepare('SELECT 1 FROM evo_host_runs WHERE source_id=? AND spec_id=? AND scope_id=? AND actor_id=?')
      .get(event.id, body.specId, ctx.scopeId, ctx.actorId)) return null;
    const handle = Object.freeze({});
    this.#runs.set(handle, { ctx, snapshot, procedure: { id: version.id, familyId: version.family_id, version: version.version, ...body },
      sourceId: event.id, id: randomUUID() });
    return handle;
  }
  finishExecution(handle, { outcome, receipt } = {}) {
    const run = this.#runs.get(handle);
    if (!run) throw memoryError('DENIED');
    this.#runs.delete(handle);
    const { ctx, snapshot, procedure } = run;
    this.assertCurrent(ctx, snapshot);
    if (!['succeeded', 'failed', 'unknown'].includes(outcome) || (outcome === 'succeeded' && !receipt)) throw memoryError('INVALID_TOOL_RESULT');
    this.#store.transaction(() => {
      this.#store.db.prepare('INSERT INTO evo_host_runs VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(run.id, ctx.scopeId, ctx.actorId, run.sourceId, procedure.id, procedure.specId, JSON.stringify(procedure.toolVersions),
          outcome, receipt ? digest(receipt) : null, this.#now());
      this.#domain.recordProcedureResult(snapshot.token, { familyId: procedure.familyId,
        expectedVersion: procedure.version, source: { type: 'execution', id: run.id } });
    });
    // Only this known, verified local result may renew the turn's tickets. Any
    // unrelated mutation was checked immediately above. No external action is retried.
    const fresh = this.compile(ctx);
    if (JSON.stringify(fresh.items) !== JSON.stringify(snapshot.items)) throw memoryError('STALE_EVOLUTION');
    const mail = this.#domain.loadProcedures(fresh.token, { trigger: 'mail_summary', toolVersions: EVOLUTION_TOOL_VERSIONS, includeCandidates: true });
    fresh.procedures.push(mail.ticket);
    snapshot.token = fresh.token; snapshot.ticket = fresh.ticket; snapshot.procedures = fresh.procedures;
    return { id: run.id, outcome };
  }
  operate(request, ctx, action, input = {}) {
    const administrator = this.#administrator(ctx, request);
    const config = this.sync();
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw memoryError('INVALID_INPUT');
    if (!this.#domain) {
      if (action === 'inspect') return { families: [], baselines: [], pending: [] };
      throw memoryError('DISABLED');
    }
    if (action === 'inspect') return { families: this.status().blocked ? [] : this.#domain.inspect(administrator)
      .filter(f => f.scope_id === ctx.scopeId && (f.owner_id === ctx.actorId || f.kind === 'publication')),
      baselines: this.#store.db.prepare('SELECT id,name FROM evo_baselines WHERE bot_id=? ORDER BY name').all(ctx.botId),
      pending: this.#store.db.prepare(`SELECT h.plan_id AS id,h.memory_id AS memoryId,
        CASE WHEN h.memory_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.memory_id=h.memory_id)
          AND EXISTS (SELECT 1 FROM tombstones t WHERE t.scope_id=h.scope_id AND t.target_type='memory' AND t.target_id=h.memory_id)
          THEN 1 ELSE 0 END AS recoverable
        FROM evo_host_forgets h WHERE h.scope_id=? AND h.actor_id=?`).all(ctx.scopeId, ctx.actorId) };
    const adminActions = new Set(['defineBaseline', 'rollbackGrowth', 'proposePublication', 'reviewPublication']);
    const ownerActions = new Set(['recordGrowth', 'proposeProcedure', 'recordProcedureRework', 'promoteSkill']);
    if (!adminActions.has(action) && !ownerActions.has(action)) throw memoryError('INVALID_INPUT');
    if (!config.proceduresEnabled && ['proposeProcedure', 'promoteSkill'].includes(action)) throw memoryError('PROCEDURES_DISABLED');
    if (action === 'proposeProcedure') {
      if (input.explicitFormat ? !['chat', 'mail_summary'].includes(input.spec?.trigger) : !this.#mailRecipe(input.spec)) throw memoryError('UNSUPPORTED_HOST_PROCEDURE');
      const other = this.#domain.inspect(this.#token(ctx)).some(f => f.kind === 'procedure' && f.id !== input.familyId
        && f.versions.some(v => v.is_current && v.status !== 'revoked' && v.body.trigger === input.spec.trigger));
      if (other) throw memoryError('CONFLICT');
    }
    if (['recordGrowth', 'proposeProcedure'].includes(action) && !this.#store.canStore(ctx, JSON.stringify(input))) throw memoryError('NO_STORE');
    const result = this.#domain[action](adminActions.has(action) ? administrator : this.#token(ctx), input);
    this.#invalidate(null);
    return result;
  }
  planLinkedForget(ctx, plan) {
    this.sync();
    if (!this.#domain) return;
    const sources = plan.targets.filter(target => target.type === 'event' && (
      this.#store.db.prepare('SELECT 1 FROM evo_host_events WHERE id=?').get(target.id)
      || this.#store.db.prepare("SELECT 1 FROM evo_sources WHERE type='event' AND id=?").get(target.id)));
    if (!sources.length) return;
    return this.#planSources(ctx, sources, plan.memoryId);
  }
  assertForgetAvailable(ctx, memoryId) {
    this.sync(); this.#store.assertContext(ctx, { allowFrozen: true });
    if (!this.#domain) return;
    const plan = this.#store.db.prepare('SELECT * FROM evo_host_forgets WHERE scope_id=?').get(ctx.scopeId);
    if (plan && (plan.actor_id !== ctx.actorId || plan.memory_id !== memoryId)) throw memoryError('DELETION_PENDING');
  }
  linkedMemoryId(ctx) {
    this.sync(); this.#store.assertContext(ctx, { allowFrozen: true });
    if (!this.#domain) return null;
    const plan = this.#store.db.prepare('SELECT * FROM evo_host_forgets WHERE scope_id=?').get(ctx.scopeId);
    if (plan && (plan.actor_id !== ctx.actorId || plan.memory_id === null)) throw memoryError('DELETION_PENDING');
    return plan?.memory_id || null;
  }
  #planSources(ctx, sources, memoryId = null) {
    const db = this.#store.db;
    const prior = db.prepare('SELECT plan_id FROM evo_host_forgets WHERE scope_id=? AND actor_id=? AND memory_id IS ?')
      .get(ctx.scopeId, ctx.actorId, memoryId);
    if (prior) return { id: prior.plan_id, status: 'quarantined' };
    const targets = [...sources];
    for (const source of sources.filter(s => s.type === 'event')) {
      for (const run of db.prepare('SELECT id FROM evo_host_runs WHERE source_id=? AND scope_id=? AND actor_id=?')
        .all(source.id, ctx.scopeId, ctx.actorId)) targets.push({ type: 'execution', id: run.id });
    }
    // P1 may be frozen already. Resolving unlinked retained events is still safe
    // using the verified source metadata; ordinary evidence resolution stays shut.
    const plan = this.#domain.planForget(this.#token(ctx), { sources: targets });
    db.prepare('INSERT INTO evo_host_forgets VALUES(?,?,?,?,?)').run(plan.id, ctx.scopeId, ctx.actorId, memoryId, JSON.stringify(targets));
    this.#invalidate(null);
    return plan;
  }
  planSourceForget(request, ctx, sources) {
    this.#administrator(ctx, request); this.sync();
    if (!this.#domain || !Array.isArray(sources) || !sources.length || sources.length > 100
      || !sources.every(validRef)) throw memoryError('INVALID_INPUT');
    this.#store.assertContext(ctx);
    // Validate identity, current event and no-store before freezing readers.
    const actor = this.#authenticate(this.#token(ctx));
    for (const source of sources) {
      if (!this.#resolve({ actor, ref: source, purpose: 'deletion' })) throw memoryError('INVALID_SOURCE');
      if (source.type !== 'event') continue;
      const db = this.#store.db;
      const targets = deletionClosure(db, { scope:ctx.scopeId, kind:'event', target:source.id });
      // Task choice belongs to the ordinary memory/work deletion flow. Include
      // tasks reached through an older revision or a project, not only direct
      // reminder links. A project without tasks can be scrubbed with its source.
      if (targets.some(target => target.kind === 'reminder'
        || target.kind === 'event' && db.prepare('SELECT 1 FROM reminder_links WHERE source_id=? AND scope_id=?').get(target.target, ctx.scopeId))
        || workDeletionClosure(db, ctx.scopeId, targets.map(target => ({ type:target.kind, id:target.target })))
          .some(target => target.type === 'task')) throw memoryError('LINKED_TASK_REQUIRES_MEMORY_DELETE');
    }
    return this.#store.transaction(() => {
      const plan = this.#planSources(ctx, sources);
      this.#store.db.prepare('UPDATE scopes SET frozen=1,cache_epoch=cache_epoch+1 WHERE scope_id=?').run(ctx.scopeId);
      return plan;
    });
  }
  #pending(ctx, memoryId) {
    return this.#store.db.prepare('SELECT * FROM evo_host_forgets WHERE scope_id=? AND actor_id=? AND memory_id IS ?')
      .get(ctx.scopeId, ctx.actorId, memoryId);
  }
  pendingForScope(ctx) {
    this.sync(); this.#store.assertContext(ctx, { allowFrozen: true });
    return Boolean(this.#domain && this.#store.db.prepare('SELECT 1 FROM evo_host_forgets WHERE scope_id=? AND actor_id=?')
      .get(ctx.scopeId, ctx.actorId));
  }
  commitLinkedForget(ctx, memoryId, commitLocal = null) {
    this.sync();
    if (!this.#domain) return commitLocal?.();
    const plan = this.#pending(ctx, memoryId);
    if (!plan) return commitLocal?.();
    let result;
    this.#domain.commitForget(this.#token(ctx), { planId: plan.plan_id }, { complete: () => {
      result = commitLocal?.();
      for (const source of JSON.parse(plan.sources)) {
        if (memoryId === null) this.#eraseSource({ scope: ctx.scopeId, kind: source.type, target: source.id });
        else {
          if (source.type === 'event') this.#store.db.prepare('DELETE FROM evo_host_events WHERE id=? AND scope_id=?').run(source.id, ctx.scopeId);
          this.#store.db.prepare('DELETE FROM evo_host_runs WHERE (id=? OR source_id=?) AND scope_id=?').run(source.id, source.id, ctx.scopeId);
        }
      }
      if (memoryId === null || commitLocal) {
        this.#store.db.prepare('DELETE FROM evo_host_forgets WHERE plan_id=?').run(plan.plan_id);
      }
      if (memoryId === null) {
        this.#store.db.prepare('UPDATE scopes SET frozen=0,cache_epoch=cache_epoch+1 WHERE scope_id=?').run(ctx.scopeId);
      }
    } });
    this.#invalidate(null);
    return result;
  }
  cancelLinkedForget(ctx, memoryId) {
    this.sync();
    if (!this.#domain) return;
    const plan = this.#pending(ctx, memoryId);
    if (!plan) return;
    this.#domain.cancelForget(this.#token(ctx), { planId: plan.plan_id });
    this.#store.db.prepare('DELETE FROM evo_host_forgets WHERE plan_id=?').run(plan.plan_id);
  }
  finishSourceForget(request, ctx, { planId, cancel = false }) {
    this.#administrator(ctx, request); this.sync();
    const plan = this.#store.db.prepare('SELECT * FROM evo_host_forgets WHERE scope_id=? AND actor_id=? AND plan_id=?')
      .get(ctx.scopeId, ctx.actorId, planId);
    if (!plan) throw memoryError('CONFLICT');
    if (plan.memory_id !== null) {
      if (cancel) throw memoryError('DELETION_PENDING');
      if (this.#store.db.prepare('SELECT 1 FROM memories WHERE memory_id=?').get(plan.memory_id)
        || !this.#store.db.prepare("SELECT 1 FROM tombstones WHERE scope_id=? AND target_type='memory' AND target_id=?")
          .get(ctx.scopeId, plan.memory_id)) throw memoryError('LINKED_MEMORY_DELETE_REQUIRED');
      return this.commitLinkedForget(ctx, plan.memory_id, () => {
        this.#store.db.prepare('UPDATE scopes SET frozen=0,cache_epoch=cache_epoch+1 WHERE scope_id=?').run(ctx.scopeId);
        return { deleted: true, externalCleanup: 'delivered messages, backups and storage media require separate cleanup' };
      });
    }
    if (cancel) this.#store.transaction(() => {
      this.cancelLinkedForget(ctx, null);
      this.#store.db.prepare('UPDATE scopes SET frozen=0,cache_epoch=cache_epoch+1 WHERE scope_id=?').run(ctx.scopeId);
    });
    else this.commitLinkedForget(ctx, null);
    this.#invalidate(null);
    return cancel ? { canceled: true } : { deleted: true, externalCleanup: 'delivered messages, backups and storage media require separate cleanup' };
  }
  #eraseSource({ scope, kind, target }) {
    const db = this.#store.db;
    if (kind === 'event') {
      const source = db.prepare('SELECT platform_id FROM raw_events WHERE event_id=? AND scope_id=?').get(target, scope);
      if (source) replayDeletion(db, { scope, kind: 'platform_event', target: digest([scope, source.platform_id]) });
      if (!replayDeletion(db, { scope, kind: 'event', target })) throw memoryError('DELETION_PENDING');
      db.prepare('DELETE FROM evo_host_events WHERE id=? AND scope_id=?').run(target, scope);
      db.prepare('DELETE FROM evo_host_runs WHERE source_id=? AND scope_id=?').run(target, scope);
    } else if (kind === 'execution') db.prepare('DELETE FROM evo_host_runs WHERE id=? AND scope_id=?').run(target, scope);
    else throw memoryError('INVALID_SOURCE');
  }
}
