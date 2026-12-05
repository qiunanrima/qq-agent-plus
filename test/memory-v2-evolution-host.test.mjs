import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, test } from 'node:test';
import { MemoryV2 } from '../src/memory-v2/index.js';
import { normalizeMemoryV2Config, normalizeEvolutionHostConfig } from '../src/memory-v2/config.js';
import { ForgetJournal } from '../src/memory-v2/forget-journal.js';
import { registerMemoryV2Routes } from '../src/memory-v2/routes.js';
import { createRouter } from '../src/console/router.js';

const DAY = 86400000;
const BASE = Date.parse('2026-10-01T00:00:00Z');
const U1 = { botId: 'B1', kind: 'private', peerId: 'U1', actorId: 'U1' };
const A = { botId: 'B1', kind: 'group', peerId: 'A', actorId: 'U1' };
const B = { botId: 'B1', kind: 'group', peerId: 'B', actorId: 'U2' };
const code = wanted => error => error.code === wanted;
beforeEach(t => { t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network'); }); });

function fixture(t, { enabled = true, parentEnabled = true, proceduresEnabled = true, crossScopeEnabled = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-evolution-host-'));
  const dataDir = path.join(root, 'data');
  const config = { memoryV2: { enabled: parentEnabled, graduated: false,
    evolution: { enabled, proceduresEnabled, crossScopeEnabled, maxContextChars: 800 } } };
  let now = BASE, serial = 0, mailCalls = 0;
  const administrator = Object.freeze({ session: 'synthetic-console' });
  const administrators = new WeakSet([administrator]);
  let authorized = true;
  const deliveries = [], invalidations = [];
  const sender = { async sendTextBatch(chatKey, parts, options = {}) {
    options.beforeSend?.(); deliveries.push({ chatKey, parts, privateContext: options.privateContext });
    return { sent: parts.map(text => ({ text, messageId: `S${deliveries.length}` })), failed: [] };
  } };
  const make = () => new MemoryV2({ dataDir, config: () => config, now: () => now, sender,
    authorizeConsole: request => authorized && administrators.has(request) ? 'console-administrator' : null,
    authorize: ({ context }) => context.kind === 'private' && context.actorId === 'U1',
    readMail: async () => { mailCalls++; return [{ id: 'SYNTHETIC_MAIL', summary: 'PRIVATE_MAIL_BODY' }]; },
    onInvalidate: ctx => invalidations.push(ctx) });
  let memory = make();
  memory.sync();
  t.after(() => { memory.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const ctx = (identity = U1) => memory.context(identity);
  const operate = (action, input = {}, identity = U1, request = administrator) => memory.evolution.operate(request, ctx(identity), action, input);
  const ingress = async (identity = U1, content = 'A genuine synthetic conversation.', extra = {}) => {
    const event = { ...identity, platformId: `M${++serial}`, content, occurredAt: now, ...extra };
    await memory.handleIngress(event);
    const context = ctx(identity);
    const source = memory.store.db.prepare('SELECT * FROM raw_events WHERE scope_id=? AND platform_id=?').get(context.scopeId, event.platformId);
    return { event, source, ref: source && { type: 'event', id: source.event_id } };
  };
  const baseline = (identity = U1) => operate('defineBaseline', { name: `baseline-${++serial}`, text: 'Core identity stays administrator owned.', tendencies: { patience: 0 } }, identity);
  const mature = async (identity = U1, { behavior = 'Compare large shapes before adding detail.', n = 3 } = {}) => {
    const base = baseline(identity), sources = [];
    let growth;
    for (let i = 0; i < n; i++) {
      now += (i ? 7 * DAY : 0);
      const source = await ingress(identity, i ? 'Independent drawing practice.' : 'A_PRIVATE_EVENT_MARKER unique drawing narrative.');
      sources.push(source);
      growth = operate('recordGrowth', { ...(growth ? { familyId: growth.familyId } : { name: 'drawing', domain: 'knowledge', baselineId: base.id }),
        behavior, source: source.ref, expectedVersion: growth?.version || 0 }, identity);
    }
    return { growth, sources, base };
  };
  const prompt = (identity, entry) => {
    const turn = memory.beginTurn(identity);
    const context = memory.prepareTopicTurn(turn, [{ mid: entry.event.platformId, senderId: identity.actorId,
      text: entry.event.content, ts: entry.event.occurredAt }]);
    return { turn, context, input: context?.clarification || '' };
  };
  const recipe = (source, extra = {}) => operate('proposeProcedure', { name: 'mail recipe', domain: 'mail', source,
    expectedVersion: 0, spec: { trigger: 'mail_summary', preconditions: [], steps: ['mail.read'],
      outputFormat: 'List short summaries.', fallback: 'Report unavailable data.', toolVersions: { 'mail.read': '1' }, effects: ['read'] }, ...extra });
  return { root, dataDir, config, administrator, sender, deliveries, invalidations, ctx, ingress, operate, baseline, mature, prompt, recipe,
    advance(ms) { now += ms; }, get memory() { return memory; }, get mailCalls() { return mailCalls; },
    revokeConsole() { authorized = false; },
    authenticateRequest(request) { administrators.add(request); },
    reboot() { memory.close(); memory = make(); memory.sync(); return memory; },
    async snapshot(name = 'snapshot.sqlite') { const file = path.join(root, name); await memory.store.backup(file); return file; },
    restore(file) { const filename = memory.filename; memory.close(); fs.copyFileSync(file, filename); memory = make(); memory.sync(); return memory; } };
}

test('host defaults off, graduation is independent and never-enabled P3 creates no tables or journal', async t => {
  const f = fixture(t, { enabled: false });
  await f.ingress();
  assert.deepEqual(f.memory.store.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'evo_%'").all(), []);
  assert.equal(fs.existsSync(f.memory.journalDir + '-evolution'), false);
  f.config.memoryV2.graduated = true; f.memory.sync();
  assert.equal(f.memory.status().evolution.enabled, false);
  f.config.memoryV2.evolution.enabled = true; f.memory.sync();
  assert.equal(f.memory.status().evolution.initialized, true);
  const source = await f.ingress(); f.baseline();
  f.config.memoryV2.evolution.enabled = false; f.memory.sync();
  assert.equal(f.memory.status().evolution.initialized, true);
  assert.equal(f.memory.beginTurn(U1).evolution, null);
  assert.ok(f.memory.evolution.sourceList(f.administrator, f.ctx()).some(s => s.id === source.ref.id));
});

test('bounded nested configuration rejects malformed patches and unknown authority knobs', () => {
  assert.deepEqual(normalizeMemoryV2Config(undefined), { enabled: false, graduated: false });
  assert.equal(normalizeEvolutionHostConfig().enabled, false);
  for (const evolution of [null, true, { enabled: 1 }, { maxContextChars: -1 }, { maxContextChars: 1601 },
    { maxContextChars: 1.1 }, { isAdmin: true }, { autoApprove: true }, { __replace__: { enabled: true } }]) {
    assert.throws(() => normalizeMemoryV2Config({ evolution }, { strict: true }), code('INVALID_CONFIG'));
  }
  assert.equal(normalizeMemoryV2Config({ evolution: { maxContextChars: 0 } }, { strict: true }).evolution.maxContextChars, 0);
});

test('opaque authentication and real ingress evidence cannot be forged by model arguments or console selectors', async t => {
  const f = fixture(t), ctx = f.ctx(), base = f.baseline();
  assert.throws(() => f.memory.evolution.operate({ ...f.administrator }, ctx, 'inspect'), code('DENIED'));
  for (const request of [null, undefined, false]) {
    assert.throws(() => f.memory.evolution.operate(request, ctx, 'inspect'), code('DENIED'));
    assert.throws(() => f.memory.evolution.sourceList(request, ctx), code('DENIED'));
  }
  assert.throws(() => f.memory.evolution.operate(f.administrator, { ...ctx }, 'inspect'), code('DENIED'));
  const fabricated = f.memory.store.recordEvent(ctx, { platformId: 'MODEL', content: 'Claimed success.', occurredAt: BASE });
  const input = { name: 'forged', domain: 'capability', baselineId: base.id, behavior: 'Claimed real purchase.',
    source: { type: 'event', id: fabricated.event_id }, expectedVersion: 0 };
  assert.throws(() => f.operate('recordGrowth', input), code('INVALID_SOURCE'));
  const genuine = await f.ingress();
  assert.throws(() => f.operate('recordGrowth', { ...input, source: genuine.ref }, { ...U1, peerId: 'U2', actorId: 'U2' }), code('INVALID_SOURCE'));
  assert.throws(() => f.operate('recordProcedureResult', { outcome: 'succeeded', verified: true }), code('INVALID_INPUT'));
  f.revokeConsole();
  assert.throws(() => f.operate('defineBaseline', { name: 'bad', text: 'bad' }), code('DENIED'));
});

test('malformed source and operation bodies fail without creating a deletion preview', async t => {
  const f = fixture(t); await f.ingress();
  for (const ref of [null, false, {}, { type: 'event', id: 'x', verified: true }, { type: 'other', id: 'x' }]) {
    assert.throws(() => f.memory.evolution.sourceDetails(f.administrator, f.ctx(), ref), code('INVALID_INPUT'));
    assert.throws(() => f.memory.evolution.planSourceForget(f.administrator, f.ctx(), [ref]), code('INVALID_INPUT'));
  }
  assert.throws(() => f.operate('proposeProcedure', null), code('INVALID_INPUT'));
  assert.deepEqual(f.operate('inspect').pending, []);
  assert.equal(f.memory.store.assertContext(f.ctx()).frozen, 0);
});

test('temporary content, catch-up, no-store and default-off procedure switches do not create P3 evidence', async t => {
  const f = fixture(t, { proceduresEnabled: false });
  await f.ingress(U1, '这条不要记：TEMP_PRIVATE_MARKER');
  await f.ingress(U1, 'CATCHUP_PRIVATE_MARKER', { executeCommands: false });
  await f.ingress(U1, '以后不要记任何内容');
  await f.ingress(U1, 'BAN_PRIVATE_MARKER');
  const body = JSON.stringify(f.memory.store.db.prepare('SELECT * FROM raw_events').all());
  assert.ok(!body.includes('TEMP_PRIVATE_MARKER') && !body.includes('CATCHUP_PRIVATE_MARKER') && !body.includes('BAN_PRIVATE_MARKER'));
  assert.deepEqual(f.memory.evolution.sourceList(f.administrator, f.ctx()), []);
  assert.throws(() => f.recipe({ type: 'event', id: 'no-source' }), code('PROCEDURES_DISABLED'));
});

test('11 same-day bursts do not activate growth; per-turn dynamic input is bounded, scoped and guarded', async t => {
  const f = fixture(t), base = f.baseline(A);
  let growth;
  for (let i = 0; i < 12; i++) {
    const source = await f.ingress(A, 'Repeated same-day practice.');
    growth = f.operate('recordGrowth', { ...(growth ? { familyId: growth.familyId } : { name: 'spam', domain: 'habit', baselineId: base.id }),
      source: source.ref, behavior: 'Check large shapes.', expectedVersion: growth?.version || 0 }, A);
  }
  assert.equal(growth.status, 'candidate');
  const other = await f.ingress(B, 'How do I draw?');
  assert.ok(!f.prompt(B, other).input.includes('Check large shapes.'));
  const mature = await f.mature(A);
  const local = f.prompt(A, mature.sources.at(-1));
  assert.match(local.input, /Compare large shapes/);
  assert.equal(local.turn.sensitive, true);
  assert.ok(!local.input.includes('A_PRIVATE_EVENT_MARKER') && !local.input.includes(mature.growth.id));
  f.config.memoryV2.evolution.maxContextChars = 5; f.memory.sync();
  assert.throws(local.turn.guard, code('STALE_EVOLUTION'));
  assert.ok(!f.prompt(A, mature.sources.at(-1)).input.includes('Compare large shapes'));
});

test('14 only exact administrator-reviewed general text crosses scopes, with a real reviewer identity', async t => {
  const f = fixture(t), g = await f.mature(A);
  const other = await f.ingress(B, 'Drawing tips please.');
  assert.equal(f.prompt(B, other).input, '');
  const proposal = f.operate('proposePublication', { growthIds: [g.growth.id], category: 'general_knowledge', text: 'Start from large shapes.' }, A);
  assert.equal(f.prompt(B, other).input, '');
  assert.throws(() => f.operate('reviewPublication', { familyId: proposal.familyId, expectedVersion: proposal.version,
    decision: 'approve', contentHash: 'different', review: {} }, A), code('CONTENT_CHANGED'));
  const approved = f.operate('reviewPublication', { familyId: proposal.familyId, expectedVersion: proposal.version,
    decision: 'approve', contentHash: proposal.contentHash,
    review: { privacy: 'no_private_facts', generality: 'reusable', narrative: 'no_identifying_events_or_phrasing' } }, A);
  assert.equal(approved.reviewerId, 'console-administrator');
  const prompt = f.prompt(B, other);
  assert.match(prompt.input, /Start from large shapes/);
  for (const secret of ['A_PRIVATE_EVENT_MARKER', 'Compare large shapes before', g.growth.id, g.sources[0].ref.id, f.ctx(A).scopeId]) {
    assert.ok(!prompt.input.includes(secret));
  }
  f.config.memoryV2.evolution.crossScopeEnabled = false; f.memory.sync();
  assert.throws(prompt.turn.guard, code('STALE_EVOLUTION'));
  assert.equal(f.prompt(B, other).input, '');
});

test('rollback and source revocation block already-generated replies at the final sender boundary', async t => {
  const f = fixture(t), g = await f.mature();
  const { turn } = f.prompt(U1, g.sources.at(-1));
  f.operate('rollbackGrowth', { familyId: g.growth.familyId, expectedVersion: g.growth.version, targetVersion: 0 });
  await assert.rejects(f.memory.wrapSender(turn).sendTextBatch('private:U1', ['OLD_GENERATED_TEXT']), code('STALE_EVOLUTION'));
  assert.deepEqual(f.deliveries, []);
  assert.ok(!f.prompt(U1, g.sources.at(-1)).input.includes('Compare large shapes'));
});

test('13 existing P1 deletion quarantines global growth, redacts history and deletes verified host metadata', async t => {
  const f = fixture(t), g = await f.mature();
  const ctx = f.ctx(), source = g.sources[0].source;
  const memory = f.memory.store.reviseMemory(ctx, { sourceId: source.event_id, content: 'A_PRIVATE_EVENT_MARKER', factKey: 'drawing' });
  const old = f.memory.beginTurn(U1), plan = f.memory.planForget(ctx, memory.memory_id);
  assert.throws(old.guard);
  assert.throws(() => f.memory.beginTurn(B), code('DELETION_PENDING'));
  f.memory.commitForget(ctx, plan);
  const families = f.operate('inspect').families;
  assert.ok(!JSON.stringify(families).includes('A_PRIVATE_EVENT_MARKER'));
  assert.equal(families.find(item => item.id === g.growth.familyId).versions.at(-1).status, 'candidate');
  assert.equal(f.memory.store.db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(source.event_id), undefined);
  assert.equal(f.memory.evolution.sourceList(f.administrator, ctx).filter(item => item.id === source.event_id).length, 0);
  f.reboot();
  assert.equal(f.memory.beginTurn(U1).evolution.items.length, 0);
  assert.throws(() => f.operate('rollbackGrowth', { familyId: g.growth.familyId, expectedVersion: g.growth.version + 1,
    targetVersion: g.growth.version }), code('REDACTED_VERSION'));
});

test('13 multiple surviving bases are recomputed and preview cancellation restores use without resurrection', async t => {
  const f = fixture(t), g = await f.mature(U1, { n: 5 });
  const ctx = f.ctx();
  let plan = f.memory.evolution.planSourceForget(f.administrator, ctx, [g.sources[0].ref]);
  f.memory.evolution.finishSourceForget(f.administrator, ctx, { planId: plan.id, cancel: true });
  assert.equal(f.memory.beginTurn(U1).evolution.items.length, 1);
  plan = f.memory.evolution.planSourceForget(f.administrator, ctx, [g.sources[0].ref]);
  f.memory.evolution.finishSourceForget(f.administrator, ctx, { planId: plan.id });
  const current = f.operate('inspect').families[0].versions.at(-1);
  assert.equal(current.status, 'active'); assert.equal(current.body.supportDays, 4);
  assert.ok(!JSON.stringify(f.memory.store.db.prepare('SELECT * FROM raw_events').all()).includes('A_PRIVATE_EVENT_MARKER'));
  assert.equal(f.memory.beginTurn(U1).evolution.items.length, 1);
});

test('redacted history remains selectable after the last raw source is deleted', async t => {
  const f = fixture(t), source = await f.ingress(); f.recipe(source.ref);
  const plan = f.memory.evolution.planSourceForget(f.administrator, f.ctx(), [source.ref]);
  f.memory.evolution.finishSourceForget(f.administrator, f.ctx(), { planId: plan.id });
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM raw_events').get().n, 0);
  assert.deepEqual(f.memory.scopes()[0].actors, ['U1']);
  assert.equal(f.operate('inspect').families[0].versions.at(-1).status, 'revoked');
});

test('restore replays independent P3 deletion authority before any consumer, including disabled inspection', async t => {
  const f = fixture(t), g = await f.mature();
  const snapshot = await f.snapshot();
  const plan = f.memory.evolution.planSourceForget(f.administrator, f.ctx(), [g.sources[0].ref]);
  f.memory.evolution.finishSourceForget(f.administrator, f.ctx(), { planId: plan.id });
  f.config.memoryV2.evolution.enabled = false;
  f.restore(snapshot);
  assert.equal(f.memory.evolution.sourceList(f.administrator, f.ctx()).filter(item => item.id === g.sources[0].ref.id).length, 0);
  assert.ok(!JSON.stringify(f.operate('inspect')).includes('A_PRIVATE_EVENT_MARKER'));
  f.config.memoryV2.evolution.enabled = true;
  assert.equal(f.memory.beginTurn(U1).evolution.items.length, 0);
});

test('a snapshot predating ingestion cannot reaccept the deleted platform message under a new event UUID', async t => {
  const f = fixture(t); f.baseline();
  const snapshot = await f.snapshot();
  const event = await f.ingress(U1, 'PREINGEST_FORGOTTEN_MARKER');
  const plan = f.memory.evolution.planSourceForget(f.administrator, f.ctx(), [event.ref]);
  f.memory.evolution.finishSourceForget(f.administrator, f.ctx(), { planId: plan.id });
  f.restore(snapshot);
  assert.deepEqual(await f.memory.handleIngress(event.event), { handled: true });
  assert.equal(f.memory.store.db.prepare('SELECT 1 FROM raw_events WHERE platform_id=?').get(event.event.platformId), undefined);
});

test('a backup predating P3 enablement still discovers its retained deletion journal while disabled', async t => {
  const f = fixture(t, { enabled: false });
  await f.ingress();
  const snapshot = await f.snapshot();
  f.config.memoryV2.evolution.enabled = true; f.memory.sync();
  const event = await f.ingress(U1, 'PRE_P3_BACKUP_FORGOTTEN_MARKER');
  const plan = f.memory.evolution.planSourceForget(f.administrator, f.ctx(), [event.ref]);
  f.memory.evolution.finishSourceForget(f.administrator, f.ctx(), { planId: plan.id });
  f.config.memoryV2.evolution.enabled = false; f.restore(snapshot);
  assert.equal(f.memory.status().evolution.initialized, true);
  assert.deepEqual(await f.memory.handleIngress(event.event), { handled: true });
  assert.equal(f.memory.store.db.prepare('SELECT 1 FROM raw_events WHERE platform_id=?').get(event.event.platformId), undefined);
  assert.deepEqual(f.operate('inspect').families, []);
});

test('source cleanup and unfreezing commit together and remain recoverable after a local write fails', async t => {
  const f = fixture(t), event = await f.ingress();
  const ctx = f.ctx(), plan = f.memory.evolution.planSourceForget(f.administrator, ctx, [event.ref]);
  f.memory.store.db.exec(`CREATE TRIGGER fail_host_cleanup BEFORE DELETE ON evo_host_forgets
    BEGIN SELECT RAISE(ABORT,'Synthetic cleanup failure'); END`);
  assert.throws(() => f.memory.evolution.finishSourceForget(f.administrator, ctx, { planId: plan.id }), /Synthetic cleanup failure/);
  assert.equal(f.memory.store.assertContext(ctx, { allowFrozen: true }).frozen, 1);
  assert.ok(f.operate('inspect').pending.some(item => item.id === plan.id));
  assert.throws(() => f.memory.evolution.finishSourceForget(f.administrator, ctx, { planId: plan.id, cancel: true }), code('DELETION_PENDING'));
  f.memory.store.db.exec('DROP TRIGGER fail_host_cleanup');
  f.reboot();
  f.memory.evolution.finishSourceForget(f.administrator, f.ctx(), { planId: plan.id });
  assert.equal(f.memory.store.assertContext(f.ctx()).frozen, 0);
  assert.deepEqual(f.operate('inspect').pending, []);
  assert.equal(f.memory.store.db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(event.ref.id), undefined);
});

test('overlapping P1 and P3 deletion previews cannot release one another and linked cancellation survives restart', async t => {
  const f = fixture(t), event = await f.ingress();
  let ctx = f.ctx();
  const memory = f.memory.store.reviseMemory(ctx, { sourceId: event.ref.id, content: 'Synthetic fact.', factKey: 'fact' });
  const sourcePlan = f.memory.evolution.planSourceForget(f.administrator, ctx, [event.ref]);
  assert.throws(() => f.memory.planForget(ctx, memory.memory_id), code('DELETION_PENDING'));
  assert.throws(() => f.memory.cancelForget(ctx, f.memory.store.assertContext(ctx, { allowFrozen: true }).cache_epoch), code('DELETION_PENDING'));
  f.memory.evolution.finishSourceForget(f.administrator, ctx, { planId: sourcePlan.id, cancel: true });
  const linked = f.memory.planForget(ctx, memory.memory_id);
  assert.throws(() => f.memory.evolution.planSourceForget(f.administrator, ctx, [event.ref]), code('SCOPE_FROZEN'));
  f.reboot(); ctx = f.ctx();
  f.memory.cancelForget(ctx, linked.epoch);
  assert.equal(f.memory.status().evolution.blocked, false);
  assert.equal(f.memory.store.assertContext(ctx).frozen, 0);
  assert.ok(f.memory.store.db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(event.ref.id));
});

for (const appended of [false, true]) test(`linked deletion recovers after P1 journal ${appended ? 'acknowledgement is lost' : 'append fails'} without losing older source closure`, async t => {
  const f = fixture(t);
  let ctx = f.ctx();
  const older = f.memory.store.recordEvent(ctx, { platformId: 'OLDER_P1_ONLY', content: 'OLD_P1_PRIVATE_BODY', occurredAt: BASE - 1 });
  f.memory.store.reviseMemory(ctx, { sourceId: older.event_id, content: 'Old value.', factKey: 'linked-fact' });
  const event = await f.ingress();
  const current = f.memory.store.reviseMemory(ctx, { sourceId: event.ref.id, content: 'New value.', factKey: 'linked-fact', expectedRevision: 1 });
  f.recipe(event.ref);
  const planned = f.memory.planForget(ctx, current.memory_id);
  const p1Journal = f.memory.store.journal.id, original = ForgetJournal.prototype.record;
  const mock = t.mock.method(ForgetJournal.prototype, 'record', function (targets) {
    if (this.id === p1Journal) {
      if (appended) original.call(this, targets);
      throw new Error('Synthetic P1 journal failure');
    }
    return original.call(this, targets);
  });
  assert.throws(() => f.memory.commitForget(ctx, planned), /Synthetic P1 journal failure/);
  assert.ok(f.memory.store.db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(event.ref.id));
  assert.equal(f.memory.store.assertContext(ctx, { allowFrozen: true }).frozen, 1);
  mock.mock.restore(); f.reboot(); ctx = f.ctx();
  assert.equal(f.memory.status().evolution.blocked, true);
  const pending = f.operate('inspect').pending[0];
  assert.equal(Boolean(pending.recoverable), appended);
  if (appended) f.memory.evolution.finishSourceForget(f.administrator, ctx, { planId: pending.id });
  else {
    assert.ok(f.memory.store.db.prepare('SELECT 1 FROM memories WHERE memory_id=?').get(current.memory_id));
    assert.ok(f.memory.store.db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(older.event_id));
    const retried = f.memory.planForget(ctx, current.memory_id);
    f.memory.commitForget(ctx, retried);
  }
  assert.equal(f.memory.store.assertContext(ctx).frozen, 0);
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM raw_events').get().n, 0);
  assert.equal(f.memory.status().evolution.blocked, false);
  assert.deepEqual(f.operate('inspect').pending, []);
  assert.equal(f.memory.beginTurn(U1).evolution.items.length, 0);
});

test('missing or replaced P3 journal blocks startup even with evolution disabled', async t => {
  const f = fixture(t); f.baseline();
  const binding = f.memory.store.db.prepare('SELECT * FROM evo_host_binding').get();
  const file = path.join(f.memory.journalDir + '-evolution', binding.name);
  f.memory.close(); fs.renameSync(file, file + '.held');
  f.config.memoryV2.evolution.enabled = false;
  assert.throws(() => f.reboot(), code('EVOLUTION_UNAVAILABLE'));
  assert.equal(fs.existsSync(file), false);
});

test('journal write failure persists quarantine and cannot be canceled after append was attempted', async t => {
  const f = fixture(t), g = await f.mature();
  const ctx = f.ctx(), plan = f.memory.evolution.planSourceForget(f.administrator, ctx, [g.sources[0].ref]);
  const original = ForgetJournal.prototype.record;
  const mock = t.mock.method(ForgetJournal.prototype, 'record', () => { throw new Error('Synthetic disk full'); });
  assert.throws(() => f.memory.evolution.finishSourceForget(f.administrator, ctx, { planId: plan.id }), /Synthetic disk full/);
  assert.throws(() => f.memory.evolution.finishSourceForget(f.administrator, ctx, { planId: plan.id, cancel: true }), code('DELETION_PENDING'));
  mock.mock.restore(); assert.equal(ForgetJournal.prototype.record, original);
  f.reboot();
  assert.equal(f.memory.status().evolution.blocked, true);
  assert.deepEqual(f.operate('inspect').families, []);
  assert.ok(f.operate('inspect').pending.some(item => item.id === plan.id));
  f.memory.evolution.finishSourceForget(f.administrator, f.ctx(), { planId: plan.id });
  assert.equal(f.memory.status().evolution.blocked, false);
  assert.equal(f.memory.beginTurn(U1).evolution.items.length, 0);
});

test('procedures learn only from actual authorized read receipts on independent source requests', async t => {
  const f = fixture(t), source = await f.ingress();
  const proposed = f.recipe(source.ref);
  let result = await f.memory.summarizeMail(f.memory.beginTurn(U1));
  assert.equal(result.procedure, undefined);
  assert.equal(f.mailCalls, 1);
  await f.memory.summarizeMail(f.memory.beginTurn(U1));
  let current = f.operate('inspect').families.find(item => item.id === proposed.familyId).versions.at(-1);
  assert.equal(current.body.successCount, 1, 'the same source request cannot become independent success evidence');
  assert.equal(current.body.stage, 'candidate');
  await f.ingress(U1, 'A second independent request to summarize mail.');
  const turn = f.memory.beginTurn(U1);
  await f.memory.summarizeMail(turn); assert.equal(turn.guard(), true);
  current = f.operate('inspect').families.find(item => item.id === proposed.familyId).versions.at(-1);
  assert.equal(current.body.stage, 'verified'); assert.equal(current.body.successCount, 2);
  result = await f.memory.summarizeMail(f.memory.beginTurn(U1));
  assert.equal(result.procedure.authorizesActions, false);
  assert.equal(result.procedure.outputFormat, 'List short summaries.');
  const rows = f.memory.store.db.prepare('SELECT * FROM evo_host_runs').all();
  assert.equal(rows.length, 2); assert.ok(rows.every(row => row.receipt_id && row.outcome === 'succeeded'));
  assert.ok(!JSON.stringify(rows).includes('PRIVATE_MAIL_BODY'));
  assert.deepEqual(f.deliveries, []);
});

test('an older turn keeps its own source request when newer ingress arrives before the mail read', async t => {
  const f = fixture(t), first = await f.ingress(); f.recipe(first.ref);
  const old = f.memory.beginTurn(U1);
  const second = await f.ingress(U1, 'A newer independent request.');
  await f.memory.summarizeMail(old);
  assert.equal(f.memory.store.db.prepare('SELECT source_id FROM evo_host_runs').get().source_id, first.ref.id);
  await f.memory.summarizeMail(f.memory.beginTurn(U1));
  assert.deepEqual(f.memory.store.db.prepare('SELECT source_id FROM evo_host_runs ORDER BY occurred_at,rowid').all().map(row => row.source_id),
    [first.ref.id, second.ref.id]);
  assert.throws(() => f.memory.evolution.assertCurrent(f.ctx(B), old.evolution), code('DENIED'));
});

test('explicit scoped output formats require authentic directives and enter only the current dynamic turn', async t => {
  const f = fixture(t), source = await f.ingress(U1, '以后回复格式：Use three concise sentences.');
  f.operate('proposeProcedure', { name: 'format', domain: 'chat', source: source.ref, expectedVersion: 0, explicitFormat: true,
    spec: { trigger: 'chat', preconditions: [], steps: [], outputFormat: 'Use three concise sentences.',
      fallback: 'Ask for clarification.', toolVersions: {}, effects: [] } });
  assert.match(f.prompt(U1, source).input, /Use three concise sentences/);
  const other = await f.ingress(B, 'Hello.');
  assert.ok(!f.prompt(B, other).input.includes('Use three concise sentences'));
  f.config.memoryV2.evolution.proceduresEnabled = false;
  assert.ok(!f.prompt(U1, source).input.includes('Use three concise sentences'));
});

test('unknown or malformed tool outcomes pause learning and never trigger an automatic retry or external send', async t => {
  const f = fixture(t), source = await f.ingress(); f.recipe(source.ref);
  let calls = 0;
  f.memory.readMail = async () => { calls++; throw new Error('Synthetic timeout'); };
  await assert.rejects(f.memory.summarizeMail(f.memory.beginTurn(U1)), /Synthetic timeout/);
  const current = f.operate('inspect').families[0].versions.at(-1);
  assert.equal(current.status, 'paused'); assert.equal(current.body.successCount, 0);
  f.reboot(); assert.equal(calls, 1); assert.deepEqual(f.deliveries, []);
  f.config.memoryV2.evolution.enabled = false;
  await f.memory.summarizeMail(f.memory.beginTurn(U1));
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM evo_host_runs').get().n, 1);
});

test('malformed adapter replies never count as successful procedure receipts and repeated failures pause use', async t => {
  const f = fixture(t), source = await f.ingress(); f.recipe(source.ref);
  f.memory.readMail = async () => [{ id: '', summary: 'INVALID_MAIL_RESULT' }];
  for (let index = 0; index < 2; index++) {
    if (index) await f.ingress(U1, 'A second independent malformed read.');
    await assert.rejects(f.memory.summarizeMail(f.memory.beginTurn(U1)), code('INVALID_TOOL_RESULT'));
  }
  const current = f.operate('inspect').families[0].versions.at(-1);
  assert.equal(current.status, 'paused'); assert.equal(current.body.successCount, 0);
  assert.ok(f.memory.store.db.prepare('SELECT outcome FROM evo_host_runs').all().every(row => row.outcome === 'failed'));
  assert.deepEqual(f.deliveries, []);
});

test('real console routes require authentication, confirmation and exact operation envelopes', async t => {
  const f = fixture(t); const ctx = f.ctx();
  const json = (res, status, body) => { res.status = status; res.body = body; };
  const authenticated = new WeakSet();
  const router = createRouter({ authorize: req => authenticated.has(req), json });
  registerMemoryV2Routes(router, { memory: f.memory, json, readBody: async req => req.body, auditWrite: () => {} });
  const call = async (body, authorized = true, route = 'evolution/operate') => {
    const req = { method: 'POST', url: `/api/memory-v2/${route}`, body };
    if (authorized) { authenticated.add(req); f.authenticateRequest(req); }
    const res = {};
    await router.handle(req, res);
    return res;
  };
  const body = { scopeId: ctx.scopeId, actorId: ctx.actorId, action: 'defineBaseline', input: { name: 'route', text: 'Core.' } };
  assert.equal((await call(body, false)).status, 401);
  assert.equal((await call(body)).body.code, 'CONFIRMATION_REQUIRED');
  assert.equal((await call({ ...body, confirm: true, isAdmin: true })).body.code, 'INVALID_INPUT');
  assert.equal((await call({ ...body, confirm: true })).body.ok, true);
  assert.equal((await call({ scopeId: ctx.scopeId, actorId: ctx.actorId }, true, 'evolution/records')).body.baselines.length, 1);
});
