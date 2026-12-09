import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { bindJournal, replayDeletion } from './store-recovery.js';
import { openDatabase, backup } from '../core/sqlite.js';
import { MemoryRetrieval } from './retrieval.js';
import { SCHEMA, SCHEMA_VERSION, MIGRATE_V2, MIGRATE_V3 } from './schema.js';
import { ReminderContinuations } from './reminder-continuations.js';

import { memoryError } from './error.js';
export { memoryError };
import { normalizeText } from './normalize-text.js';
export { normalizeText };
const id = () => crypto.randomUUID();
const platformKey = (scopeId, platformId) => crypto.createHash('sha256').update(JSON.stringify([scopeId, platformId])).digest('hex');
const row = value => value ? { ...value } : null;
function text(value, max = 4000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000]/u.test(value)) throw memoryError('INVALID_INPUT');
  return value.trim();
}
function safeContent(value) {
  const content = text(value, 16000);
  if (/\b(?:Bearer\s+\S+|sk-[a-z0-9_-]{12,}|(?:api[_ -]?key|password|access[_ -]?token|authorization)\s*[:=]\s*\S+)/iu.test(content)) {
    throw memoryError('SENSITIVE_CONTENT');
  }
  return content;
}
export { safeContent };
function integer(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw memoryError('INVALID_INPUT');
  return value;
}
const TYPES = new Set(['event', 'memory', 'job', 'snapshot', 'topic', 'reminder']);

export class MemoryV2Store {
  #contexts = new WeakSet();
  #depth = 0;

  constructor({ filename, journalDir, now = Date.now, retrieval = {} } = {}) {
    if (!filename) throw memoryError('EXPLICIT_DATABASE_REQUIRED');
    this.now = now;
    if (filename !== ':memory:') fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    this.db = openDatabase(filename);
    try {
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;');
      const version = this.db.prepare('PRAGMA user_version').get().user_version;
      if (version > SCHEMA_VERSION) throw memoryError('NEWER_SCHEMA');
      if (!version) this.transaction(() => { this.db.exec(SCHEMA); this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`); });
      if (version === 1) this.transaction(() => { this.db.exec(MIGRATE_V2); this.db.exec('PRAGMA user_version=2'); });
      if (version && version < 3) this.transaction(() => { this.db.exec(MIGRATE_V3); this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`); });
      if (filename !== ':memory:') {
        fs.chmodSync(filename, 0o600);
        this.transaction(() => {
          this.db.exec('CREATE TABLE IF NOT EXISTS forgotten_platform_events(scope TEXT, target TEXT, PRIMARY KEY(scope,target))');
          this.journal = bindJournal(this.db, journalDir ?? path.join(path.dirname(filename),'deletion-journals'), !version);
        });
        this.journal.replayInto(this.db, replayDeletion);
      }
      this.transaction(() => {
        // A committed deletion may have outlived a failed local transaction.
        // Replay completes it before lifting only that deletion's quarantine.
        for (const plan of this.db.prepare('SELECT * FROM forget_plans').all()) {
          if (this.db.prepare('SELECT 1 FROM memories WHERE memory_id=?').get(plan.memory_id)) continue;
          this.db.prepare('DELETE FROM forget_plans WHERE scope_id=?').run(plan.scope_id);
          this.db.prepare('UPDATE scopes SET frozen=0 WHERE scope_id=?').run(plan.scope_id);
        }
      });
      this.continuations = new ReminderContinuations(this);
      this.retrieval = new MemoryRetrieval(this, { ...retrieval, invalidate: ctx => this.#bump(ctx.scopeId) });
    } catch (error) { this.journal?.close(); this.db.close(); throw error; }
  }

  close() { this.retrieval?.invalidate(); this.journal?.close(); this.db.close(); }
  backup(filename) { return backup(this.db, filename); }

  transaction(fn) {
    if (this.#depth) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.#depth++;
    try {
      const result = fn();
      if (result?.then) throw memoryError('ASYNC_TRANSACTION');
      this.db.exec('COMMIT');
      return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    finally { this.#depth--; }
  }

  // Only the host constructs this from a verified platform event or authenticated
  // console request. Model tools never accept these identity fields.
  context({ botId, kind, peerId, actorId }) {
    botId = text(botId, 100); peerId = text(peerId, 100); actorId = text(actorId, 100);
    if (!['private', 'group'].includes(kind) || (kind === 'private' && peerId !== actorId)) throw memoryError('DENIED');
    const scopeId = crypto.createHash('sha256').update(JSON.stringify([botId, kind, peerId])).digest('hex');
    this.db.prepare('INSERT OR IGNORE INTO scopes(scope_id,bot_id,kind,peer_id) VALUES (?,?,?,?)').run(scopeId, botId, kind, peerId);
    const ctx = Object.freeze({ scopeId, botId, kind, peerId, actorId });
    this.#contexts.add(ctx);
    return ctx;
  }

  assertContext(ctx, { allowFrozen = false } = {}) {
    if (!ctx || !this.#contexts.has(ctx)) throw memoryError('DENIED');
    const scope = this.db.prepare('SELECT * FROM scopes WHERE scope_id=?').get(ctx.scopeId);
    if (!scope || (!allowFrozen && scope.frozen)) throw memoryError('SCOPE_FROZEN');
    return scope;
  }

  ticket(ctx) { return Object.freeze({ scopeId: ctx.scopeId, epoch: this.assertContext(ctx).cache_epoch }); }
  assertEpoch(ctx, ticket) {
    const scope = this.assertContext(ctx);
    if (!ticket || ticket.scopeId !== ctx.scopeId || ticket.epoch !== scope.cache_epoch) throw memoryError('STALE_EPOCH');
    return true;
  }
  #bump(scopeId) {
    this.retrieval?.invalidate(scopeId);
    this.db.prepare('UPDATE scopes SET cache_epoch=cache_epoch+1, invalidated_at=? WHERE scope_id=?').run(this.now(), scopeId);
    this.db.prepare('UPDATE compiled_snapshots SET dirty=1,compiled_text=\'\' WHERE scope_id=?').run(scopeId);
    return this.db.prepare('SELECT cache_epoch FROM scopes WHERE scope_id=?').get(scopeId).cache_epoch;
  }
  touchScope(ctx) {
    this.assertContext(ctx);
    return this.transaction(() => this.#bump(ctx.scopeId));
  }

  canStore(ctx, content = '') {
    this.assertContext(ctx);
    const rules = this.db.prepare('SELECT selector FROM memory_policy_rules WHERE scope_id=? AND actor_id=?').all(ctx.scopeId, ctx.actorId);
    return !rules.some(rule => rule.selector === '*' || normalizeText(content).includes(rule.selector));
  }
  noStorePolicy(ctx) {
    this.assertContext(ctx, { allowFrozen: true });
    return this.db.prepare("SELECT selector FROM memory_policy_rules WHERE scope_id=? AND actor_id=? AND rule_type='no_store'")
      .all(ctx.scopeId, ctx.actorId).map(rule => rule.selector);
  }
  isDeletedEvent(ctx, platformId) {
    this.assertContext(ctx, { allowFrozen: true });
    const target = platformKey(ctx.scopeId, platformId);
    return Boolean(this.db.prepare("SELECT 1 FROM tombstones WHERE scope_id=? AND target_type='platform_event' AND target_id=?")
      .get(ctx.scopeId, target) || (this.journal && this.db.prepare('SELECT 1 FROM forgotten_platform_events WHERE scope=? AND target=?').get(ctx.scopeId, target)));
  }
  claimIngress(ctx, platformId) {
    this.assertContext(ctx, { allowFrozen: true });
    platformId = text(platformId, 200);
    return Boolean(this.db.prepare('INSERT OR IGNORE INTO ingress_receipts VALUES (?,?,?)')
      .run(ctx.scopeId, ctx.actorId, platformKey(ctx.scopeId, platformId)).changes);
  }
  setNoStore(ctx, selector = '*', enabled = true) {
    this.assertContext(ctx);
    selector = normalizeText(text(selector, 100));
    return this.transaction(() => {
      if (enabled) this.db.prepare("INSERT INTO memory_policy_rules VALUES (?,?,'no_store',?,?) ON CONFLICT DO UPDATE SET updated_at=excluded.updated_at")
        .run(ctx.scopeId, ctx.actorId, selector, this.now());
      else this.db.prepare("DELETE FROM memory_policy_rules WHERE scope_id=? AND actor_id=? AND rule_type='no_store' AND selector=?").run(ctx.scopeId, ctx.actorId, selector);
      this.#bump(ctx.scopeId);
    });
  }

  recordEvent(ctx, { platformId, content, kind = 'user', occurredAt = this.now(), temporary = false } = {}) {
    this.assertContext(ctx);
    if (temporary || !this.canStore(ctx, content)) return null;
    platformId = text(platformId, 200); content = safeContent(content); integer(occurredAt);
    if (!['user', 'tool', 'fiction', 'setting', 'assistant'].includes(kind)) throw memoryError('INVALID_INPUT');
    return this.transaction(() => {
      if (this.journal && this.db.prepare('SELECT 1 FROM forgotten_platform_events WHERE scope=? AND target=?').get(ctx.scopeId, platformKey(ctx.scopeId, platformId))) throw memoryError('DELETED_SOURCE');
      if (this.db.prepare("SELECT 1 FROM tombstones WHERE scope_id=? AND target_type='platform_event' AND target_id=?").get(ctx.scopeId, platformKey(ctx.scopeId, platformId))) throw memoryError('DELETED_SOURCE');
      const existing = this.db.prepare('SELECT * FROM raw_events WHERE scope_id=? AND platform_id=?').get(ctx.scopeId, platformId);
      if (existing) {
        if (existing.actor_id !== ctx.actorId || existing.content !== content || existing.kind !== kind) throw memoryError('CONFLICT');
        return { ...existing, duplicate: true };
      }
      const eventId = id();
      this.db.prepare('INSERT INTO raw_events(event_id,scope_id,platform_id,actor_id,kind,content,occurred_at,recorded_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(eventId, ctx.scopeId, platformId, ctx.actorId, kind, content, occurredAt, this.now());
      return row(this.db.prepare('SELECT * FROM raw_events WHERE event_id=?').get(eventId));
    });
  }

  #source(ctx, eventId) {
    const source = this.db.prepare('SELECT * FROM raw_events WHERE event_id=? AND scope_id=? AND actor_id=?').get(eventId, ctx.scopeId, ctx.actorId);
    if (!source) throw memoryError('DELETED_SOURCE');
    if (!this.canStore(ctx, source.content)) throw memoryError('NO_STORE');
    return source;
  }
  #memory(ctx, memoryId, owned = false) {
    this.assertContext(ctx);
    const found = this.db.prepare('SELECT * FROM memories WHERE memory_id=? AND disclosure_scope=?').get(memoryId, ctx.scopeId);
    if (!found || (owned && found.subject_id !== ctx.actorId)) throw memoryError('DENIED');
    return found;
  }
  getMemory(ctx, memoryId) { return row(this.#memory(ctx, memoryId)); }

  reviseMemory(ctx, { sourceId, content, factKey = '', conditionKey = '', memoryId = null,
    expectedRevision = 0, expectedEpoch, kind = 'semantic', epistemicType = 'self_report',
    clusterId = null, validUntil = null, migratePin = false } = {}) {
    this.assertContext(ctx);
    content = safeContent(content); factKey = String(factKey); conditionKey = String(conditionKey);
    if (factKey.length > 200 || conditionKey.length > 200 || !['semantic', 'event', 'relationship', 'procedure', 'setting', 'fiction', 'self'].includes(kind)) throw memoryError('INVALID_INPUT');
    if (!['self_report', 'interaction', 'tool_receipt', 'setting', 'fiction'].includes(epistemicType)) throw memoryError('INVALID_INPUT');
    if (validUntil != null) integer(validUntil);
    return this.transaction(() => {
      if (expectedEpoch) this.assertEpoch(ctx, expectedEpoch);
      const source = this.#source(ctx, sourceId);
      const requiredKind = { self_report: 'user', interaction: 'user', tool_receipt: 'tool', setting: 'setting', fiction: 'fiction' }[epistemicType];
      if (source.kind !== requiredKind || (kind === 'self' && !['tool', 'user'].includes(source.kind))) throw memoryError('UNSUPPORTED_EVIDENCE');
      const old = memoryId ? this.#memory(ctx, memoryId, true)
        : factKey ? this.db.prepare("SELECT * FROM memories WHERE source_scope=? AND subject_id=? AND fact_key=? AND condition_key=? AND status='active'")
          .get(ctx.scopeId, ctx.actorId, factKey, conditionKey) : null;
      if (old && old.source_sequence === source.sequence && old.content === content) return { ...old, duplicate: true };
      // A keyed absence token refers to the current value, not the retained
      // family head. Expiry makes that value absent without resetting revisions.
      // Nonzero tokens (and explicit IDs) still compare the exact head revision.
      const expiredAbsence = !memoryId && old?.valid_until != null && old.valid_until <= this.now() && expectedRevision === 0;
      if (((old?.revision || 0) !== expectedRevision && !expiredAbsence)
        || (expiredAbsence && source.occurred_at < old.valid_until)
        || (old && (old.status !== 'active' || old.mutate_policy === 'locked'
        || source.occurred_at < old.valid_from || source.sequence <= old.source_sequence))) throw memoryError('CONFLICT');
      if (old && (old.fact_key !== factKey || old.condition_key !== conditionKey)) throw memoryError('CONFLICT');
      const nextId = id(); const revision = (old?.revision || 0) + 1;
      if (old) this.db.prepare("UPDATE memories SET status='superseded', valid_until=?,superseded_by=? WHERE memory_id=?")
        .run(Math.min(old.valid_until ?? source.occurred_at, source.occurred_at), nextId, old.memory_id);
      this.db.prepare(`INSERT INTO memories(memory_id,family_id,revision,kind,epistemic_type,subject_id,source_scope,disclosure_scope,
        fact_key,condition_key,cluster_id,content,normalized_content,status,valid_from,valid_until,source_sequence,
        confidence,stability_days,mention_policy,decay_policy,mutate_policy)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?,?,?,1,30,'allow','natural','revise')`)
        .run(nextId, old?.family_id || nextId, revision, kind, epistemicType, ctx.actorId, ctx.scopeId, ctx.scopeId,
          factKey, conditionKey, clusterId, content, normalizeText(content), source.occurred_at, validUntil, source.sequence);
      this.#lineage('memory', nextId, 'event', sourceId);
      if (old && migratePin) {
        this.db.prepare("UPDATE retention_pins SET target_id=? WHERE target_id=? AND scope_id=?").run(nextId, old.memory_id, ctx.scopeId);
        if (this.db.prepare('SELECT 1 FROM retention_pins WHERE target_id=?').get(nextId)) {
          this.db.prepare("UPDATE memories SET decay_policy='none' WHERE memory_id=?").run(nextId);
          this.db.prepare("UPDATE memories SET decay_policy='natural' WHERE memory_id=?").run(old.memory_id);
        }
      }
      this.#bump(ctx.scopeId);
      this.retrieval.indexMemory(ctx, nextId);
      return this.getMemory(ctx, nextId);
    });
  }

  setMentionPolicy(ctx, memoryId, policy, expectedRevision) {
    if (!['allow', 'no_proactive', 'no_disclosure'].includes(policy)) throw memoryError('INVALID_INPUT');
    return this.transaction(() => {
      const memory = this.#memory(ctx, memoryId, true);
      if (memory.revision !== expectedRevision) throw memoryError('CONFLICT');
      this.db.prepare('UPDATE memories SET mention_policy=? WHERE memory_id=?').run(policy, memoryId);
      this.#bump(ctx.scopeId);
    });
  }

  pin(ctx, memoryId, { expectedRevision, trigger = 'always' } = {}) {
    if (!['always', 'mail_summary'].includes(trigger)) throw memoryError('INVALID_INPUT');
    return this.transaction(() => {
      const memory = this.#memory(ctx, memoryId, true);
      if (memory.revision !== expectedRevision) throw memoryError('CONFLICT');
      const previous = this.db.prepare('SELECT * FROM retention_pins WHERE target_id=? AND scope_id=? AND owner_id=?').get(memoryId, ctx.scopeId, ctx.actorId);
      if (previous) return row(previous);
      const pinId = id();
      this.db.prepare("INSERT INTO retention_pins VALUES (?,'memory',?,?,?,?,?,?)").run(pinId, memoryId, ctx.scopeId, ctx.actorId, trigger, memory.decay_policy, this.now());
      this.db.prepare("UPDATE memories SET decay_policy='none' WHERE memory_id=?").run(memoryId);
      this.#bump(ctx.scopeId);
      return row(this.db.prepare('SELECT * FROM retention_pins WHERE pin_id=?').get(pinId));
    });
  }
  unpin(ctx, pinId) {
    return this.transaction(() => {
      this.assertContext(ctx);
      const pin = this.db.prepare('SELECT * FROM retention_pins WHERE pin_id=? AND scope_id=? AND owner_id=?').get(pinId, ctx.scopeId, ctx.actorId);
      if (!pin) throw memoryError('DENIED');
      this.db.prepare('DELETE FROM retention_pins WHERE pin_id=?').run(pinId);
      this.db.prepare('UPDATE memories SET decay_policy=? WHERE memory_id=?').run(pin.previous_decay, pin.target_id);
      this.#bump(ctx.scopeId);
    });
  }

  // Fictional scene records remain owned by the scene module. The retrieval
  // module applies that gate equally to every search channel and simulation.
  retrieve(ctx, options = {}) { return this.retrieval.search(ctx, options).memories; }
  retrieveAsync(ctx, options = {}, controls = {}) { return this.retrieval.retrieve(ctx, options, controls); }
  simulateRecall(ctx, options = {}) { return this.retrieval.simulate(ctx, options); }

  reinforce(ctx, memoryId, sourceId) {
    return this.transaction(() => {
      this.#memory(ctx, memoryId, true);
      const source = this.#source(ctx, sourceId);
      if (source.kind !== 'user') throw memoryError('UNSUPPORTED_EVIDENCE');
      const result = this.db.prepare('INSERT OR IGNORE INTO reinforcements VALUES (?,?)').run(memoryId, sourceId);
      if (result.changes) this.db.prepare('UPDATE memories SET stability_days=min(365,stability_days+5),reinforced_at=? WHERE memory_id=?').run(this.now(), memoryId);
      return Boolean(result.changes);
    });
  }

  #lineage(childType, childId, parentType, parentId) {
    this.db.prepare('INSERT OR IGNORE INTO memory_lineage(child_type,child_id,parent_type,parent_id) VALUES (?,?,?,?)').run(childType, childId, parentType, parentId);
  }
  enqueue(ctx, { batchKey, sourceIds, payload = {}, type = 'extract' }) {
    this.assertContext(ctx);
    if (type !== 'extract' || !Array.isArray(sourceIds) || !sourceIds.length || sourceIds.length > 100) throw memoryError('INVALID_INPUT');
    return this.transaction(() => {
      for (const sourceId of sourceIds) this.#source(ctx, sourceId);
      const jobId = id();
      const data = JSON.stringify(payload);
      if (data.length > 4000) throw memoryError('INVALID_INPUT');
      this.db.prepare("INSERT OR IGNORE INTO async_jobs(job_id,batch_key,type,scope_id,actor_id,source_ids,expected_epoch,payload,status) VALUES (?,?,?,?,?,?,?,?,'pending')")
        .run(jobId, text(batchKey, 200), type, ctx.scopeId, ctx.actorId, JSON.stringify(sourceIds), this.ticket(ctx).epoch, data);
      const job = this.db.prepare('SELECT * FROM async_jobs WHERE batch_key=? AND scope_id=? AND actor_id=?').get(batchKey, ctx.scopeId, ctx.actorId);
      if (!job) throw memoryError('DENIED');
      for (const sourceId of sourceIds) this.#lineage('job', job.job_id, 'event', sourceId);
      return row(job);
    });
  }
  claimJob(ctx, jobId, leaseMs = 30000) {
    return this.transaction(() => {
      const scope = this.assertContext(ctx);
      const result = this.db.prepare(`UPDATE async_jobs SET status='leased',lease_epoch=lease_epoch+1,lease_until=?
        WHERE job_id=? AND scope_id=? AND actor_id=? AND expected_epoch=? AND retries<3
        AND (status='pending' OR (status='leased' AND lease_until<=?))`)
        .run(this.now() + Math.min(60000, integer(leaseMs)), jobId, ctx.scopeId, ctx.actorId, scope.cache_epoch, this.now());
      return result.changes ? row(this.db.prepare('SELECT * FROM async_jobs WHERE job_id=?').get(jobId)) : null;
    });
  }
  commitJob(ctx, job, candidate) {
    return this.transaction(() => {
      this.assertEpoch(ctx, { scopeId: ctx.scopeId, epoch: job.expected_epoch });
      const current = this.db.prepare("SELECT * FROM async_jobs WHERE job_id=? AND scope_id=? AND actor_id=? AND status='leased' AND lease_epoch=? AND lease_until>?")
        .get(job.job_id, ctx.scopeId, ctx.actorId, job.lease_epoch, this.now());
      if (!current) throw memoryError('STALE_LEASE');
      if (!JSON.parse(current.source_ids).includes(candidate.sourceId)) throw memoryError('INVALID_SOURCE');
      const result = this.reviseMemory(ctx, { ...candidate, expectedEpoch: { scopeId: ctx.scopeId, epoch: current.expected_epoch } });
      this.db.prepare("UPDATE async_jobs SET status='completed',payload='{}' WHERE job_id=?").run(job.job_id);
      return result;
    });
  }

  saveSnapshot(ctx, { snapshotId = id(), ticket, content, sourceIds }) {
    return this.transaction(() => {
      this.assertEpoch(ctx, ticket);
      if (!Array.isArray(sourceIds) || !sourceIds.length) throw memoryError('INVALID_SOURCE');
      for (const memoryId of sourceIds) this.#memory(ctx, memoryId);
      this.db.prepare('INSERT INTO compiled_snapshots(snapshot_id,scope_id,epoch,compiled_text) VALUES (?,?,?,?)').run(snapshotId, ctx.scopeId, ticket.epoch, safeContent(content));
      for (const memoryId of sourceIds) this.#lineage('snapshot', snapshotId, 'memory', memoryId);
      return snapshotId;
    });
  }
  readSnapshot(ctx, snapshotId) {
    const scope = this.assertContext(ctx);
    return row(this.db.prepare('SELECT * FROM compiled_snapshots WHERE snapshot_id=? AND scope_id=? AND epoch=? AND dirty=0').get(snapshotId, ctx.scopeId, scope.cache_epoch));
  }

  #closure(ctx, targets) {
    const found = new Map(); const pending = [...targets];
    while (pending.length) {
      const target = pending.pop(); const key = JSON.stringify([target.type, target.id]);
      if (found.has(key)) continue;
      found.set(key, target);
      if (target.type === 'memory') {
        const memory = this.db.prepare('SELECT family_id FROM memories WHERE memory_id=? AND source_scope=? AND subject_id=?').get(target.id, ctx.scopeId, ctx.actorId);
        if (memory) {
          for (const version of this.db.prepare('SELECT memory_id FROM memories WHERE family_id=?').all(memory.family_id)) pending.push({ type: 'memory', id: version.memory_id });
          for (const edge of this.db.prepare("SELECT parent_id FROM memory_lineage WHERE child_type='memory' AND child_id=? AND parent_type='event'").all(target.id)) pending.push({ type: 'event', id: edge.parent_id });
        }
      }
      for (const edge of this.db.prepare('SELECT child_type,child_id FROM memory_lineage WHERE parent_type=? AND parent_id=?').all(target.type, target.id)) {
        pending.push({ type: edge.child_type, id: edge.child_id });
      }
    }
    return [...found.values()];
  }
  planForget(ctx, memoryId) {
    return this.transaction(() => {
      const scope = this.assertContext(ctx, { allowFrozen: true });
      const previous = this.db.prepare('SELECT * FROM forget_plans WHERE scope_id=?').get(ctx.scopeId);
      if (previous) {
        if (previous.actor_id !== ctx.actorId || previous.memory_id !== memoryId || !scope.frozen) throw memoryError('CONFLICT');
        // Another owner's replay may advance the shared epoch while preserving
        // this root for P1 cleanup. Only an explicit new preview adopts it;
        // committing an older preview must still fail its exact epoch check.
        this.db.prepare('UPDATE forget_plans SET epoch=? WHERE scope_id=?').run(scope.cache_epoch, ctx.scopeId);
        return this.recoverForgetPlan(ctx, memoryId, scope.cache_epoch);
      }
      if (!this.db.prepare('SELECT 1 FROM memories WHERE memory_id=? AND source_scope=? AND subject_id=?').get(memoryId, ctx.scopeId, ctx.actorId)) throw memoryError('DENIED');
      const targets = this.#closure(ctx, [{ type: 'memory', id: memoryId }]);
      this.db.prepare('UPDATE scopes SET frozen=1 WHERE scope_id=?').run(ctx.scopeId);
      const epoch = this.#bump(ctx.scopeId);
      this.db.prepare('INSERT INTO forget_plans VALUES (?,?,?,?)').run(ctx.scopeId, ctx.actorId, memoryId, epoch);
      const reminders = [];
      for (const target of targets.filter(target => target.type === 'reminder')) {
        const link = this.db.prepare('SELECT * FROM reminder_links WHERE link_id=? AND scope_id=?').get(target.id, ctx.scopeId);
        if (link && ['pending', 'scheduled', 'paused_by_forget', 'needs_reconcile'].includes(link.status)) {
          if (link.status !== 'needs_reconcile') this.db.prepare("UPDATE reminder_links SET status='paused_by_forget' WHERE link_id=?").run(link.link_id);
          reminders.push({ id: link.link_id, schedulerId: link.scheduler_id, status: link.status });
        }
      }
      return { memoryId, scopeId: ctx.scopeId, epoch, targets, reminders };
    });
  }
  recoverForgetPlan(ctx, memoryId, epoch) {
    const scope = this.assertContext(ctx, { allowFrozen: true });
    const plan = this.db.prepare('SELECT * FROM forget_plans WHERE scope_id=? AND actor_id=? AND memory_id=? AND epoch=?')
      .get(ctx.scopeId, ctx.actorId, memoryId, epoch);
    if (!plan || !scope.frozen || scope.cache_epoch !== epoch) throw memoryError('CONFLICT');
    const targets = this.#closure(ctx, [{ type: 'memory', id: memoryId }]);
    const reminders = targets.filter(target => target.type === 'reminder').flatMap(target => {
      const link = this.db.prepare("SELECT * FROM reminder_links WHERE link_id=? AND scope_id=? AND actor_id=? AND status IN ('pending','scheduled','paused_by_forget','needs_reconcile')")
        .get(target.id, ctx.scopeId, ctx.actorId);
      return link ? [{ id: link.link_id, schedulerId: link.scheduler_id, status: link.status }] : [];
    });
    return { memoryId, scopeId: ctx.scopeId, epoch, targets, reminders };
  }
  cancelForget(ctx, expectedEpoch) {
    return this.transaction(() => {
      const scope = this.assertContext(ctx, { allowFrozen: true });
      if (!scope.frozen || scope.cache_epoch !== expectedEpoch) throw memoryError('CONFLICT');
      const plan = this.db.prepare('SELECT * FROM forget_plans WHERE scope_id=? AND actor_id=?').get(ctx.scopeId, ctx.actorId);
      if (!plan) throw memoryError('DENIED');
      if (this.journal?.db.prepare("SELECT 1 FROM deletions WHERE scope=? AND kind='memory' AND target=?").get(ctx.scopeId, plan.memory_id)) throw memoryError('DELETION_PENDING');
      this.db.prepare("UPDATE reminder_links SET status=CASE WHEN scheduler_id IS NULL THEN 'pending' ELSE 'scheduled' END WHERE scope_id=? AND status='paused_by_forget'")
        .run(ctx.scopeId);
      this.db.prepare('UPDATE scopes SET frozen=0 WHERE scope_id=?').run(ctx.scopeId);
      this.#bump(ctx.scopeId);
      this.db.prepare('DELETE FROM forget_plans WHERE scope_id=?').run(ctx.scopeId);
    });
  }
  commitForget(ctx, plan, { taskAction, retainedReminders = [] } = {}) {
    return this.transaction(() => {
      const scope = this.assertContext(ctx, { allowFrozen: true });
      if (!scope.frozen || plan.scopeId !== ctx.scopeId || scope.cache_epoch !== plan.epoch) throw memoryError('CONFLICT');
      if (!this.db.prepare('SELECT 1 FROM memories WHERE memory_id=? AND source_scope=? AND subject_id=?').get(plan.memoryId, ctx.scopeId, ctx.actorId)) throw memoryError('DENIED');
      // Recompute inside the write transaction; never trust client-supplied target
      // arrays, and never stop a deletion walk at an arbitrary derivation depth.
      const targets = this.#closure(ctx, [{ type: 'memory', id: plan.memoryId }]);
      if (targets.some(target => target.type === 'reminder'
        && this.db.prepare("SELECT 1 FROM reminder_links WHERE link_id=? AND status IN ('pending','scheduled','paused_by_forget','needs_reconcile')").get(target.id))
        && !['cancel', 'keep_minimal'].includes(taskAction)) throw memoryError('TASK_CHOICE_REQUIRED');
      const linked = targets.filter(target => target.type === 'reminder' && this.db.prepare("SELECT 1 FROM reminder_links WHERE link_id=? AND status IN ('pending','scheduled','paused_by_forget','needs_reconcile')").get(target.id));
      if (taskAction === 'keep_minimal' && (retainedReminders.length !== linked.length
        || linked.some(target => !retainedReminders.some(entry => entry.link_id === target.id && entry.scope_id === ctx.scopeId && entry.actor_id === ctx.actorId)))) throw memoryError('TASK_CHOICE_REQUIRED');
      for (const entry of retainedReminders) entry.text = this.minimalReminderText(entry.text);
      const epoch = this.#bump(ctx.scopeId); const schedulerIds = [];
      for (const target of targets) {
        if (!TYPES.has(target.type)) throw memoryError('INVALID_LINEAGE');
        this.db.prepare('INSERT INTO tombstones VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING').run(target.type, target.id, ctx.scopeId, epoch, this.now());
        if (target.type === 'event') {
          // The server-computed closure can include an assistant reply stored
          // for another group participant, but never grants their user input.
          const source = this.db.prepare("SELECT platform_id FROM raw_events WHERE event_id=? AND scope_id=? AND (actor_id=? OR kind='assistant')")
            .get(target.id, ctx.scopeId, ctx.actorId);
          if (!source) continue;
          this.db.prepare("INSERT INTO tombstones VALUES ('platform_event',?,?,?,?) ON CONFLICT DO NOTHING").run(platformKey(ctx.scopeId, source.platform_id), ctx.scopeId, epoch, this.now());
        }
      }
      if (this.journal) this.journal.record(this.db.prepare(
        'SELECT scope_id AS scope,target_type AS kind,target_id AS target FROM tombstones WHERE scope_id=? AND epoch=?'
      ).all(ctx.scopeId,epoch), () => this.continuations.record(retainedReminders));
      else this.continuations.record(retainedReminders);
      // Children first (FKs), then source rows, then lineage edges.
      for (const target of targets) {
        if (target.type === 'reminder') {
          const link = this.db.prepare('SELECT scheduler_id FROM reminder_links WHERE link_id=?').get(target.id);
          if (link?.scheduler_id) schedulerIds.push(link.scheduler_id);
          this.db.prepare("UPDATE reminder_links SET status='canceled',payload='{}' WHERE link_id=?").run(target.id);
        }
        if (target.type === 'job') this.db.prepare("UPDATE async_jobs SET status='canceled',payload='{}',source_ids='[]',lease_epoch=lease_epoch+1 WHERE job_id=?").run(target.id);
        if (target.type === 'snapshot') this.db.prepare('DELETE FROM compiled_snapshots WHERE snapshot_id=?').run(target.id);
        if (target.type === 'topic') this.db.prepare('DELETE FROM topic_slots WHERE slot_id=?').run(target.id);
      }
      for (const target of targets.filter(target => target.type === 'memory')) this.db.prepare('DELETE FROM memories WHERE memory_id=?').run(target.id);
      for (const target of targets.filter(target => target.type === 'event')) this.db.prepare("DELETE FROM raw_events WHERE event_id=? AND scope_id=? AND (actor_id=? OR kind='assistant')").run(target.id, ctx.scopeId, ctx.actorId);
      for (const target of targets) this.db.prepare('DELETE FROM memory_lineage WHERE (child_type=? AND child_id=?) OR (parent_type=? AND parent_id=?)').run(target.type, target.id, target.type, target.id);
      this.db.prepare('UPDATE scopes SET frozen=0 WHERE scope_id=?').run(ctx.scopeId);
      this.db.prepare('DELETE FROM forget_plans WHERE scope_id=?').run(ctx.scopeId);
      return { deleted: true, epoch, schedulerIds, targets: targets.length, retainedReminders: retainedReminders.map(entry => entry.link_id) };
    });
  }

  // Narrow durable outbox to the existing ReminderStore. These are intentions
  // and references, never a second due-time query or timer.
  minimalReminderText(value) { return text(safeContent(value), 200); }
  stageReminder(ctx, { sourceId, at, content, timezone = 'Asia/Shanghai' }) {
    return this.transaction(() => {
      this.#source(ctx, sourceId);
      if (ctx.kind !== 'private') throw memoryError('PRIVATE_DELIVERY_REQUIRED');
      integer(at);
      const payload = JSON.stringify({ at, text: safeContent(content).slice(0, 200), timezone });
      const requestKey = `memory-v2:${ctx.scopeId}:${sourceId}`;
      this.db.prepare("INSERT OR IGNORE INTO reminder_links(link_id,request_key,scope_id,actor_id,source_id,expected_epoch,status,payload) VALUES (?,?,?,?,?,?,'pending',?)")
        .run(id(), requestKey, ctx.scopeId, ctx.actorId, sourceId, this.ticket(ctx).epoch, payload);
      const link = this.db.prepare('SELECT * FROM reminder_links WHERE request_key=?').get(requestKey);
      this.#lineage('reminder', link.link_id, 'event', sourceId);
      return row(link);
    });
  }
  reminderLinks(ctx) {
    this.assertContext(ctx, { allowFrozen: true });
    const retained = this.continuations.links(ctx);
    return [...this.db.prepare('SELECT * FROM reminder_links WHERE scope_id=? AND actor_id=?').all(ctx.scopeId, ctx.actorId)
      .filter(link => !retained.some(entry => entry.link_id === link.link_id)).map(row), ...retained];
  }
  settleReminder(ctx, linkId, status, schedulerId = null) {
    this.assertContext(ctx, { allowFrozen: ['canceled', 'needs_reconcile'].includes(status) });
    if (!['scheduled', 'canceled', 'completed', 'expired', 'failed', 'needs_reconcile'].includes(status)) throw memoryError('INVALID_INPUT');
    if (this.continuations.get(linkId)) return this.continuations.settle(ctx, linkId, status);
    return Boolean(this.db.prepare('UPDATE reminder_links SET status=?,scheduler_id=coalesce(?,scheduler_id),payload=CASE WHEN ? IN (\'canceled\',\'completed\',\'expired\',\'failed\') THEN \'{}\' ELSE payload END WHERE link_id=? AND scope_id=? AND actor_id=? AND (status NOT IN (\'canceled\',\'completed\',\'expired\',\'failed\') OR status=?)')
      .run(status, schedulerId, status, linkId, ctx.scopeId, ctx.actorId, status).changes);
  }

  stats() {
    return Object.fromEntries(['scopes', 'memories', 'retention_pins', 'tombstones', 'async_jobs', 'reminder_links']
      .map(table => [table, this.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n]));
  }
}
