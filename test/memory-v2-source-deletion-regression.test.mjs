import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MemoryV2 } from '../src/memory-v2/index.js';
import { ForgetJournal } from '../src/memory-v2/forget-journal.js';
import { replayDeletion } from '../src/memory-v2/store-recovery.js';

const identity = { botId: 'synthetic-bot', kind: 'private', peerId: 'owner', actorId: 'owner' };
const denied = code => error => error.code === code;

function fixture(t, { workEnabled = true } = {}) {
  const temp = path.join(os.tmpdir(), 'opencode');
  fs.mkdirSync(temp, { recursive: true });
  const root = fs.mkdtempSync(path.join(temp, 'source-deletion-'));
  const request = Object.freeze({ session: 'synthetic-admin' });
  const config = { admin: { ownerUin: 'owner' }, memoryV2: { enabled: true,
    evolution: { enabled: true }, work: { enabled: workEnabled } } };
  let now = Date.parse('2026-11-01T00:00:00Z'), serial = 0;
  const unexpected = () => { throw new Error('Unexpected model, network or external action'); };
  t.mock.method(globalThis, 'fetch', unexpected);
  const make = () => new MemoryV2({ dataDir: path.join(root, 'data'), config: () => config, now: () => now,
    authorizeConsole: candidate => candidate === request ? 'administrator' : null,
    authorize: () => true, readMail: unexpected, workModel: unexpected,
    sender: { sendTextBatch: unexpected } });
  let memory = make();
  memory.sync();
  t.after(() => { memory.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return {
    root, request, config,
    get memory() { return memory; },
    ctx(who = identity) { return memory.store.context(who); },
    async source(content = 'Synthetic conversation.', who = identity) {
      const event = { ...who, platformId: `synthetic-${++serial}`, occurredAt: ++now, content };
      await memory.handleIngress(event);
      const source = memory.store.db.prepare('SELECT * FROM raw_events WHERE scope_id=? AND platform_id=?')
        .get(memory.context(who).scopeId, event.platformId);
      return { event, source, ref: { type: 'event', id: source.event_id } };
    },
    plan(entry, ctx = this.ctx()) { return memory.evolution.planSourceForget(request, ctx, [entry.ref]); },
    finish(plan, extra = {}, ctx = this.ctx()) { return memory.evolution.finishSourceForget(request, ctx, { planId: plan.id, ...extra }); },
    reboot() { memory.close(); memory = make(); memory.sync(); },
    async snapshot() { const file = path.join(root, `snapshot-${++serial}.sqlite`); await memory.store.backup(file); return file; },
    restore(file) { const filename = memory.filename; memory.close(); fs.copyFileSync(file, filename); memory = make(); memory.sync(); }
  };
}

async function family(f) {
  const entries = [], versions = [], snapshots = [];
  for (let i = 0; i < 3; i++) {
    const entry = await f.source(`SYNTHETIC_FAMILY_SOURCE_${i}`);
    entries.push(entry);
    versions.push(f.memory.store.reviseMemory(f.ctx(), { sourceId: entry.ref.id, factKey: 'synthetic-fact',
      content: `SYNTHETIC_REVISION_${i}`, expectedRevision: i }));
    snapshots.push(f.memory.store.saveSnapshot(f.ctx(), { ticket: f.memory.store.ticket(f.ctx()),
      sourceIds: [versions[i].memory_id], content: `SYNTHETIC_CACHE_${i}` }));
  }
  return { entries, versions, snapshots };
}

async function project(f, entry, marker = 'SYNTHETIC_PROJECT') {
  const work = f.memory.work, ctx = f.ctx();
  const created = work.projects.create(ctx, { sourceId: entry.ref.id, title: `${marker}_TITLE`, goal: `${marker}_GOAL` });
  const later = await f.source(`${marker}_UPDATE`);
  const revised = work.projects.decide(ctx, { projectId: created.project_id, expectedRevision: 1,
    sourceId: later.ref.id, key: 'synthetic-decision', expectedVersion: 0, text: `${marker}_DECISION`, rationale: `${marker}_RATIONALE` });
  const last = await f.source(`${marker}_ITEM_SOURCE`);
  work.projects.item(ctx, { projectId: created.project_id, expectedRevision: revised.revision,
    sourceId: last.ref.id, title: `${marker}_ITEM` });
  // Synthetic metadata only: no file/resource adapter is consulted.
  f.memory.store.db.prepare('INSERT INTO work_resources VALUES(?,?,?,?,?,?)')
    .run(`${marker}_RESOURCE`, created.project_id, 'fixture', `${marker}_REF`, '1', `${marker}_SUMMARY`);
  return created.project_id;
}

function assertProjectErased(f, projectId) {
  const db = f.memory.store.db;
  const project = db.prepare('SELECT title,goal,progress_summary,status FROM work_projects WHERE project_id=?').get(projectId);
  assert.deepEqual({ ...project }, { title: '', goal: '', progress_summary: '', status: 'deleted' });
  for (const table of ['work_project_revisions', 'work_decisions', 'work_items', 'work_resources']) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE project_id=?`).get(projectId).n, 0, table);
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM work_links WHERE child_type='project' AND child_id=?").get(projectId).n, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
}

function assertFamilyErased(f, data) {
  const db = f.memory.store.db;
  assert.equal(db.prepare('SELECT count(*) AS n FROM memories WHERE family_id=?').get(data.versions[0].family_id).n, 0);
  for (const version of data.versions) {
    assert.ok(db.prepare("SELECT 1 FROM tombstones WHERE scope_id=? AND target_type='memory' AND target_id=?")
      .get(f.ctx().scopeId, version.memory_id));
  }
  for (const snapshot of data.snapshots) assert.equal(db.prepare('SELECT 1 FROM compiled_snapshots WHERE snapshot_id=?').get(snapshot), undefined);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
}

for (const index of [0, 2]) test(`source deletion from revision ${index + 1} erases the complete family and derived caches`, async t => {
  const f = fixture(t), data = await family(f), ctx = f.ctx();
  const untouched = await f.source('Independent source.');
  const survivor = f.memory.store.reviseMemory(ctx, { sourceId: untouched.ref.id, factKey: 'independent', content: 'Independent fact.' });
  const plan = f.plan(data.entries[index]);
  assert.equal(f.memory.store.assertContext(ctx, { allowFrozen: true }).frozen, 1);
  assert.equal(f.memory.evolution.status().blocked, true);
  assert.equal(f.finish(plan).deleted, true);
  assertFamilyErased(f, data);
  assert.ok(f.memory.store.db.prepare('SELECT 1 FROM memories WHERE memory_id=?').get(survivor.memory_id));
  assert.equal(f.memory.store.assertContext(ctx).frozen, 0);
  assert.equal(f.memory.evolution.status().blocked, false);
  assert.equal(f.memory.store.db.prepare('SELECT status FROM evo_forget_plans WHERE id=?').get(plan.id).status, 'completed');
  const epoch = f.memory.store.ticket(ctx).epoch;
  for (let repeat = 0; repeat < 2; repeat++) f.memory.store.transaction(() => {
    assert.equal(replayDeletion(f.memory.store.db, { scope: ctx.scopeId, kind: 'event', target: data.entries[index].ref.id }), true);
  });
  assert.equal(f.memory.store.ticket(ctx).epoch, epoch);
  assertFamilyErased(f, data);
  f.reboot(); assertFamilyErased(f, data);
});

test('source deletion scrubs independent work project history while disabled and cancellation preserves it', async t => {
  const f = fixture(t), source = await f.source(), projectId = await project(f, source);
  const independent = await f.source('Independent project source.');
  const survivor = f.memory.work.projects.create(f.ctx(), { sourceId: independent.ref.id, title: 'Independent title', goal: 'Independent goal' });
  let plan = f.plan(source);
  assert.throws(() => f.memory.work.projects.get(f.ctx(), projectId), denied('SCOPE_FROZEN'));
  f.finish(plan, { cancel: true });
  assert.equal(f.memory.work.projects.get(f.ctx(), projectId, { history: true }).revisions.length, 3);
  f.config.memoryV2.work.enabled = false; f.memory.sync();
  plan = f.plan(source); f.finish(plan);
  assertProjectErased(f, projectId);
  assert.equal(f.memory.work.projects.get(f.ctx(), survivor.project_id).title, 'Independent title');
  const before = JSON.stringify(f.memory.store.db.prepare('SELECT * FROM work_projects ORDER BY project_id').all());
  f.memory.store.transaction(() => replayDeletion(f.memory.store.db, { scope: f.ctx().scopeId, kind: 'event', target: source.ref.id }));
  assert.equal(JSON.stringify(f.memory.store.db.prepare('SELECT * FROM work_projects ORDER BY project_id').all()), before);
  f.reboot(); assertProjectErased(f, projectId);
});

test('project derived from an older memory revision is included in a later source deletion', async t => {
  const f = fixture(t), data = await family(f), entry = await f.source('Independent project seed.');
  const projectId = await project(f, entry);
  f.memory.work.link(f.ctx(), 'project', projectId, 'memory', data.versions[0].memory_id);
  f.finish(f.plan(data.entries[2]));
  assertFamilyErased(f, data); assertProjectErased(f, projectId);
});

test('disabled restore replays source authority over all revisions and snapshot-only work/cache closure', async t => {
  const f = fixture(t), data = await family(f), projectId = await project(f, data.entries[0]);
  const file = await f.snapshot();
  // These derived caches/history have expired on the live database. Only the
  // restored lineage can discover them; they are absent from the live preview.
  const db = f.memory.store.db;
  for (const snapshot of data.snapshots) {
    db.prepare('DELETE FROM compiled_snapshots WHERE snapshot_id=?').run(snapshot);
    db.prepare("DELETE FROM memory_lineage WHERE child_type='snapshot' AND child_id=?").run(snapshot);
  }
  for (const table of ['work_project_revisions', 'work_decisions', 'work_items', 'work_resources']) db.prepare(`DELETE FROM ${table} WHERE project_id=?`).run(projectId);
  db.prepare('DELETE FROM work_projects WHERE project_id=?').run(projectId);
  db.prepare("DELETE FROM work_links WHERE child_type='project' AND child_id=?").run(projectId);
  f.finish(f.plan(data.entries[0]));
  f.config.memoryV2.enabled = false; f.config.memoryV2.evolution.enabled = false; f.config.memoryV2.work.enabled = false;
  f.restore(file);
  assertFamilyErased(f, data); assertProjectErased(f, projectId);
  assert.equal(f.memory.store.db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(data.entries[0].ref.id), undefined);
  const before = JSON.stringify(f.memory.store.db.prepare('SELECT * FROM work_projects').all());
  f.reboot(); assertFamilyErased(f, data); assertProjectErased(f, projectId);
  assert.equal(JSON.stringify(f.memory.store.db.prepare('SELECT * FROM work_projects').all()), before);
});

test('a failed work scrub rolls back source cleanup, remains frozen and recovers from the retained journal', async t => {
  const f = fixture(t), data = await family(f), projectId = await project(f, data.entries[2]);
  const plan = f.plan(data.entries[2]), db = f.memory.store.db;
  db.exec("CREATE TRIGGER fail_source_project_scrub BEFORE DELETE ON work_project_revisions BEGIN SELECT RAISE(ABORT,'Synthetic work scrub failure'); END");
  assert.throws(() => f.finish(plan), /Synthetic work scrub failure/);
  assert.ok(db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(data.entries[2].ref.id));
  assert.equal(db.prepare('SELECT count(*) AS n FROM memories WHERE family_id=?').get(data.versions[0].family_id).n, 3);
  assert.equal(db.prepare('SELECT status FROM evo_forget_plans WHERE id=?').get(plan.id).status, 'committing');
  assert.equal(f.memory.store.assertContext(f.ctx(), { allowFrozen: true }).frozen, 1);
  assert.throws(() => f.finish(plan, { cancel: true }), denied('DELETION_PENDING'));
  db.exec('DROP TRIGGER fail_source_project_scrub');
  f.reboot(); assertFamilyErased(f, data); assertProjectErased(f, projectId);
  assert.equal(f.memory.store.assertContext(f.ctx(), { allowFrozen: true }).frozen, 1);
  f.finish(plan);
  assert.equal(f.memory.store.assertContext(f.ctx()).frozen, 0);
  assert.equal(f.memory.evolution.status().blocked, false);
  f.reboot(); assertFamilyErased(f, data); assertProjectErased(f, projectId);
});

test('a backup predating the deleted newer source still erases its older memory family and project', async t => {
  const f = fixture(t), first = await f.source('SYNTHETIC_OLD_SOURCE');
  const old = f.memory.store.reviseMemory(f.ctx(), { sourceId: first.ref.id, factKey: 'synthetic-fact', content: 'SYNTHETIC_OLD_REVISION' });
  const snapshot = f.memory.store.saveSnapshot(f.ctx(), { ticket: f.memory.store.ticket(f.ctx()),
    sourceIds: [old.memory_id], content: 'SYNTHETIC_OLD_CACHE' });
  const projectId = await project(f, first);
  f.memory.work.link(f.ctx(), 'project', projectId, 'memory', old.memory_id);
  const file = await f.snapshot();
  const later = await f.source('SYNTHETIC_NEW_SOURCE');
  const current = f.memory.store.reviseMemory(f.ctx(), { sourceId: later.ref.id, factKey: 'synthetic-fact',
    content: 'SYNTHETIC_NEW_REVISION', expectedRevision: 1 });
  f.finish(f.plan(later));
  f.config.memoryV2.enabled = false; f.config.memoryV2.evolution.enabled = false; f.config.memoryV2.work.enabled = false;
  f.restore(file);
  assertFamilyErased(f, { entries: [first, later], versions: [old, current], snapshots: [snapshot] });
  assertProjectErased(f, projectId);
  f.reboot();
  assertFamilyErased(f, { entries: [first, later], versions: [old, current], snapshots: [snapshot] });
  assertProjectErased(f, projectId);
});

test('a backup predating a project revision source still scrubs the independently linked project', async t => {
  const f = fixture(t), first = await f.source('SYNTHETIC_PROJECT_INITIAL');
  const created = f.memory.work.projects.create(f.ctx(), { sourceId: first.ref.id, title: 'SYNTHETIC_OLD_TITLE', goal: 'SYNTHETIC_OLD_GOAL' });
  const file = await f.snapshot();
  const later = await f.source('SYNTHETIC_PROJECT_REVISION');
  f.memory.work.projects.revise(f.ctx(), { projectId: created.project_id, expectedRevision: 1,
    sourceId: later.ref.id, title: 'SYNTHETIC_NEW_TITLE' });
  f.finish(f.plan(later));
  f.config.memoryV2.enabled = false; f.config.memoryV2.evolution.enabled = false; f.config.memoryV2.work.enabled = false;
  f.restore(file); assertProjectErased(f, created.project_id);
  f.reboot(); assertProjectErased(f, created.project_id);
});

test('source restore scrubs snapshot-only tasks and preserves unknown writes for reconciliation without retry', async t => {
  const f = fixture(t), source = await f.source(), ctx = f.ctx(), db = f.memory.store.db;
  const task = f.memory.work.dispatchTask(ctx, { sourceId: source.ref.id, title: 'SYNTHETIC_TASK_SECRET',
    steps: [{ key: 'notify', tool: 'work.notify', args: { text: 'SYNTHETIC_STEP_SECRET' } }] });
  const run = db.prepare('SELECT * FROM work_runs WHERE task_id=?').get(task.task_id);
  db.prepare("UPDATE work_runs SET status='dispatching_external',result=? WHERE run_id=?").run('{"text":"SYNTHETIC_RESULT_SECRET"}', run.run_id);
  db.prepare(`INSERT INTO work_steps(step_id,run_id,step_key,idem_key,tool,risk,fingerprint,spec,status,receipt)
    VALUES(?,?,?,?,'work.notify','L1',?,?,'dispatching_external',?)`)
    .run('synthetic-step', run.run_id, 'notify', 'synthetic-idem', 'synthetic-fingerprint', '{"text":"SYNTHETIC_STEP_SECRET"}', 'SYNTHETIC_RECEIPT_SECRET');
  const file = await f.snapshot();
  db.prepare('DELETE FROM work_steps WHERE run_id=?').run(run.run_id);
  db.prepare('DELETE FROM work_runs WHERE run_id=?').run(run.run_id);
  db.prepare('DELETE FROM work_tasks WHERE task_id=?').run(task.task_id);
  db.prepare("DELETE FROM work_links WHERE child_type='task' AND child_id=?").run(task.task_id);
  f.finish(f.plan(source));
  f.config.memoryV2.enabled = false; f.config.memoryV2.evolution.enabled = false; f.config.memoryV2.work.enabled = false;
  f.restore(file);
  const restored = f.memory.store.db;
  const step = restored.prepare('SELECT status,spec,receipt FROM work_steps WHERE step_id=?').get('synthetic-step');
  assert.deepEqual({ ...step }, { status: 'needs_reconcile', spec: '{}', receipt: null });
  const recovered = restored.prepare('SELECT status,result FROM work_runs WHERE run_id=?').get(run.run_id);
  assert.deepEqual({ ...recovered }, { status: 'needs_reconcile', result: '{}' });
  const canceled = restored.prepare('SELECT status,title,payload,source_id FROM work_tasks WHERE task_id=?').get(task.task_id);
  assert.deepEqual({ ...canceled }, { status: 'canceled', title: '', payload: '{}', source_id: '' });
  const before = JSON.stringify(restored.prepare('SELECT * FROM work_runs').all());
  f.reboot();
  assert.equal(JSON.stringify(f.memory.store.db.prepare('SELECT * FROM work_runs').all()), before);
});

test('source journal append failure preserves work and quarantine until explicit retry', async t => {
  const f = fixture(t), source = await f.source(), projectId = await project(f, source), plan = f.plan(source);
  const mock = t.mock.method(ForgetJournal.prototype, 'record', () => { throw new Error('Synthetic journal append failure'); });
  assert.throws(() => f.finish(plan), /Synthetic journal append failure/);
  assert.equal(f.memory.store.db.prepare('SELECT title FROM work_projects WHERE project_id=?').get(projectId).title, 'SYNTHETIC_PROJECT_TITLE');
  assert.throws(() => f.finish(plan, { cancel: true }), denied('DELETION_PENDING'));
  mock.mock.restore(); f.reboot(); f.finish(plan); assertProjectErased(f, projectId);
});

for (const indirect of [false, true]) test(`work task ${indirect ? 'through an older revision' : 'directly linked to the source'} requires ordinary deletion choice`, async t => {
  const f = fixture(t), data = await family(f), ctx = f.ctx();
  const task = f.memory.work.dispatchTask(ctx, { sourceId: data.entries[0].ref.id, title: 'Synthetic task',
    steps: [{ key: 'notify', tool: 'work.notify', args: { text: 'Synthetic reminder' } }] });
  if (indirect) f.memory.work.link(ctx, 'task', task.task_id, 'memory', data.versions[0].memory_id);
  const source = indirect ? data.entries[2] : data.entries[0];
  assert.throws(() => f.plan(source), denied('LINKED_TASK_REQUIRES_MEMORY_DELETE'));
  assert.equal(f.memory.store.assertContext(ctx).frozen, 0);
  assert.equal(f.memory.evolution.status().blocked, false);
  const plan = f.memory.planForget(ctx, data.versions[2].memory_id);
  assert.equal(plan.work.tasks[0].taskId, task.task_id);
  f.memory.commitForget(ctx, plan, 'cancel');
  assertFamilyErased(f, data);
  assert.equal(f.memory.work.task(ctx, task.task_id).status, 'canceled');
});

test('source deletion preserves verified source ownership and never initializes a disabled work module', async t => {
  const f = fixture(t, { workEnabled: false }), source = await f.source();
  const other = f.ctx({ ...identity, actorId: 'other', peerId: 'other' });
  assert.throws(() => f.plan(source, other), denied('INVALID_SOURCE'));
  assert.throws(() => f.memory.evolution.planSourceForget({}, f.ctx(), [source.ref]), denied('DENIED'));
  const fabricated = f.memory.store.recordEvent(f.ctx(), { platformId: 'fabricated', content: 'Unverified source.', occurredAt: Date.now() });
  assert.throws(() => f.plan({ ref: { type: 'event', id: fabricated.event_id } }), denied('INVALID_SOURCE'));
  f.finish(f.plan(source));
  assert.equal(f.memory.work.exists(), false);
  assert.equal(fs.existsSync(f.memory.journalDir + '-work'), false);
});

test('source deletion journals derived reply platform identities even for backups predating the receipt', async t => {
  const f = fixture(t), aliceIdentity = { ...identity, kind: 'group', peerId: 'synthetic-group' };
  const bobIdentity = { ...aliceIdentity, actorId: 'other' };
  const original = await f.source('SYNTHETIC_GROUP_SOURCE', aliceIdentity), alice = f.ctx(aliceIdentity), bob = f.ctx(bobIdentity);
  const independent = await f.source('SYNTHETIC_INDEPENDENT_QUESTION', bobIdentity);
  const file = await f.snapshot();
  const receipt = { platformId: 'synthetic-derived-reply', kind: 'assistant', content: 'SYNTHETIC_DERIVED_REPLY' };
  const reply = f.memory.store.recordEvent(bob, receipt);
  f.memory.store.db.prepare("INSERT INTO memory_lineage VALUES('event',?,'event',?,'derived')").run(reply.event_id, original.ref.id);
  f.finish(f.plan(original, alice), {}, alice);
  assert.equal(f.memory.store.isDeletedEvent(bob, receipt.platformId), true);
  assert.ok(f.memory.store.db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(independent.ref.id));
  f.restore(file);
  const restoredBob = f.ctx(bobIdentity);
  assert.throws(() => f.memory.store.recordEvent(restoredBob, receipt), denied('DELETED_SOURCE'));
  assert.ok(f.memory.store.db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(independent.ref.id));
  assert.equal(f.memory.store.isDeletedEvent(restoredBob, independent.event.platformId), false);
});
