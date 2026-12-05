// Empty synthetic databases and authenticated synthetic identities only.
// No application configuration, data directory, network, models or services.
import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../src/core/sqlite.js';
import { MemoryV2Evolution, EVOLUTION_DEFAULTS, EVOLUTION_RULES, normalizeEvolutionConfig } from '../src/memory-v2/evolution.js';

const BASE = Date.parse('2026-10-01T12:00:00Z'), DAY = 86400000;
const code = wanted => error => error.code === wanted;

// The journal is independently retained, like ForgetJournal, but wholly in
// memory. Backup/restore tests clone only the domain DB, never this authority.
function journalFixture(t) {
  const db = openDatabase(':memory:'); t.after(() => db.close());
  db.exec('CREATE TABLE entries(seq INTEGER PRIMARY KEY,scope TEXT,kind TEXT,target TEXT,UNIQUE(scope,kind,target))');
  const journal = {
    id: 'synthetic-journal', fail: false,
    record(entries) {
      if (this.fail) throw new Error('synthetic journal unavailable');
      for (const e of entries) db.prepare('INSERT OR IGNORE INTO entries(scope,kind,target) VALUES(?,?,?)').run(e.scope, e.kind, e.target);
    },
    replayInto(target, apply) {
      target.exec('BEGIN IMMEDIATE');
      try {
        for (const e of db.prepare('SELECT scope,kind,target FROM entries ORDER BY seq').all()) {
          if (apply(target, e) !== true) throw new Error('replay refused');
        }
        target.exec('COMMIT');
      } catch (error) { target.exec('ROLLBACK'); throw error; }
    },
    entries: () => db.prepare('SELECT scope,kind,target FROM entries ORDER BY seq').all().map(e => ({ ...e }))
  };
  return journal;
}
function fixture(t, initial = { enabled: true }) {
  const db = openDatabase(':memory:'); t.after(() => db.close());
  const contexts = new WeakSet(), records = new Map(), journal = journalFixture(t);
  let config = { ...initial }, now = BASE, serial = 0, resolveCalls = 0;
  const context = (actorId = 'U1', scopeId = 'B1.private.U1', isAdmin = false, botId = 'B1') => {
    const c = Object.freeze({ actorId, scopeId, isAdmin, botId }); contexts.add(c); return c;
  };
  const u1 = context(), u2 = context('U2', 'B1.private.U2');
  const a = context('U1', 'B1.group.A'), b = context('U1', 'B1.group.B');
  const admin = context('ADMIN', 'B1.private.ADMIN', true);
  const authenticate = c => { if (!contexts.has(c)) throw new Error('unverified'); return c; };
  const resolveEvidence = ({ actor, ref, scopeId, purpose }) => {
    resolveCalls++;
    const s = records.get(ref.id);
    if (!s || s.type !== ref.type || (scopeId && scopeId !== s.scopeId)) return null;
    // Internal validation exposes canonical metadata, never source body text.
    if (purpose !== 'validate' && !actor.isAdmin && (actor.actorId !== s.actorId || actor.scopeId !== s.scopeId)) return null;
    return { ...s };
  };
  const options = { db, authenticate, resolveEvidence, deletionJournal: journal, config: () => config, now: () => now };
  const domain = new MemoryV2Evolution(options);
  const source = (c = u1, extra = {}) => {
    const s = { type: 'event', id: `S${++serial}`, botId: c.botId, scopeId: c.scopeId, actorId: c.actorId,
      kind: 'interaction', occurredAt: now, revision: 1, status: 'active', verified: true, ...extra };
    records.set(s.id, s); return { type: s.type, id: s.id };
  };
  let baseline;
  const getBaseline = () => baseline ??= domain.defineBaseline(admin, { name: 'core-v1', text: 'Stable synthetic identity; afraid of thunder.', tendencies: { caution: 0.4 } });
  const growth = (c = u1, extra = {}) => domain.recordGrowth(c, { name: `trait-${++serial}`, domain: 'habit',
    baselineId: getBaseline().id, source: source(c), behavior: 'Take a short pause before answering.', expectedVersion: 0, ...extra });
  const mature = (c = u1, domainName = 'knowledge', behaviors = Array(3).fill('Separate light and shadow.')) => {
    let g;
    for (let i = 0; i < 3; i++) {
      if (i) now += 7 * DAY;
      const s = source(c, domainName === 'capability' ? { type: 'execution', kind: 'execution', outcome: 'succeeded', receiptId: `receipt-${serial}`, runId: `run-${serial}` } : {});
      g = growth(c, { ...(g ? { familyId: g.familyId } : {}), domain: domainName, source: s,
        behavior: behaviors[i], expectedVersion: g?.version ?? 0 });
    }
    assert.equal(g.status, 'active'); return g;
  };
  const spec = extra => ({ trigger: 'mail_summary', preconditions: ['Read access is checked by runtime.'],
    steps: ['Sort by deadline.'], outputFormat: 'A concise list.', fallback: 'Ask the owner.',
    toolVersions: { mail: '1' }, effects: ['read'], ...extra });
  const procedure = (c = u1, extra = {}) => domain.proposeProcedure(c, { name: `proc-${++serial}`, domain: 'mail',
    source: source(c, { kind: 'user' }), spec: spec(), expectedVersion: 0, ...extra });
  const result = (p, c = u1, extra = {}) => source(c, { type: 'execution', kind: 'execution',
    outcome: 'succeeded', receiptId: `receipt-${serial}`, runId: `run-${serial}`, procedureId: p.id, toolVersions: p.toolVersions, ...extra });
  const success = (p, c = u1, extra = {}) => domain.recordProcedureResult(c, { familyId: p.familyId,
    expectedVersion: p.version, source: result(p, c, extra) });
  return { db, domain, journal, records, context, u1, u2, a, b, admin, source, growth, mature, procedure, success, result, spec,
    options, getBaseline, config: value => { config = value; }, advance: ms => { now += ms; },
    calls: () => resolveCalls };
}

test('defaults are off; construction, graduation and disabled reads create no mutable state', t => {
  const f = fixture(t, { graduated: true });
  assert.deepEqual(EVOLUTION_DEFAULTS, { enabled: false, graduated: false, crossScopeEnabled: false });
  assert.equal(f.domain.status(f.admin).initialized, false);
  assert.deepEqual(f.domain.compile(f.u1), { items: [], ticket: null });
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'evo_%'").get().n, 0);
  assert.throws(() => f.growth(), code('DISABLED'));
  assert.throws(() => normalizeEvolutionConfig({ enabled: 'yes' }));
  assert.throws(() => normalizeEvolutionConfig({ enabled: true, unknown: true }));
});

test('proof-bearing schema is versioned and incompatible standalone versions fail before evidence is read', t => {
  const f = fixture(t); f.growth();
  assert.equal(f.db.prepare('SELECT schema_version FROM evo_meta').get().schema_version, 2);
  const sources = f.db.prepare('SELECT * FROM evo_sources').all();
  for (const version of [1, 3]) {
    f.db.prepare('UPDATE evo_meta SET schema_version=?').run(version);
    const reopened = new MemoryV2Evolution(f.options);
    const calls = f.calls();
    assert.throws(() => reopened.compile(f.u1), code('UNSUPPORTED_SCHEMA'));
    assert.equal(f.calls(), calls);
    assert.deepEqual(f.db.prepare('SELECT * FROM evo_sources').all(), sources);
  }
});

test('authenticated actor context and genuine canonical sources cannot be supplied by model arguments', t => {
  const f = fixture(t);
  assert.throws(() => f.domain.status({ ...f.admin }), code('DENIED'));
  assert.throws(() => f.domain.defineBaseline(f.u1, { name: 'x', text: 'x' }), code('DENIED'));
  const baseline = f.getBaseline();
  assert.throws(() => f.growth(f.u1, { source: { type: 'event', id: 'invented' } }), code('INVALID_SOURCE'));
  assert.throws(() => f.growth(f.u1, { source: f.source(f.u2) }), code('INVALID_SOURCE'));
  assert.throws(() => f.growth(f.u1, { source: { ...f.source(), verified: true } }), code('INVALID_INPUT'));
  assert.throws(() => f.growth(f.u1, { source: f.source(f.u1, { verified: false }) }), code('INVALID_SOURCE'));
  assert.throws(() => f.growth(f.u1, { domain: 'core_identity' }), code('PROTECTED_DOMAIN'));
  assert.equal(f.db.prepare('SELECT body FROM evo_baselines WHERE id=?').get(baseline.id).body.includes('Stable synthetic identity'), true);
  assert.throws(() => f.domain.recordGrowth(f.u1, { isAdmin: true }), code('INVALID_INPUT'));
});

test('11 one-group same-day spam cannot change identity or activate growth; rollback appends compensation', t => {
  const f = fixture(t), baseline = f.getBaseline();
  const original = f.db.prepare('SELECT body FROM evo_baselines WHERE id=?').get(baseline.id).body;
  let g = f.growth(f.a);
  for (let i = 0; i < 30; i++) g = f.growth(f.a, { familyId: g.familyId, source: f.source(f.a), expectedVersion: g.version });
  assert.equal(g.supportDays, 1); assert.equal(g.status, 'candidate');
  assert.deepEqual(f.domain.compile(f.a).items, []);
  assert.throws(() => f.domain.rollbackGrowth(f.a, { familyId: g.familyId, targetVersion: 0, expectedVersion: g.version }), code('DENIED'));
  const active = f.mature(f.a, 'habit');
  assert.equal(f.domain.compile(f.a).items.length, 1);
  const old = f.domain.compile(f.a).ticket;
  const rollback = f.domain.rollbackGrowth(f.admin, { familyId: active.familyId, targetVersion: 0, expectedVersion: active.version });
  assert.equal(rollback.version, active.version + 1); assert.equal(rollback.status, 'revoked');
  assert.deepEqual(f.domain.compile(f.a).items, []);
  assert.throws(() => f.domain.assertCurrent(f.a, old), code('STALE_EVOLUTION'));
  assert.equal(f.db.prepare('SELECT body FROM evo_baselines WHERE id=?').get(baseline.id).body, original);
  const history = f.domain.inspect(f.admin, { familyId: active.familyId })[0].versions;
  assert.equal(history.length, 4); assert.equal(history.at(-1).body.reason, 'admin_compensation');
});

test('deduplication, counterexamples, bounded tendencies, ordinary decay and deterministic compilation', t => {
  const f = fixture(t), source = f.source();
  let g = f.growth(f.u1, { source, domain: 'tendency' });
  const duplicate = f.growth(f.u1, { familyId: g.familyId, source, domain: 'tendency', expectedVersion: g.version });
  assert.equal(duplicate.duplicate, true); assert.equal(duplicate.version, g.version);
  f.advance(7 * DAY); g = f.growth(f.u1, { familyId: g.familyId, expectedVersion: g.version });
  f.advance(7 * DAY); g = f.growth(f.u1, { familyId: g.familyId, expectedVersion: g.version });
  assert.equal(g.status, 'active'); assert.ok(g.change <= EVOLUTION_RULES.maxTendencyChange);
  const before = f.domain.compile(f.u1).items;
  f.advance(365 * DAY); assert.deepEqual(f.domain.compile(f.u1).items, before);
  for (let i = 0; i < 5; i++) {
    f.advance(DAY); g = f.growth(f.u1, { familyId: g.familyId, expectedVersion: g.version,
      polarity: 'counter', behavior: 'A counterexample.' });
  }
  assert.equal(g.status, 'candidate'); assert.equal(g.counterDays, 5);
  assert.deepEqual(f.domain.compile(f.u1).items, []);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM evo_versions WHERE family_id=? AND is_current=1').get(g.familyId).n, 1);
});

test('14 group B receives only exact administrator-reviewed general text; group A narrative stays local', t => {
  const f = fixture(t), g = f.mature(f.a, 'knowledge', Array(3).fill('A_PRIVATE_DRAWING_MARKER: unique red umbrella episode.'));
  assert.deepEqual(f.domain.compile(f.b).items, []);
  assert.throws(() => f.domain.proposePublication(f.a, { growthIds: [g.id], category: 'general_knowledge', text: 'Study light and shadow.' }), code('CROSS_SCOPE_DISABLED'));
  f.config({ enabled: true, crossScopeEnabled: true });
  const p = f.domain.proposePublication(f.a, { growthIds: [g.id], category: 'general_knowledge', text: 'Study light and shadow.' });
  assert.deepEqual(f.domain.compile(f.b).items, []);
  const approve = { familyId: p.familyId, expectedVersion: p.version, decision: 'approve', contentHash: p.contentHash,
    review: { privacy: 'no_private_facts', generality: 'reusable', narrative: 'no_identifying_events_or_phrasing' } };
  assert.throws(() => f.domain.reviewPublication(f.a, approve), code('DENIED'));
  assert.throws(() => f.domain.reviewPublication(f.admin, { ...approve, contentHash: 'wrong' }), code('CONTENT_CHANGED'));
  assert.throws(() => f.domain.reviewPublication(f.admin, { ...approve, review: {} }), code('CONTENT_REVIEW_REQUIRED'));
  assert.throws(() => f.domain.inspect(f.b, { familyId: p.familyId }), code('DENIED'));
  f.domain.reviewPublication(f.admin, approve);
  const output = f.domain.compile(f.b);
  assert.deepEqual(output.items, [{ text: 'Study light and shadow.', domain: 'knowledge',
    epistemicType: 'admin_reviewed_general_experience', tense: 'learned_habit' }]);
  assert.ok(!JSON.stringify(output).includes('A_PRIVATE'));
  assert.ok(!JSON.stringify(output).includes('B1.group.A'));
  assert.ok(!JSON.stringify(output).includes('growthIds'));
  assert.equal(f.domain.assertCurrent(f.b, output.ticket), true);
  assert.throws(() => f.domain.assertCurrent(f.a, output.ticket), code('STALE_EVOLUTION'));
});

test('publication review rejects identifying narrative; habits need independent scopes and relationships stay local', t => {
  const f = fixture(t); f.config({ enabled: true, crossScopeEnabled: true });
  const g = f.mature(f.a, 'knowledge');
  const p = f.domain.proposePublication(f.a, { growthIds: [g.id], category: 'general_knowledge', text: 'Private story with names removed.' });
  f.domain.reviewPublication(f.admin, { familyId: p.familyId, expectedVersion: p.version, decision: 'reject', contentHash: p.contentHash });
  assert.deepEqual(f.domain.compile(f.b).items, []);
  const habit = f.mature(f.a, 'habit');
  assert.throws(() => f.domain.proposePublication(f.a, { growthIds: [habit.id], category: 'abstract_habit', text: 'Pause before answering.' }), code('CROSS_SCENARIO_REQUIRED'));
  const relation = f.mature(f.a, 'relationship');
  assert.throws(() => f.domain.proposePublication(f.a, { growthIds: [relation.id], category: 'abstract_habit', text: 'A relationship rule.' }), code('PROTECTED_DOMAIN'));
  assert.deepEqual(f.domain.compile(f.b).items, []);
});

test('13 removing the only basis revokes growth and scrubs old bodies; rollback cannot restore the secret', t => {
  const f = fixture(t), s = f.source(), g = f.growth(f.u1, { source: s, behavior: 'ONLY_SECRET_MARKER' });
  const output = f.domain.compile(f.u1), plan = f.domain.planForget(f.u1, { sources: [s] });
  assert.throws(() => f.domain.compile(f.u1), code('DELETION_PENDING'));
  assert.throws(() => f.domain.assertCurrent(f.u1, output.ticket), code('DELETION_PENDING'));
  assert.throws(() => f.domain.commitForget(f.u2, { planId: plan.id }), code('DENIED'));
  assert.equal(f.domain.commitForget(f.u1, { planId: plan.id }).deleted, true);
  const history = f.domain.inspect(f.u1, { familyId: g.familyId })[0].versions;
  assert.equal(history[0].status, 'redacted'); assert.deepEqual(history[0].body, {});
  assert.equal(history.at(-1).status, 'revoked');
  assert.ok(!JSON.stringify(history).includes('ONLY_SECRET_MARKER'));
  assert.throws(() => f.domain.rollbackGrowth(f.admin, { familyId: g.familyId, targetVersion: 1,
    expectedVersion: history.at(-1).version }), code('REDACTED_VERSION'));
  assert.throws(() => f.growth(f.u1, { familyId: g.familyId, source: s, expectedVersion: history.at(-1).version }), code('DELETED_SOURCE'));
  assert.deepEqual(Object.keys(f.journal.entries()[0]).sort(), ['kind', 'scope', 'target']);
});

test('13 multiple bases recompute from surviving independently attributed observations, including historical-only dependencies', t => {
  const f = fixture(t), secret = f.source();
  let g = f.growth(f.u1, { source: secret, behavior: 'REMOVABLE_SECRET' });
  const originalId = g.id;
  for (let i = 0; i < 3; i++) {
    f.advance(7 * DAY); g = f.growth(f.u1, { familyId: g.familyId, expectedVersion: g.version, behavior: 'Clean independently confirmed habit.' });
  }
  const other = f.mature(f.u2);
  f.domain.retractEvidence(f.u1, { sources: [secret] });
  const versions = f.domain.inspect(f.u1, { familyId: g.familyId })[0].versions;
  const recomputed = versions.at(-1);
  assert.equal(recomputed.status, 'active'); assert.equal(recomputed.body.supportDays, 3);
  assert.equal(recomputed.body.behaviors.length, 1);
  assert.ok(!JSON.stringify(versions).includes('REMOVABLE_SECRET'));
  assert.equal(versions.find(v => v.id === originalId).status, 'redacted');
  assert.equal(f.domain.compile(f.u2).items.length, 1);
  assert.equal(f.domain.inspect(f.u2, { familyId: other.familyId })[0].versions.at(-1).status, 'active');
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('13 deleting published evidence revokes global output and old response tickets immediately', t => {
  const f = fixture(t); f.config({ enabled: true, crossScopeEnabled: true });
  const g = f.mature(f.a), p = f.domain.proposePublication(f.a, { growthIds: [g.id], category: 'general_knowledge', text: 'PUBLIC_DERIVATIVE_MARKER' });
  f.domain.reviewPublication(f.admin, { familyId: p.familyId, expectedVersion: p.version, contentHash: p.contentHash,
    decision: 'approve', review: { privacy: 'no_private_facts', generality: 'reusable', narrative: 'no_identifying_events_or_phrasing' } });
  const before = f.domain.compile(f.b); assert.equal(before.items.length, 1);
  const evidence = f.domain.inspect(f.admin, { familyId: g.familyId })[0].versions.at(-1).sources[0];
  f.domain.retractEvidence(f.a, { sources: [{ type: evidence.type, id: evidence.id }] });
  assert.deepEqual(f.domain.compile(f.b).items, []);
  assert.throws(() => f.domain.assertCurrent(f.b, before.ticket), code('STALE_EVOLUTION'));
  assert.ok(!JSON.stringify(f.domain.inspect(f.admin, { familyId: p.familyId })).includes('PUBLIC_DERIVATIVE_MARKER'));
});

test('15 settings, fiction, reports, assistant statements and real tool receipts have distinct provenance and tense', t => {
  const f = fixture(t); f.getBaseline();
  const setting = f.source(f.admin, { kind: 'setting' }), fiction = f.source(f.u1, { kind: 'fiction', sceneId: 'SCENE1' });
  const actual = f.source(f.u1, { type: 'execution', kind: 'execution', outcome: 'succeeded', receiptId: 'verified-receipt' });
  assert.equal(f.domain.provenance(f.admin, setting).type, 'character_setting');
  assert.equal(f.domain.provenance(f.admin, setting).actual, false);
  assert.throws(() => f.domain.provenance(f.u1, fiction), code('FICTION_SCENE_REQUIRED'));
  assert.equal(f.domain.provenance(f.u1, fiction, { sceneId: 'SCENE1' }).tense, 'within_scene');
  assert.equal(f.domain.provenance(f.u1, actual).tense, 'confirmed_result');
  assert.equal(f.domain.provenance(f.u1, actual).actual, true);
  for (const kind of ['setting', 'fiction', 'assistant', 'user']) {
    assert.throws(() => f.growth(f.u1, { source: f.source(f.u1, { kind }) }), code('UNSUPPORTED_EVIDENCE'));
  }
  assert.throws(() => f.growth(f.u1, { source: f.source(f.u1, { type: 'execution', kind: 'execution', outcome: 'unknown' }) }), code('UNSUPPORTED_EVIDENCE'));
  assert.equal(f.domain.provenance(f.u1, f.source(f.u1, { kind: 'assistant' })).actual, false);
  assert.equal(f.domain.provenance(f.u1, f.source(f.u1, { kind: 'user' })).tense, 'reported');
  assert.equal(f.growth(f.u1, { source: actual, domain: 'capability' }).status, 'candidate');
});

test('procedure candidates require independent verified runs; silence, claimed successes, duplicates and wrong versions do not validate', t => {
  const f = fixture(t); let p = f.procedure();
  assert.equal(p.stage, 'candidate');
  assert.deepEqual(f.domain.loadProcedures(f.u1, { trigger: 'mail_summary', toolVersions: { mail: '1' } }).procedures, []);
  assert.throws(() => f.domain.recordProcedureResult(f.u1, { familyId: p.familyId, expectedVersion: p.version,
    source: f.result(p, f.u1, { receiptId: undefined }) }), code('INVALID_INPUT'));
  assert.throws(() => f.domain.recordProcedureResult(f.u1, { familyId: p.familyId, expectedVersion: p.version,
    source: f.result(p, f.u1, { procedureId: 'model-claimed' }) }), code('UNSUPPORTED_EVIDENCE'));
  assert.throws(() => f.domain.recordProcedureResult(f.u1, { familyId: p.familyId, expectedVersion: p.version,
    source: f.result(p, f.u1, { toolVersions: { mail: '2' } }) }), code('UNSUPPORTED_EVIDENCE'));
  p = f.success(p, f.u1, { runId: 'independent1' }); assert.equal(p.stage, 'candidate');
  assert.throws(() => f.success(p, f.u1, { runId: 'independent1' }), code('DUPLICATE_EXECUTION'));
  p = f.success(p, f.u1, { runId: 'independent2' }); assert.equal(p.stage, 'verified');
  p = f.domain.promoteSkill(f.u1, { familyId: p.familyId, expectedVersion: p.version }); assert.equal(p.stage, 'skill');
  const loaded = f.domain.loadProcedures(f.u1, { trigger: 'mail_summary', toolVersions: { mail: '1' } });
  assert.equal(loaded.procedures.length, 1); assert.equal(loaded.procedures[0].authorizesActions, false);
  assert.equal(f.domain.assertCurrent(f.u1, loaded.ticket), true);
  assert.deepEqual(f.domain.loadProcedures(f.a, { trigger: 'mail_summary', toolVersions: { mail: '1' } }).procedures, []);
  assert.deepEqual(f.domain.loadProcedures(f.u2, { trigger: 'mail_summary', toolVersions: { mail: '1' } }).procedures, []);
});

test('explicit user output format is usable directly only with a matching authentic directive', t => {
  const f = fixture(t), spec = f.spec({ preconditions: [], steps: [], toolVersions: {}, effects: [] });
  assert.throws(() => f.procedure(f.u1, { spec, explicitFormat: true }), code('EXPLICIT_INSTRUCTION_REQUIRED'));
  const source = f.source(f.u1, { kind: 'user', directive: { kind: 'procedure_format', outputFormat: spec.outputFormat } });
  const p = f.procedure(f.u1, { source, spec, explicitFormat: true });
  assert.equal(p.stage, 'verified'); assert.equal(p.successCount, 0);
  const loaded = f.domain.loadProcedures(f.u1, { trigger: 'mail_summary', toolVersions: {} });
  assert.equal(loaded.procedures.length, 1);
  assert.throws(() => f.procedure(f.u1, { source, explicitFormat: true, spec: f.spec() }), code('EXPLICIT_INSTRUCTION_REQUIRED'));
});

test('tool upgrades, repeated failures, unknown outcomes and user rework pause procedures without performing or retrying actions', t => {
  const f = fixture(t); let p = f.success(f.success(f.procedure()));
  const old = f.domain.loadProcedures(f.u1, { trigger: 'mail_summary', toolVersions: { mail: '1' } });
  assert.deepEqual(f.domain.syncToolVersions(f.u1, { mail: '2' }), { paused: 1 });
  assert.throws(() => f.domain.assertCurrent(f.u1, old.ticket), code('STALE_EVOLUTION'));
  assert.deepEqual(f.domain.loadProcedures(f.u1, { trigger: 'mail_summary', toolVersions: { mail: '1' } }).procedures, []);
  p = f.success(f.procedure(), f.u1, { outcome: 'failed', receiptId: undefined });
  assert.equal(p.status, 'active');
  p = f.success(p, f.u1, { outcome: 'failed', receiptId: undefined }); assert.equal(p.status, 'paused');
  assert.throws(() => f.success(p), code('PROCEDURE_PAUSED'));
  p = f.success(f.procedure(), f.u1, { outcome: 'unknown', receiptId: undefined }); assert.equal(p.status, 'paused');
  let rework = f.procedure(); rework = f.success(rework, f.u1, { runId: 'rework-run' }); rework = f.success(rework);
  const source = f.source(f.u1, { kind: 'user', directive: { kind: 'rework', runId: 'rework-run' } });
  rework = f.domain.recordProcedureRework(f.u1, { familyId: rework.familyId, expectedVersion: rework.version, runId: 'rework-run', source });
  assert.equal(rework.status, 'paused'); assert.equal(rework.stage, 'candidate'); assert.equal(rework.successCount, 1);
});

test('procedure changes cannot inherit success or grant send/delete/permission authority', t => {
  const f = fixture(t); let p = f.success(f.success(f.procedure()));
  p = f.procedure(f.u1, { familyId: p.familyId, expectedVersion: p.version,
    spec: f.spec({ steps: ['Send a summary.'], effects: ['send', 'delete', 'permission'] }) });
  assert.equal(p.stage, 'candidate'); assert.equal(p.successCount, 0);
  assert.equal(p.authorizesActions, false);
  assert.deepEqual(p.requiresAuthorization, ['delete', 'permission', 'send']);
  p = f.success(f.success(p));
  const output = f.domain.loadProcedures(f.u1, { trigger: 'mail_summary', toolVersions: { mail: '1' } });
  assert.equal(output.procedures[0].authorizesActions, false);
  assert.deepEqual(output.procedures[0].requiresAuthorization, ['delete', 'permission', 'send']);
});

test('procedure deletion scrubs old specs/results, recomputes counts and requires renewed review', t => {
  const f = fixture(t), creation = f.source(f.u1, { kind: 'user' });
  let p = f.procedure(f.u1, { source: creation, spec: f.spec({ steps: ['PROCEDURE_PRIVATE_MARKER'] }) });
  const execution = f.result(p); p = f.domain.recordProcedureResult(f.u1, { familyId: p.familyId, expectedVersion: p.version, source: execution });
  p = f.success(p); assert.equal(p.stage, 'verified');
  f.domain.retractEvidence(f.u1, { sources: [execution] });
  let history = f.domain.inspect(f.u1, { familyId: p.familyId })[0].versions;
  assert.equal(history.at(-1).body.successCount, 1); assert.equal(history.at(-1).status, 'paused');
  f.domain.retractEvidence(f.u1, { sources: [creation] });
  history = f.domain.inspect(f.u1, { familyId: p.familyId })[0].versions;
  assert.equal(history.at(-1).status, 'revoked');
  assert.ok(!JSON.stringify(history).includes('PROCEDURE_PRIVATE_MARKER'));
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM evo_specs').get().n, 0);
});

test('disabled mode preserves inspection/data while blocking learning and injection; privacy cleanup still works', t => {
  const f = fixture(t), g = f.mature();
  const output = f.domain.compile(f.u1), source = f.domain.inspect(f.u1, { familyId: g.familyId })[0].versions.at(-1).sources[0];
  f.config({ enabled: false, graduated: true });
  assert.deepEqual(f.domain.compile(f.u1).items, []);
  assert.equal(f.domain.inspect(f.u1, { familyId: g.familyId })[0].versions.length, 3);
  assert.throws(() => f.growth(), code('DISABLED'));
  assert.throws(() => f.domain.assertCurrent(f.u1, output.ticket), code('STALE_EVOLUTION'));
  f.domain.retractEvidence(f.u1, { sources: [{ type: source.type, id: source.id }] });
  f.config({ enabled: true });
  assert.deepEqual(f.domain.compile(f.u1).items, []);
  assert.equal(f.domain.status(f.admin).graduated, false);
});

test('source revocation, epoch changes, adapter failure and config failure fence existing output without model fallback', t => {
  const f = fixture(t), g = f.mature(), output = f.domain.compile(f.u1);
  const source = f.domain.inspect(f.u1, { familyId: g.familyId })[0].versions.at(-1).sources[0];
  f.records.get(source.id).revision++;
  assert.deepEqual(f.domain.compile(f.u1).items, []);
  assert.throws(() => f.domain.assertCurrent(f.u1, output.ticket), code('STALE_EVOLUTION'));
  f.records.delete(source.id);
  assert.deepEqual(f.domain.compile(f.u1).items, []);
  f.config({ enabled: 'invalid' });
  assert.throws(() => f.domain.compile(f.u1), code('INVALID_CONFIG'));
});

test('journal failure leaves durable quarantine, retry is idempotent and foreign actors remain protected', t => {
  const f = fixture(t), source = f.source(), g = f.growth(f.u1, { source, behavior: 'QUARANTINED_SECRET' });
  const plan = f.domain.planForget(f.u1, { sources: [source] }); f.journal.fail = true;
  assert.throws(() => f.domain.commitForget(f.u1, { planId: plan.id }));
  assert.equal(f.domain.status(f.admin).blocked, true);
  assert.throws(() => f.domain.compile(f.u1), code('DELETION_PENDING'));
  assert.throws(() => f.domain.inspect(f.admin), code('DELETION_PENDING'));
  const reopened = new MemoryV2Evolution(f.options);
  assert.throws(() => reopened.compile(f.u1), code('DELETION_PENDING'));
  assert.deepEqual(reopened.pendingForgetPlans(f.u1), [plan]);
  assert.deepEqual(reopened.pendingForgetPlans(f.u2), []);
  f.journal.fail = false; reopened.commitForget(f.u1, { planId: plan.id });
  assert.equal(reopened.commitForget(f.u1, { planId: plan.id }).deleted, true);
  assert.ok(!JSON.stringify(reopened.inspect(f.u1, { familyId: g.familyId })).includes('QUARANTINED_SECRET'));
  assert.throws(() => reopened.planForget(f.u2, { sources: [source] }));
});

// Copy an in-memory consistent SQLite snapshot using SQLite's own iterdump
// equivalent: schema plus bound row values. No filesystem artifacts are used.
function snapshot(db) {
  const tables = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all();
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY rowid").all();
  return tables.map(table => ({ ...table, rows: db.prepare(`SELECT * FROM "${table.name}"`).all().map(r => ({ ...r })) })).concat([{ indexes }]);
}
function restore(t, image) {
  const db = openDatabase(':memory:'); t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=OFF; BEGIN');
  for (const table of image.filter(x => x.name)) {
    db.exec(table.sql);
    for (const row of table.rows) db.prepare(`INSERT INTO "${table.name}" VALUES(${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
  }
  for (const index of image.at(-1).indexes) db.exec(index.sql);
  db.exec('COMMIT; PRAGMA foreign_keys=ON');
  return db;
}

test('13 restore replays independent ID-only deletion authority across old growth/procedure versions and publications', t => {
  const f = fixture(t); f.config({ enabled: true, crossScopeEnabled: true });
  const g = f.mature(f.a), p = f.domain.proposePublication(f.a, { growthIds: [g.id], category: 'general_knowledge', text: 'RESTORE_PRIVATE_DERIVATIVE' });
  f.domain.reviewPublication(f.admin, { familyId: p.familyId, expectedVersion: p.version, decision: 'approve', contentHash: p.contentHash,
    review: { privacy: 'no_private_facts', generality: 'reusable', narrative: 'no_identifying_events_or_phrasing' } });
  const procSource = f.source(f.a, { kind: 'user' });
  f.procedure(f.a, { source: procSource, spec: f.spec({ steps: ['RESTORE_PROCEDURE_SECRET'] }) });
  const evidence = f.domain.inspect(f.admin, { familyId: g.familyId })[0].versions.at(-1).sources[0];
  const old = snapshot(f.db);
  f.domain.retractEvidence(f.a, { sources: [{ type: evidence.type, id: evidence.id }, procSource] });
  const restoredDb = restore(t, old), restored = new MemoryV2Evolution({ ...f.options, db: restoredDb });
  assert.deepEqual(restored.compile(f.b).items, []);
  const all = JSON.stringify(restored.inspect(f.admin));
  assert.ok(!all.includes('RESTORE_PRIVATE_DERIVATIVE')); assert.ok(!all.includes('RESTORE_PROCEDURE_SECRET'));
  const reopened = new MemoryV2Evolution({ ...f.options, db: restoredDb });
  assert.equal(JSON.stringify(reopened.inspect(f.admin)), all);
  assert.deepEqual(restoredDb.prepare('PRAGMA foreign_key_check').all(), []);
  const wrong = new MemoryV2Evolution({ ...f.options, db: restore(t, old), deletionJournal: { ...f.journal, id: 'wrong-authority' } });
  assert.throws(() => wrong.compile(f.b), code('DELETION_JOURNAL_MISMATCH'));
});

test('restore from before ingestion still rejects a subsequently deleted source; source IDs remain account scoped', t => {
  const f = fixture(t); f.getBaseline(); const old = snapshot(f.db);
  const source = f.source(); f.growth(f.u1, { source, behavior: 'NEVER_RESURRECT' });
  f.domain.retractEvidence(f.u1, { sources: [source] });
  const restored = new MemoryV2Evolution({ ...f.options, db: restore(t, old) }); restored.sync();
  assert.throws(() => restored.recordGrowth(f.u1, { name: 'revival', domain: 'habit', baselineId: f.getBaseline().id,
    source, behavior: 'NEVER_RESURRECT', expectedVersion: 0 }), code('DELETED_SOURCE'));
  const otherBot = f.context('U1', 'B2.private.U1', false, 'B2');
  assert.deepEqual(restored.compile(otherBot).items, []);
  assert.throws(() => restored.inspect(otherBot, { familyId: f.growth(f.u1).familyId }), code('DENIED'));
});
