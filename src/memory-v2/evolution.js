import { createHash, randomUUID } from 'node:crypto';

// P3 domain only: no application config, files, timers, model calls or execution.
// The host supplies a dedicated SQLite connection (or the shared transaction
// boundary) and a SEPARATE ForgetJournal, retained outside restored backups.
// Never add these entities to MemoryV2Store's P1 deletion walker.
//
// Required trusted adapters, all synchronous and fail closed:
// authenticate(context) -> { botId, scopeId, actorId, isAdmin: boolean }
//   Validate an opaque server-created context on EVERY call, not request fields.
// resolveEvidence({ actor, ref: { type, id }, scopeId?, purpose }) -> canonical
//   { type, id, botId, scopeId, actorId, kind, occurredAt, revision, verified:true,
//     status:'active', ... }. Resolve actual retained events/execution records.
//   purpose='validate' is an internal, metadata-only existence/revision check of
//   already linked sources, including approved publications; never return text.
//   kind: interaction | user | setting | fiction | assistant | execution.
//   execution additionally has runId, procedureId, toolVersions, outcome and a
//   verified receiptId (success), or outcome=failed/unknown. A model's assertion,
//   silence or an unconfirmed delivery is NOT a verified success.
//   user directives are parsed/verified by the host, not supplied by a model:
//     { kind:'procedure_format', outputFormat } or { kind:'rework', runId }.
// deletionJournal: { id, record([{scope,kind,target}]), replayInto(db, apply) }.
//   Use a dedicated journal; its event/execution entries are IDs only.
//
// Integration order: sync() before consumers; compile()/loadProcedures() only
// for an authenticated turn; assertCurrent() immediately before use AND send.
// planForget() BEFORE deleting source records, commitForget() before reopening
// readers; then complete the host's source/index/queue deletion. Replay the
// independently retained journal on restore BEFORE enabling any consumer.
// Deleting here redacts this domain, not source storage or delivered messages.

export const EVOLUTION_DEFAULTS = Object.freeze({ enabled: false, graduated: false, crossScopeEnabled: false });
export const EVOLUTION_RULES = Object.freeze({ version: 'p3.1', minDays: 3, minSpanDays: 14,
  maxTendencyChange: 0.1, tendencyStep: 0.02, procedureSuccesses: 2, failureLimit: 2 });
const DAY = 86400000;
const DOMAINS = ['knowledge', 'capability', 'habit', 'tendency', 'relationship'];
const CATEGORIES = { general_knowledge: 'knowledge', verified_capability: 'capability',
  abstract_habit: 'habit', bounded_tendency: 'tendency' };
const own = (o, k) => Object.hasOwn(o, k);
const hash = value => createHash('sha256').update(value).digest('hex');
const keyOf = s => JSON.stringify([s.scopeId, s.type, s.id]);
// Store only a digest of verification metadata. A receipt, directive or scene
// changing without a correctly bumped upstream revision must still fence use.
const proofOf = s => hash(JSON.stringify([s.type, s.id, s.botId, s.scopeId, s.actorId, s.kind,
  s.occurredAt, s.revision, s.status, s.verified, s.runId ?? null, s.procedureId ?? null,
  s.outcome ?? null, s.receiptId ?? null, s.sceneId ?? null,
  s.directive?.kind ?? null, s.directive?.runId ?? null, s.directive?.outputFormat ?? null,
  s.toolVersions ? Object.entries(s.toolVersions).sort(([a], [b]) => a.localeCompare(b)) : null]));
const fail = code => { throw Object.assign(new Error(`memory-v2-evolution: ${code}`), { code }); };
function object(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !keys.includes(key))) fail('INVALID_INPUT');
  return value;
}
function text(value, max = 1000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u0008]/u.test(value)) fail('INVALID_INPUT');
  if (/\b(?:Bearer\s+\S+|sk-[a-z0-9_-]{12,}|(?:api[_ -]?key|password|access[_ -]?token|authorization)\s*[:=]\s*\S+)/iu.test(value)) fail('SENSITIVE_CONTENT');
  return value.trim();
}
const identifier = value => text(value, 160);
function count(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail('INVALID_INPUT');
  return value;
}
function list(value, max = 20) {
  if (!Array.isArray(value) || value.length > max) fail('INVALID_INPUT');
  return value;
}
function syncValue(value) {
  if (value?.then) fail('ASYNC_ADAPTER');
  return value;
}
function ref(value) {
  object(value, ['type', 'id']);
  if (!['event', 'execution'].includes(value.type)) fail('INVALID_SOURCE');
  return { type: value.type, id: identifier(value.id) };
}
function tools(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 20) fail('INVALID_INPUT');
  return Object.fromEntries(Object.keys(value).sort().map(k => [identifier(k), text(value[k], 100)]));
}
export function normalizeEvolutionConfig(value = {}) {
  object(value, Object.keys(EVOLUTION_DEFAULTS));
  if (Object.values(value).some(v => typeof v !== 'boolean')) fail('INVALID_CONFIG');
  return { ...EVOLUTION_DEFAULTS, ...value };
}

const SCHEMA = `
CREATE TABLE evo_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), schema_version INTEGER NOT NULL,
  journal_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0 CHECK(blocked IN (0,1)));
CREATE TABLE evo_baselines (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, name TEXT NOT NULL,
  body TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(bot_id,name));
CREATE TABLE evo_families (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('growth','procedure','publication')),
  bot_id TEXT NOT NULL, scope_id TEXT NOT NULL, owner_id TEXT NOT NULL, name TEXT NOT NULL, domain TEXT NOT NULL,
  baseline_id TEXT REFERENCES evo_baselines(id), UNIQUE(kind,bot_id,scope_id,owner_id,name));
CREATE TABLE evo_versions (id TEXT PRIMARY KEY, family_id TEXT NOT NULL REFERENCES evo_families(id),
  version INTEGER NOT NULL CHECK(version>0), is_current INTEGER NOT NULL CHECK(is_current IN (0,1)),
  status TEXT NOT NULL, body TEXT NOT NULL, rule_version TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(family_id,version));
CREATE UNIQUE INDEX evo_current ON evo_versions(family_id) WHERE is_current=1;
CREATE TABLE evo_sources (scope_id TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('event','execution')),
  id TEXT NOT NULL, bot_id TEXT NOT NULL, actor_id TEXT NOT NULL, kind TEXT NOT NULL,
  occurred_at INTEGER NOT NULL, revision INTEGER NOT NULL, proof_hash TEXT NOT NULL, PRIMARY KEY(scope_id,type,id));
CREATE TABLE evo_links (version_id TEXT NOT NULL REFERENCES evo_versions(id), scope_id TEXT NOT NULL,
  type TEXT NOT NULL, source_id TEXT NOT NULL, role TEXT NOT NULL,
  PRIMARY KEY(version_id,scope_id,type,source_id,role));
CREATE INDEX evo_parents ON evo_links(scope_id,type,source_id);
CREATE TABLE evo_observations (id TEXT PRIMARY KEY, family_id TEXT NOT NULL REFERENCES evo_families(id),
  scope_id TEXT NOT NULL, type TEXT NOT NULL, source_id TEXT NOT NULL, behavior TEXT NOT NULL,
  polarity TEXT NOT NULL CHECK(polarity IN ('support','counter')), direction INTEGER NOT NULL CHECK(direction IN (-1,1)),
  eligible INTEGER NOT NULL DEFAULT 1 CHECK(eligible IN (0,1)), UNIQUE(family_id,scope_id,type,source_id));
CREATE TABLE evo_specs (id TEXT PRIMARY KEY, family_id TEXT NOT NULL REFERENCES evo_families(id),
  scope_id TEXT NOT NULL, type TEXT NOT NULL, source_id TEXT NOT NULL, body TEXT NOT NULL, sequence INTEGER NOT NULL);
CREATE TABLE evo_trials (id TEXT PRIMARY KEY, family_id TEXT NOT NULL REFERENCES evo_families(id),
  spec_id TEXT NOT NULL REFERENCES evo_specs(id) ON DELETE CASCADE, scope_id TEXT NOT NULL,
  type TEXT NOT NULL, source_id TEXT NOT NULL, run_id TEXT NOT NULL, outcome TEXT NOT NULL,
  sequence INTEGER NOT NULL, feedback_scope TEXT, feedback_id TEXT,
  UNIQUE(family_id,run_id), UNIQUE(family_id,scope_id,type,source_id));
CREATE TABLE evo_tombstones (scope_id TEXT NOT NULL, type TEXT NOT NULL, source_id TEXT NOT NULL,
  PRIMARY KEY(scope_id,type,source_id));
CREATE TABLE evo_forget_plans (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, scope_id TEXT NOT NULL,
  actor_id TEXT NOT NULL, sources TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','committing','completed')));
`;

export class MemoryV2Evolution {
  #db;
  #authenticate;
  #resolve;
  #journal;
  #config;
  #now;
  #ready = false;
  #state = '';
  #generation = 0;
  #tickets = new WeakMap();
  #transaction;
  #restoreRequired;

  constructor({ db, authenticate, resolveEvidence, deletionJournal, config = () => ({}), now = Date.now,
    transaction, restoreRequired = false } = {}) {
    if (!db?.prepare || !db?.exec || typeof authenticate !== 'function' || typeof resolveEvidence !== 'function'
      || !deletionJournal?.id || typeof deletionJournal.record !== 'function'
      || typeof deletionJournal.replayInto !== 'function' || typeof config !== 'function'
      || typeof now !== 'function') fail('ADAPTER_REQUIRED');
    this.#db = db; this.#authenticate = authenticate; this.#resolve = resolveEvidence;
    this.#journal = deletionJournal; this.#config = config; this.#now = now;
    this.#transaction = transaction;
    this.#restoreRequired = restoreRequired === true;
  }

  #tx(fn) {
    if (this.#transaction) return syncValue(this.#transaction(fn));
    this.#db.exec('BEGIN IMMEDIATE');
    try { const result = syncValue(fn()); this.#db.exec('COMMIT'); return result; }
    catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  #exists() { return Boolean(this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evo_meta'").get()); }
  #meta() { return this.#db.prepare('SELECT * FROM evo_meta WHERE singleton=1').get(); }
  #bump() { this.#db.prepare('UPDATE evo_meta SET revision=revision+1 WHERE singleton=1').run(); }
  #actor(context) {
    let a;
    try { a = syncValue(this.#authenticate(context)); } catch { fail('DENIED'); }
    if (!a || typeof a.isAdmin !== 'boolean') fail('DENIED');
    return Object.freeze({ botId: identifier(a.botId), scopeId: identifier(a.scopeId),
      actorId: identifier(a.actorId), isAdmin: a.isAdmin });
  }
  #admin(a) { if (!a.isAdmin) fail('DENIED'); }

  // Safe to call on every config transition. Never-enabled, disabled instances
  // perform no DDL. Graduation does not enable runtime or cross-scope reading.
  sync() {
    let config;
    try { config = normalizeEvolutionConfig(syncValue(this.#config())); }
    catch { this.#generation++; this.#state = ''; fail('INVALID_CONFIG'); }
    const state = JSON.stringify([config.enabled, config.crossScopeEnabled]);
    if (state !== this.#state) { this.#generation++; this.#state = state; }
    if (!this.#ready && (config.enabled || this.#exists() || this.#restoreRequired)) {
      if (this.#db.prepare('PRAGMA foreign_keys').get().foreign_keys !== 1) fail('FOREIGN_KEYS_REQUIRED');
      this.#tx(() => {
        if (!this.#exists()) {
          this.#db.exec(SCHEMA);
          this.#db.prepare('INSERT INTO evo_meta(singleton,schema_version,journal_id) VALUES(1,2,?)').run(this.#journal.id);
        }
        const meta = this.#meta();
        if (meta.schema_version !== 2) fail('UNSUPPORTED_SCHEMA');
        if (meta.journal_id !== this.#journal.id) fail('DELETION_JOURNAL_MISMATCH');
      });
      // Replay must finish before #ready is set, even while runtime is disabled.
      syncValue(this.#journal.replayInto(this.#db, (_db, entry) => {
        if (!['event', 'execution'].includes(entry.kind)) return false;
        this.#erase({ scopeId: identifier(entry.scope), type: entry.kind, id: identifier(entry.target) });
        return true;
      }));
      this.#ready = true;
    }
    return config;
  }
  #access(context, { write = false, maintenance = false, allowPending = false } = {}) {
    const actor = this.#actor(context), config = this.sync();
    if (write && !maintenance && !config.enabled) fail('DISABLED');
    if (!this.#ready) return { actor, config, empty: true };
    if (!allowPending && this.#meta().blocked) fail('DELETION_PENDING');
    return { actor, config, empty: false };
  }
  status(context) {
    const { actor, config, empty } = this.#access(context, { maintenance: true, allowPending: true });
    this.#admin(actor);
    return { ...config, initialized: !empty, blocked: !empty && Boolean(this.#meta().blocked),
      ruleVersion: EVOLUTION_RULES.version };
  }
  #family(a, id, { admin = false } = {}) {
    const f = this.#db.prepare('SELECT * FROM evo_families WHERE id=? AND bot_id=?').get(identifier(id), a.botId);
    if (!f || (!(admin && a.isAdmin) && (f.scope_id !== a.scopeId || f.owner_id !== a.actorId))) fail('DENIED');
    return f;
  }
  #current(familyId) { return this.#db.prepare('SELECT * FROM evo_versions WHERE family_id=? AND is_current=1').get(familyId); }
  #cas(familyId, expectedVersion) {
    const current = this.#current(familyId);
    if ((current?.version ?? 0) !== count(expectedVersion)) fail('CONFLICT');
    return current;
  }
  #newFamily(a, kind, name, domain, baselineId = null) {
    const id = randomUUID();
    this.#db.prepare('INSERT INTO evo_families VALUES(?,?,?,?,?,?,?,?)')
      .run(id, kind, a.botId, a.scopeId, a.actorId, name, domain, baselineId);
    return this.#family(a, id);
  }
  #links(id) {
    return this.#db.prepare(`SELECT s.*, l.role FROM evo_links l JOIN evo_sources s
      ON s.scope_id=l.scope_id AND s.type=l.type AND s.id=l.source_id WHERE l.version_id=?
      ORDER BY s.scope_id,s.type,s.id,l.role`).all(id).map(s => ({ scopeId: s.scope_id, type: s.type,
      id: s.id, botId: s.bot_id, actorId: s.actor_id, kind: s.kind, occurredAt: s.occurred_at,
      revision: s.revision, proofHash: s.proof_hash, role: s.role }));
  }
  #version(f, status, body, sources = []) {
    const current = this.#current(f.id), id = randomUUID(), version = (current?.version ?? 0) + 1;
    this.#db.prepare('UPDATE evo_versions SET is_current=0 WHERE family_id=? AND is_current=1').run(f.id);
    this.#db.prepare('INSERT INTO evo_versions VALUES(?,?,?,?,?,?,?,?)')
      .run(id, f.id, version, 1, status, JSON.stringify(body), EVOLUTION_RULES.version, count(this.#now()));
    for (const s of sources) this.#db.prepare('INSERT OR IGNORE INTO evo_links VALUES(?,?,?,?,?)')
      .run(id, s.scopeId, s.type, s.id, s.role || 'evidence');
    this.#bump();
    return { id, familyId: f.id, version, status, ...body };
  }
  #tombstoned(s) {
    return Boolean(this.#db.prepare('SELECT 1 FROM evo_tombstones WHERE scope_id=? AND type=? AND source_id=?')
      .get(s.scopeId, s.type, s.id));
  }
  #resolveSource(a, input, purpose = 'evidence', scopeId) {
    const r = ref(input);
    let s;
    try { s = syncValue(this.#resolve({ actor: a, ref: r, purpose, ...(scopeId ? { scopeId } : {}) })); }
    catch { fail('EVIDENCE_UNAVAILABLE'); }
    if (!s || s.verified !== true || s.status !== 'active' || s.id !== r.id || s.type !== r.type) fail('INVALID_SOURCE');
    s = { ...s, botId: identifier(s.botId), scopeId: identifier(s.scopeId), actorId: identifier(s.actorId),
      revision: count(s.revision), occurredAt: count(s.occurredAt) };
    if (s.botId !== a.botId || s.occurredAt > this.#now() || (scopeId && scopeId !== s.scopeId)) fail('DENIED');
    if (purpose !== 'validate' && !a.isAdmin && (s.scopeId !== a.scopeId || s.actorId !== a.actorId)) fail('DENIED');
    if (this.#tombstoned(s)) fail('DELETED_SOURCE');
    return s;
  }
  #rememberSource(s) {
    const prior = this.#db.prepare('SELECT * FROM evo_sources WHERE scope_id=? AND type=? AND id=?').get(s.scopeId, s.type, s.id);
    if (prior && prior.proof_hash !== proofOf(s)) fail('SOURCE_CHANGED');
    this.#db.prepare('INSERT OR IGNORE INTO evo_sources VALUES(?,?,?,?,?,?,?,?,?)')
      .run(s.scopeId, s.type, s.id, s.botId, s.actorId, s.kind, s.occurredAt, s.revision, proofOf(s));
  }
  #live(a, sources) {
    if (!sources.length) return false;
    return sources.every(old => {
      try {
        const s = this.#resolveSource(a, { type: old.type, id: old.id }, 'validate', old.scopeId);
        return s.revision === old.revision && proofOf(s) === old.proofHash;
      } catch { return false; }
    });
  }
  #real(s) {
    if (!(s.type === 'event' && s.kind === 'interaction') && !(s.type === 'execution' && s.kind === 'execution'
      && s.outcome === 'succeeded' && typeof s.receiptId === 'string' && s.receiptId.trim())) fail('UNSUPPORTED_EVIDENCE');
  }
  provenance(context, source, { sceneId = null } = {}) {
    const { actor, config, empty } = this.#access(context);
    if (empty || !config.enabled) fail('DISABLED');
    const s = this.#resolveSource(actor, source);
    if (s.kind === 'fiction' && (!sceneId || s.sceneId !== sceneId)) fail('FICTION_SCENE_REQUIRED');
    const types = { setting: ['character_setting', 'fictional_background', false],
      fiction: ['shared_fiction', 'within_scene', false], interaction: ['real_interaction', 'occurred', true],
      execution: ['tool_execution', s.outcome === 'succeeded' ? 'confirmed_result' : 'unconfirmed_result', s.outcome === 'succeeded' && Boolean(s.receiptId)],
      user: ['user_report', 'reported', false], assistant: ['assistant_utterance', 'said', false] };
    const classification = types[s.kind];
    if (!classification) fail('UNSUPPORTED_EVIDENCE');
    return { type: classification[0], tense: classification[1], actual: classification[2], occurredAt: s.occurredAt };
  }

  defineBaseline(context, input) {
    const { actor } = this.#access(context, { write: true }); this.#admin(actor);
    object(input, ['name', 'text', 'tendencies']);
    const name = identifier(input.name), content = text(input.text, 4000), tendencies = input.tendencies ?? {};
    if (!tendencies || typeof tendencies !== 'object' || Array.isArray(tendencies) || Object.keys(tendencies).length > 20) fail('INVALID_INPUT');
    for (const [k, v] of Object.entries(tendencies)) {
      identifier(k); if (!Number.isFinite(v) || v < -1 || v > 1) fail('INVALID_INPUT');
    }
    return this.#tx(() => {
      if (this.#db.prepare('SELECT 1 FROM evo_baselines WHERE bot_id=? AND name=?').get(actor.botId, name)) fail('CONFLICT');
      const id = randomUUID();
      this.#db.prepare('INSERT INTO evo_baselines VALUES(?,?,?,?,?)')
        .run(id, actor.botId, name, JSON.stringify({ text: content, tendencies }), count(this.#now()));
      this.#bump(); return { id, name };
    });
  }
  #observations(familyId) {
    return this.#db.prepare(`SELECT o.*,o.rowid AS ordinal,s.bot_id,s.actor_id,s.kind,s.occurred_at,s.revision,s.proof_hash
      FROM evo_observations o JOIN evo_sources s ON s.scope_id=o.scope_id AND s.type=o.type AND s.id=o.source_id
      WHERE o.family_id=? AND o.eligible=1 ORDER BY s.occurred_at,o.rowid`).all(familyId);
  }
  #observationSource(o) { return { scopeId: o.scope_id, type: o.type, id: o.source_id, botId: o.bot_id,
    actorId: o.actor_id, kind: o.kind, occurredAt: o.occurred_at, revision: o.revision, proofHash: o.proof_hash }; }
  #growth(f, reason) {
    const observations = this.#observations(f.id);
    const supports = observations.filter(o => o.polarity === 'support'), counters = observations.filter(o => o.polarity === 'counter');
    const days = rows => new Set(rows.map(o => Math.floor(o.occurred_at / DAY))).size;
    const supportDays = days(supports), counterDays = days(counters);
    const windowStart = supports[0]?.occurred_at ?? null, windowEnd = supports.at(-1)?.occurred_at ?? null;
    const spanDays = windowStart === null ? 0 : (windowEnd - windowStart) / DAY;
    const confidence = Math.min(0.95, supportDays / (supportDays + counterDays + 2));
    // Quorum belongs to each exact proposed behavior, not its family label.
    // Otherwise three old successes could certify an unrelated new sentence.
    const behaviors = [...new Set(supports.map(o => o.behavior))].filter(behavior => {
      const rows = supports.filter(o => o.behavior === behavior), n = days(rows);
      return n >= EVOLUTION_RULES.minDays && (rows.at(-1).occurred_at - rows[0].occurred_at) / DAY >= EVOLUTION_RULES.minSpanDays
        && n / (n + counterDays + 2) >= 0.6;
    });
    const active = behaviors.length > 0;
    // At most one vote per day and one bounded adjustment per 30 evidence days
    // of elapsed time. Same-day bursts cannot flip direction or accelerate it.
    const daily = new Map();
    for (const o of [...supports].sort((a, b) => a.ordinal - b.ordinal)) {
      const day = Math.floor(o.occurred_at / DAY);
      if (behaviors.includes(o.behavior) && !daily.has(day)) daily.set(day, o);
    }
    let change = 0, adjusted = null, seen = 0, first = null;
    if (f.domain === 'tendency' && active) for (const [day, o] of [...daily].sort(([a], [b]) => a - b)) {
      first ??= day; seen++;
      if (seen < EVOLUTION_RULES.minDays || day - first < EVOLUTION_RULES.minSpanDays || (adjusted !== null && day - adjusted < 30)) continue;
      change = Math.max(-EVOLUTION_RULES.maxTendencyChange, Math.min(EVOLUTION_RULES.maxTendencyChange,
        Math.round((change + o.direction * EVOLUTION_RULES.tendencyStep) * 100) / 100));
      adjusted = day;
    }
    return this.#version(f, active ? 'active' : supports.length ? 'candidate' : 'revoked', {
      domain: f.domain, baselineRef: f.baseline_id, behaviors,
      counterexamples: [...new Set(counters.map(o => o.behavior))], supportDays, counterDays, confidence,
      stability: spanDays, windowStart, windowEnd, change, reason,
      observationIds: observations.map(o => o.id)
    }, observations.map(o => this.#observationSource(o)));
  }
  recordGrowth(context, input) {
    const { actor } = this.#access(context, { write: true });
    object(input, ['familyId', 'name', 'domain', 'baselineId', 'source', 'behavior', 'polarity', 'direction', 'expectedVersion']);
    const behavior = text(input.behavior, 500), polarity = input.polarity ?? 'support', direction = input.direction ?? 1;
    if (!['support', 'counter'].includes(polarity) || ![-1, 1].includes(direction)) fail('INVALID_INPUT');
    return this.#tx(() => {
      const source = this.#resolveSource(actor, input.source); this.#real(source);
      // Admin privilege is not a shortcut for moving local evidence elsewhere.
      if (source.scopeId !== actor.scopeId || source.actorId !== actor.actorId) fail('DENIED');
      let f;
      if (input.familyId) f = this.#family(actor, input.familyId);
      else {
        if (!DOMAINS.includes(input.domain)) fail('PROTECTED_DOMAIN');
        const baseline = this.#db.prepare('SELECT id FROM evo_baselines WHERE id=? AND bot_id=?').get(identifier(input.baselineId), actor.botId);
        if (!baseline) fail('INVALID_BASELINE');
        const name = identifier(input.name);
        if (this.#db.prepare("SELECT 1 FROM evo_families WHERE kind='growth' AND bot_id=? AND scope_id=? AND owner_id=? AND name=?")
          .get(actor.botId, actor.scopeId, actor.actorId, name)) fail('CONFLICT');
        f = this.#newFamily(actor, 'growth', name, input.domain, baseline.id);
      }
      if (f.kind !== 'growth') fail('INVALID_INPUT');
      this.#cas(f.id, input.expectedVersion);
      const duplicate = this.#db.prepare('SELECT * FROM evo_observations WHERE family_id=? AND scope_id=? AND type=? AND source_id=?')
        .get(f.id, source.scopeId, source.type, source.id);
      if (duplicate) {
        if (duplicate.behavior !== behavior || duplicate.polarity !== polarity || duplicate.direction !== direction) fail('CONFLICT');
        const c = this.#current(f.id); return { id: c.id, familyId: f.id, version: c.version, status: c.status, duplicate: true };
      }
      this.#rememberSource(source);
      this.#db.prepare('INSERT INTO evo_observations VALUES(?,?,?,?,?,?,?,?,1)')
        .run(randomUUID(), f.id, source.scopeId, source.type, source.id, behavior, polarity, direction);
      return this.#growth(f, 'observation');
    });
  }
  rollbackGrowth(context, { familyId, targetVersion, expectedVersion }) {
    const { actor, empty } = this.#access(context, { maintenance: true }); this.#admin(actor);
    if (empty) fail('NOT_FOUND');
    return this.#tx(() => {
      const f = this.#family(actor, familyId, { admin: true });
      if (f.kind !== 'growth') fail('INVALID_INPUT');
      this.#cas(f.id, expectedVersion); count(targetVersion);
      const target = targetVersion ? this.#db.prepare('SELECT * FROM evo_versions WHERE family_id=? AND version=?').get(f.id, targetVersion) : null;
      if (targetVersion && (!target || target.status === 'redacted' || !this.#live(actor, this.#links(target.id)))) fail('REDACTED_VERSION');
      const selected = new Set(target ? JSON.parse(target.body).observationIds : []);
      for (const o of this.#db.prepare('SELECT id FROM evo_observations WHERE family_id=?').all(f.id)) {
        this.#db.prepare('UPDATE evo_observations SET eligible=? WHERE id=?').run(selected.has(o.id) ? 1 : 0, o.id);
      }
      return this.#growth(f, 'admin_compensation');
    });
  }

  proposePublication(context, input) {
    const { actor, config } = this.#access(context, { write: true });
    if (!config.crossScopeEnabled) fail('CROSS_SCOPE_DISABLED');
    object(input, ['growthIds', 'category', 'text']);
    if (!own(CATEGORIES, input.category)) fail('INVALID_INPUT');
    const content = text(input.text, 500), ids = list(input.growthIds, 20);
    if (!ids.length || new Set(ids).size !== ids.length) fail('INVALID_INPUT');
    return this.#tx(() => {
      const sources = [];
      for (const id of ids) {
        const v = this.#db.prepare('SELECT * FROM evo_versions WHERE id=? AND is_current=1').get(identifier(id));
        if (!v || v.status !== 'active') fail('GROWTH_NOT_ACTIVE');
        const f = this.#family(actor, v.family_id, { admin: true });
        if (f.kind !== 'growth' || f.domain !== CATEGORIES[input.category]) fail('PROTECTED_DOMAIN');
        const parents = this.#links(v.id);
        if (!this.#live(actor, parents)) fail('SOURCE_CHANGED');
        sources.push(...parents);
      }
      if (['abstract_habit', 'bounded_tendency'].includes(input.category) && new Set(sources.map(s => s.scopeId)).size < 2) fail('CROSS_SCENARIO_REQUIRED');
      if (input.category === 'verified_capability' && sources.filter(s => s.kind === 'execution').length < 2) fail('UNSUPPORTED_EVIDENCE');
      const f = this.#newFamily(actor, 'publication', randomUUID(), CATEGORIES[input.category]);
      return this.#version(f, 'pending_review', { text: content, category: input.category,
        contentHash: hash(content), growthIds: ids }, sources);
    });
  }
  reviewPublication(context, input) {
    const { actor, config, empty } = this.#access(context, { maintenance: true }); this.#admin(actor);
    if (empty) fail('NOT_FOUND');
    object(input, ['familyId', 'expectedVersion', 'decision', 'contentHash', 'review']);
    if (!['approve', 'reject'].includes(input.decision)) fail('INVALID_INPUT');
    return this.#tx(() => {
      const f = this.#family(actor, input.familyId, { admin: true }), v = this.#cas(f.id, input.expectedVersion);
      if (f.kind !== 'publication' || v.status !== 'pending_review') fail('CONFLICT');
      const body = JSON.parse(v.body), sources = this.#links(v.id);
      if (input.contentHash !== body.contentHash) fail('CONTENT_CHANGED');
      if (input.decision === 'approve') {
        if (!config.enabled || !config.crossScopeEnabled) fail('CROSS_SCOPE_DISABLED');
        object(input.review, ['privacy', 'generality', 'narrative']);
        // This is an explicit human content-review attestation bound to the
        // exact natural-language bytes, not an automatic enum anonymizer.
        if (input.review.privacy !== 'no_private_facts' || input.review.generality !== 'reusable'
          || input.review.narrative !== 'no_identifying_events_or_phrasing') fail('CONTENT_REVIEW_REQUIRED');
        if (!this.#live(actor, sources)) fail('SOURCE_CHANGED');
        for (const id of body.growthIds) {
          const growth = this.#db.prepare('SELECT status,is_current FROM evo_versions WHERE id=?').get(id);
          if (!growth?.is_current || growth.status !== 'active') fail('SOURCE_CHANGED');
        }
      }
      return this.#version(f, input.decision === 'approve' ? 'approved' : 'rejected',
        { ...body, reviewerId: actor.actorId, reviewedAt: count(this.#now()) }, sources);
    });
  }

  #procedureSpec(input) {
    object(input, ['trigger', 'preconditions', 'steps', 'outputFormat', 'fallback', 'toolVersions', 'effects']);
    const spec = { trigger: identifier(input.trigger), preconditions: list(input.preconditions).map(s => text(s, 300)),
      steps: list(input.steps).map(s => text(s, 500)), outputFormat: text(input.outputFormat, 500),
      fallback: text(input.fallback, 500), toolVersions: tools(input.toolVersions),
      effects: [...new Set(list(input.effects, 4))].sort() };
    if (spec.effects.some(effect => !['read', 'send', 'delete', 'permission'].includes(effect))) fail('INVALID_INPUT');
    return spec;
  }
  #procedure(f, spec, reason, { paused = false, skill = false, extraSources = [] } = {}) {
    const trials = this.#db.prepare('SELECT * FROM evo_trials WHERE family_id=? AND spec_id=? ORDER BY sequence,id').all(f.id, spec.id);
    const body = JSON.parse(spec.body), sources = [...extraSources];
    const source = this.#db.prepare('SELECT * FROM evo_sources WHERE scope_id=? AND type=? AND id=?').get(spec.scope_id, spec.type, spec.source_id);
    if (!source) fail('INVALID_SOURCE');
    const convert = s => ({ scopeId: s.scope_id, type: s.type, id: s.id });
    sources.push({ ...convert(source), role: 'specification' });
    let successCount = 0, failStreak = 0;
    for (const trial of trials) {
      if (trial.outcome === 'succeeded') { successCount++; failStreak = 0; }
      else if (trial.outcome === 'failed' || trial.outcome === 'rejected') failStreak++;
      sources.push({ scopeId: trial.scope_id, type: trial.type, id: trial.source_id, role: 'execution' });
      if (trial.feedback_id) sources.push({ scopeId: trial.feedback_scope, type: 'event', id: trial.feedback_id, role: 'rework' });
    }
    const rework = trials.some(t => t.outcome === 'rejected');
    const verified = !rework && (body.explicitFormat || successCount >= EVOLUTION_RULES.procedureSuccesses);
    const status = paused || rework || failStreak >= EVOLUTION_RULES.failureLimit || trials.some(t => t.outcome === 'unknown') ? 'paused' : 'active';
    return this.#version(f, status, { ...body, specId: spec.id, successCount, failStreak,
      stage: skill && verified ? 'skill' : verified ? 'verified' : 'candidate', reason }, sources);
  }
  proposeProcedure(context, input) {
    const { actor } = this.#access(context, { write: true });
    object(input, ['familyId', 'name', 'domain', 'source', 'spec', 'expectedVersion', 'explicitFormat']);
    const spec = this.#procedureSpec(input.spec), explicitFormat = input.explicitFormat === true;
    if (input.explicitFormat !== undefined && typeof input.explicitFormat !== 'boolean') fail('INVALID_INPUT');
    return this.#tx(() => {
      const s = this.#resolveSource(actor, input.source);
      if (s.type !== 'event' || !['user', 'interaction'].includes(s.kind) || s.actorId !== actor.actorId || s.scopeId !== actor.scopeId) fail('UNSUPPORTED_EVIDENCE');
      if (explicitFormat && (s.directive?.kind !== 'procedure_format' || s.directive.outputFormat !== spec.outputFormat
        || spec.steps.length || spec.effects.length || Object.keys(spec.toolVersions).length || spec.preconditions.length)) fail('EXPLICIT_INSTRUCTION_REQUIRED');
      let f;
      if (input.familyId) f = this.#family(actor, input.familyId);
      else f = this.#newFamily(actor, 'procedure', identifier(input.name), identifier(input.domain));
      if (f.kind !== 'procedure') fail('INVALID_INPUT');
      this.#cas(f.id, input.expectedVersion); this.#rememberSource(s);
      const id = randomUUID(), sequence = (this.#current(f.id)?.version ?? 0) + 1;
      const body = { ...spec, explicitFormat, authorizesActions: false,
        requiresAuthorization: spec.effects.filter(e => e !== 'read') };
      this.#db.prepare('INSERT INTO evo_specs VALUES(?,?,?,?,?,?,?)').run(id, f.id, s.scopeId, s.type, s.id, JSON.stringify(body), sequence);
      const saved = this.#db.prepare('SELECT * FROM evo_specs WHERE id=?').get(id);
      return this.#procedure(f, saved, 'proposed');
    });
  }
  recordProcedureResult(context, input) {
    const { actor } = this.#access(context, { write: true });
    object(input, ['familyId', 'expectedVersion', 'source']);
    return this.#tx(() => {
      const f = this.#family(actor, input.familyId), current = this.#cas(f.id, input.expectedVersion);
      if (f.kind !== 'procedure' || current.status !== 'active') fail('PROCEDURE_PAUSED');
      if (!this.#live(actor, this.#links(current.id))) fail('SOURCE_CHANGED');
      const s = this.#resolveSource(actor, input.source), body = JSON.parse(current.body);
      if (s.type !== 'execution' || s.kind !== 'execution' || s.scopeId !== actor.scopeId || s.actorId !== actor.actorId
        || !['succeeded', 'failed', 'unknown'].includes(s.outcome) || s.procedureId !== current.id
        || JSON.stringify(tools(s.toolVersions)) !== JSON.stringify(body.toolVersions)) fail('UNSUPPORTED_EVIDENCE');
      identifier(s.runId);
      if (s.outcome === 'succeeded') identifier(s.receiptId);
      this.#rememberSource(s);
      const old = this.#db.prepare('SELECT * FROM evo_trials WHERE family_id=? AND (run_id=? OR (scope_id=? AND type=? AND source_id=?))')
        .get(f.id, s.runId, s.scopeId, s.type, s.id);
      if (old) fail('DUPLICATE_EXECUTION');
      this.#db.prepare('INSERT INTO evo_trials VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL)')
        .run(randomUUID(), f.id, body.specId, s.scopeId, s.type, s.id, s.runId, s.outcome, current.version + 1);
      const spec = this.#db.prepare('SELECT * FROM evo_specs WHERE id=?').get(body.specId);
      return this.#procedure(f, spec, 'execution', { skill: body.stage === 'skill' });
    });
  }
  recordProcedureRework(context, input) {
    const { actor } = this.#access(context, { write: true });
    object(input, ['familyId', 'expectedVersion', 'runId', 'source']);
    return this.#tx(() => {
      const f = this.#family(actor, input.familyId), current = this.#cas(f.id, input.expectedVersion);
      if (f.kind !== 'procedure' || current.status === 'redacted') fail('CONFLICT');
      const s = this.#resolveSource(actor, input.source), runId = identifier(input.runId);
      if (s.type !== 'event' || !['user', 'interaction'].includes(s.kind) || s.scopeId !== actor.scopeId || s.actorId !== actor.actorId
        || s.directive?.kind !== 'rework' || s.directive.runId !== runId) fail('EXPLICIT_INSTRUCTION_REQUIRED');
      const trial = this.#db.prepare('SELECT * FROM evo_trials WHERE family_id=? AND run_id=?').get(f.id, runId);
      if (!trial) fail('INVALID_EXECUTION');
      this.#rememberSource(s);
      this.#db.prepare("UPDATE evo_trials SET outcome='rejected',feedback_scope=?,feedback_id=? WHERE id=?").run(s.scopeId, s.id, trial.id);
      const body = JSON.parse(current.body), spec = this.#db.prepare('SELECT * FROM evo_specs WHERE id=?').get(body.specId);
      // Rework of an old specification still pauses its current replacement.
      return this.#procedure(f, spec, 'user_rework', { paused: true,
        extraSources: [{ scopeId: s.scopeId, type: s.type, id: s.id, role: 'rework' },
          { scopeId: trial.scope_id, type: trial.type, id: trial.source_id, role: 'reworked_execution' }] });
    });
  }
  promoteSkill(context, { familyId, expectedVersion }) {
    const { actor } = this.#access(context, { write: true });
    return this.#tx(() => {
      const f = this.#family(actor, familyId), v = this.#cas(f.id, expectedVersion), body = JSON.parse(v.body);
      if (f.kind !== 'procedure' || v.status !== 'active' || body.stage !== 'verified' || !this.#live(actor, this.#links(v.id))) fail('PROCEDURE_NOT_VERIFIED');
      const spec = this.#db.prepare('SELECT * FROM evo_specs WHERE id=?').get(body.specId);
      return this.#procedure(f, spec, 'owner_promoted', { skill: true });
    });
  }
  syncToolVersions(context, toolVersions) {
    const { actor } = this.#access(context, { write: true }), currentTools = tools(toolVersions);
    return this.#tx(() => {
      let paused = 0;
      const versions = this.#db.prepare(`SELECT v.* FROM evo_versions v JOIN evo_families f ON f.id=v.family_id
        WHERE f.kind='procedure' AND f.bot_id=? AND f.scope_id=? AND f.owner_id=? AND v.is_current=1 AND v.status='active'`)
        .all(actor.botId, actor.scopeId, actor.actorId);
      for (const v of versions) {
        const body = JSON.parse(v.body);
        if (Object.entries(body.toolVersions).some(([name, version]) => currentTools[name] !== version)) {
          const f = this.#family(actor, v.family_id), spec = this.#db.prepare('SELECT * FROM evo_specs WHERE id=?').get(body.specId);
          this.#procedure(f, spec, 'tool_version_changed', { paused: true }); paused++;
        }
      }
      return { paused };
    });
  }

  #ticket(actor, dependencies, config) {
    const ticket = Object.freeze({});
    this.#tickets.set(ticket, { actor, dependencies, revision: this.#meta().revision,
      generation: this.#generation, crossScopeEnabled: config.crossScopeEnabled });
    return ticket;
  }
  assertCurrent(context, ticket) {
    const { actor, config, empty } = this.#access(context);
    const saved = ticket && this.#tickets.get(ticket);
    if (empty || !config.enabled || !saved || saved.generation !== this.#generation || saved.revision !== this.#meta().revision
      || saved.actor.botId !== actor.botId || saved.actor.scopeId !== actor.scopeId || saved.actor.actorId !== actor.actorId
      || saved.crossScopeEnabled !== config.crossScopeEnabled || (saved.dependencies.length && !this.#live(actor, saved.dependencies))) fail('STALE_EVOLUTION');
    return true;
  }
  compile(context, { maxChars = 800 } = {}) {
    const { actor, config, empty } = this.#access(context);
    maxChars = Math.min(4000, count(maxChars));
    if (empty || !config.enabled) return { items: [], ticket: null };
    const versions = this.#db.prepare(`SELECT v.*,f.kind,f.domain FROM evo_versions v JOIN evo_families f ON f.id=v.family_id
      WHERE f.bot_id=? AND v.is_current=1 AND ((f.kind='growth' AND f.scope_id=? AND f.owner_id=? AND v.status='active')
      OR (f.kind='publication' AND v.status='approved' AND ?=1)) ORDER BY f.kind,f.id`)
      .all(actor.botId, actor.scopeId, actor.actorId, config.crossScopeEnabled ? 1 : 0);
    const items = [], dependencies = []; let used = 0;
    for (const v of versions) {
      const sources = this.#links(v.id), body = JSON.parse(v.body);
      if (!this.#live(actor, sources)) continue;
      if (v.kind === 'publication' && body.growthIds.some(id => {
        const g = this.#db.prepare('SELECT status,is_current FROM evo_versions WHERE id=?').get(id);
        return !g?.is_current || g.status !== 'active';
      })) continue;
      const content = v.kind === 'publication' ? body.text : body.behaviors.join('\n');
      if (used + content.length > maxChars) continue;
      used += content.length; dependencies.push(...sources);
      // No ledger IDs, evidence narrative, source scope, management versions or
      // rollback records enter model context, especially across scope boundaries.
      items.push({ text: content, domain: v.domain, epistemicType: v.kind === 'publication'
        ? 'admin_reviewed_general_experience' : 'evidence_based_behavior', tense: 'learned_habit',
      ...(v.kind === 'growth' ? { confidence: body.confidence } : {}) });
    }
    return { items, ticket: this.#ticket(actor, dependencies, config) };
  }
  loadProcedures(context, { trigger, toolVersions, includeCandidates = false }) {
    const { actor, config, empty } = this.#access(context), currentTools = tools(toolVersions);
    trigger = identifier(trigger);
    if (typeof includeCandidates !== 'boolean') fail('INVALID_INPUT');
    if (empty || !config.enabled) return { procedures: [], ticket: null };
    const versions = this.#db.prepare(`SELECT v.* FROM evo_versions v JOIN evo_families f ON f.id=v.family_id
      WHERE f.kind='procedure' AND f.bot_id=? AND f.scope_id=? AND f.owner_id=? AND v.is_current=1 AND v.status='active' ORDER BY f.id`)
      .all(actor.botId, actor.scopeId, actor.actorId);
    const procedures = [], dependencies = [];
    for (const v of versions) {
      const body = JSON.parse(v.body), sources = this.#links(v.id);
      if ((body.stage === 'candidate' && !includeCandidates) || body.trigger !== trigger || !this.#live(actor, sources)
        || Object.entries(body.toolVersions).some(([name, version]) => currentTools[name] !== version)) continue;
      dependencies.push(...sources);
      const { specId: _specId, reason: _reason, ...spec } = body;
      procedures.push({ id: v.id, familyId: v.family_id, version: v.version, ...spec });
    }
    return { procedures, ticket: this.#ticket(actor, dependencies, config) };
  }
  inspect(context, { familyId } = {}) {
    const { actor, empty } = this.#access(context, { maintenance: true });
    if (empty) return [];
    const families = familyId ? [this.#family(actor, familyId, { admin: true })]
      : this.#db.prepare(`SELECT * FROM evo_families WHERE bot_id=? AND (?=1 OR (scope_id=? AND owner_id=?)) ORDER BY id`)
        .all(actor.botId, actor.isAdmin ? 1 : 0, actor.scopeId, actor.actorId);
    return families.map(f => ({ ...f, versions: this.#db.prepare('SELECT * FROM evo_versions WHERE family_id=? ORDER BY version').all(f.id)
      .map(v => ({ ...v, body: JSON.parse(v.body), sources: this.#links(v.id) })) }));
  }

  planForget(context, { sources }) {
    const { actor, empty } = this.#access(context, { maintenance: true, allowPending: true });
    if (empty) fail('NOT_FOUND');
    sources = list(sources, 100); if (!sources.length) fail('INVALID_INPUT');
    return this.#tx(() => {
      const targets = new Map();
      for (const input of sources) {
        const r = ref(input);
        let s = this.#db.prepare(`SELECT * FROM evo_sources WHERE type=? AND id=? AND bot_id=?
          AND (?=1 OR (scope_id=? AND actor_id=?)) ORDER BY scope_id`).all(r.type, r.id, actor.botId,
          actor.isAdmin ? 1 : 0, actor.scopeId, actor.actorId);
        if (!s.length) {
          const resolved = this.#resolveSource(actor, r, 'deletion');
          s = [{ scope_id: resolved.scopeId, type: resolved.type, id: resolved.id }];
        }
        for (const row of s) {
          const target = { scopeId: row.scope_id, type: row.type, id: row.id };
          targets.set(keyOf(target), target);
        }
      }
      const id = randomUUID();
      this.#db.prepare("INSERT INTO evo_forget_plans VALUES(?,?,?,?,?,'pending')")
        .run(id, actor.botId, actor.scopeId, actor.actorId, JSON.stringify([...targets.values()]));
      this.#db.prepare('UPDATE evo_meta SET blocked=1 WHERE singleton=1').run(); this.#bump();
      return { id, sources: targets.size, status: 'quarantined' };
    });
  }
  commitForget(context, { planId }, { complete = null } = {}) {
    const { actor, empty } = this.#access(context, { maintenance: true, allowPending: true });
    if (complete !== null && typeof complete !== 'function') fail('INVALID_INPUT');
    if (empty) fail('NOT_FOUND');
    const plan = this.#db.prepare('SELECT * FROM evo_forget_plans WHERE id=? AND bot_id=?').get(identifier(planId), actor.botId);
    if (!plan || (!actor.isAdmin && (plan.scope_id !== actor.scopeId || plan.actor_id !== actor.actorId))) fail('DENIED');
    if (plan.status === 'completed') return this.#tx(() => {
      if (complete) syncValue(complete());
      return { deleted: true, scope: 'evolution_only' };
    });
    const sources = JSON.parse(plan.sources);
    // Once journal append has been attempted cancellation cannot safely reopen
    // readers: append may have committed even if its acknowledgement failed.
    this.#tx(() => this.#db.prepare("UPDATE evo_forget_plans SET status='committing' WHERE id=?").run(plan.id));
    // Journal BEFORE local erasure: a crash/rollback cannot resurrect an older
    // backup. If append fails, the durable quarantine remains in force.
    syncValue(this.#journal.record(sources.map(s => ({ scope: s.scopeId, kind: s.type, target: s.id }))));
    return this.#tx(() => {
      for (const s of sources) this.#erase(s);
      // The trusted host joins source/index cleanup to this local transaction.
      // Durable journal append remains outside it, and failures keep quarantine.
      if (complete) syncValue(complete());
      this.#db.prepare("UPDATE evo_forget_plans SET status='completed' WHERE id=?").run(plan.id);
      const pending = this.#db.prepare("SELECT 1 FROM evo_forget_plans WHERE status!='completed'").get();
      this.#db.prepare('UPDATE evo_meta SET blocked=? WHERE singleton=1').run(pending ? 1 : 0); this.#bump();
      return { deleted: true, scope: 'evolution_only' };
    });
  }
  // Retraction and privacy deletion share the safe path: stop use, scrub every
  // historical body, then deterministically rebuild from independent survivors.
  // The host can retain its original event for a non-privacy correction.
  retractEvidence(context, input) {
    const plan = this.planForget(context, input);
    return this.commitForget(context, { planId: plan.id });
  }
  cancelForget(context, { planId }) {
    const { actor, empty } = this.#access(context, { maintenance: true, allowPending: true });
    if (empty) fail('NOT_FOUND');
    return this.#tx(() => {
      const plan = this.#db.prepare('SELECT * FROM evo_forget_plans WHERE id=? AND bot_id=?').get(identifier(planId), actor.botId);
      if (!plan || (!actor.isAdmin && (plan.scope_id !== actor.scopeId || plan.actor_id !== actor.actorId))) fail('DENIED');
      if (plan.status !== 'pending') fail('DELETION_PENDING');
      this.#db.prepare('DELETE FROM evo_forget_plans WHERE id=?').run(plan.id);
      const pending = this.#db.prepare("SELECT 1 FROM evo_forget_plans WHERE status!='completed'").get();
      this.#db.prepare('UPDATE evo_meta SET blocked=? WHERE singleton=1').run(pending ? 1 : 0); this.#bump();
      return { canceled: true };
    });
  }
  pendingForgetPlans(context) {
    const { actor, empty } = this.#access(context, { maintenance: true, allowPending: true });
    if (empty) return [];
    return this.#db.prepare(`SELECT id,sources FROM evo_forget_plans WHERE bot_id=? AND status!='completed'
      AND (?=1 OR (scope_id=? AND actor_id=?)) ORDER BY id`).all(actor.botId, actor.isAdmin ? 1 : 0, actor.scopeId, actor.actorId)
      .map(p => ({ id: p.id, sources: JSON.parse(p.sources).length, status: 'quarantined' }));
  }
  #erase(s) {
    const changed = this.#db.prepare('INSERT OR IGNORE INTO evo_tombstones VALUES(?,?,?)').run(s.scopeId, s.type, s.id).changes;
    if (!changed) return;
    const affected = this.#db.prepare(`SELECT DISTINCT v.family_id FROM evo_links l JOIN evo_versions v ON v.id=l.version_id
      WHERE l.scope_id=? AND l.type=? AND l.source_id=?`).all(s.scopeId, s.type, s.id);
    // Scrub *all* affected versions, not just the active one. Source links do not
    // include prior versions as evidence; each version names original leaves.
    this.#db.prepare(`UPDATE evo_versions SET body='{}',status='redacted' WHERE id IN
      (SELECT version_id FROM evo_links WHERE scope_id=? AND type=? AND source_id=?)`).run(s.scopeId, s.type, s.id);
    this.#db.prepare('DELETE FROM evo_observations WHERE scope_id=? AND type=? AND source_id=?').run(s.scopeId, s.type, s.id);
    this.#db.prepare(`DELETE FROM evo_trials WHERE (scope_id=? AND type=? AND source_id=?)
      OR (?='event' AND feedback_scope=? AND feedback_id=?)`).run(s.scopeId, s.type, s.id, s.type, s.scopeId, s.id);
    this.#db.prepare('DELETE FROM evo_specs WHERE scope_id=? AND type=? AND source_id=?').run(s.scopeId, s.type, s.id);
    for (const row of affected) {
      const f = this.#db.prepare('SELECT * FROM evo_families WHERE id=?').get(row.family_id);
      // Human labels may themselves quote the erased material. Retain stable
      // internal IDs, not a forgotten private phrase in a family name/domain.
      this.#db.prepare('UPDATE evo_families SET name=?,domain=? WHERE id=?')
        .run(f.id, f.kind === 'procedure' ? 'procedure' : f.domain, f.id);
      if (f.kind === 'growth') this.#growth(f, 'source_removed');
      if (f.kind === 'procedure') {
        const spec = this.#db.prepare('SELECT * FROM evo_specs WHERE family_id=? ORDER BY sequence DESC,id LIMIT 1').get(f.id);
        if (spec) this.#procedure(f, spec, 'source_removed', { paused: true });
        else this.#version(f, 'revoked', {});
      }
      if (f.kind === 'publication') this.#version(f, 'revoked', {});
    }
    this.#db.prepare('DELETE FROM evo_links WHERE scope_id=? AND type=? AND source_id=?').run(s.scopeId, s.type, s.id);
    this.#db.prepare('DELETE FROM evo_sources WHERE scope_id=? AND type=? AND id=?').run(s.scopeId, s.type, s.id);
    this.#bump();
  }
}
