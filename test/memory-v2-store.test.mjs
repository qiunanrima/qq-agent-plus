// Synthetic fixtures only. This module does not import application config.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MemoryV2Store } from '../src/memory-v2/store.js';
import { SCHEMA_VERSION } from '../src/memory-v2/schema.js';

const BASE = Date.parse('2026-12-05T00:00:00Z');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-memory-v2-'));
  let now = BASE;
  const filename = path.join(dir, 'memory.sqlite');
  let store = new MemoryV2Store({ filename, now: () => now });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const identity = (actorId = 'U1', kind = 'private', peerId = actorId, botId = 'B1') => ({ botId, actorId, kind, peerId });
  const ctx = store.context(identity());
  let serial = 0;
  const source = (context = ctx, content = 'Synthetic source', kind = 'user') => {
    now++;
    return store.recordEvent(context, { platformId: `M${++serial}`, content, kind, occurredAt: now });
  };
  const remember = (context = ctx, options = {}) => store.reviseMemory(context, {
    sourceId: source(context).event_id, factKey: 'preference', content: 'Synthetic preference A', ...options
  });
  return { dir, filename, ctx, identity, source, remember, get store() { return store; },
    advance(ms) { now += ms; }, reopen() { store.close(); store = new MemoryV2Store({ filename, now: () => now }); return store; } };
}
const code = expected => error => error.code === expected;

test('empty migrations, FK enforcement, repeat open, consistent backup and restore', async t => {
  const f = fixture(t);
  const memory = f.remember();
  assert.equal(f.store.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(f.store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  assert.equal(f.store.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  const restored = path.join(f.dir, 'backup.sqlite');
  await f.store.backup(restored);
  const backupStore = new MemoryV2Store({ filename: restored });
  try {
    assert.equal(backupStore.retrieve(backupStore.context(f.identity()), { factKey: 'preference' })[0].memory_id, memory.memory_id);
    assert.equal(backupStore.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { backupStore.close(); }
  f.reopen();
  assert.equal(f.store.retrieve(f.store.context(f.identity()), { factKey: 'preference' }).length, 1);
});

test('v1 migration preserves pending intentions and scoped receipts across repeat opens', t => {
  const f = fixture(t);
  const source = f.source();
  const link = f.store.stageReminder(f.ctx, { sourceId: source.event_id, at: BASE + 60000, content: 'Synthetic reminder' });
  assert.equal(f.store.claimIngress(f.ctx, 'synthetic-command'), true);
  f.store.db.exec('PRAGMA user_version=1');
  f.reopen();
  const ctx = f.store.context(f.identity());
  assert.equal(f.store.reminderLinks(ctx)[0].link_id, link.link_id);
  assert.equal(f.store.claimIngress(ctx, 'synthetic-command'), false);
  f.store.settleReminder(ctx, link.link_id, 'expired');
  f.reopen();
  assert.equal(f.store.reminderLinks(f.store.context(f.identity()))[0].status, 'expired');
  assert.equal(f.store.db.prepare('PRAGMA foreign_key_check').all().length, 0);
});

test('01 identity is account + conversation + native stable actor; forged contexts fail', t => {
  const f = fixture(t);
  f.remember();
  for (const identity of [f.identity('U2'), f.identity('U1', 'group', 'A'), f.identity('U1', 'group', 'B'), f.identity('U1', 'private', 'U1', 'B2')]) {
    assert.deepEqual(f.store.retrieve(f.store.context(identity), { query: 'Synthetic' }), []);
  }
  assert.throws(() => f.store.retrieve({ ...f.ctx }, { query: 'Synthetic' }), code('DENIED'));
  assert.throws(() => f.store.context(f.identity('U2', 'private', 'U1')), code('DENIED'));
});

test('06 identical group nicknames never combine stable actors or permit cross-actor mutation', t => {
  const f = fixture(t);
  const a = f.store.context(f.identity('U1', 'group', 'A'));
  const b = f.store.context(f.identity('U2', 'group', 'A'));
  const first = f.remember(a);
  f.remember(b, { content: 'Synthetic preference B' });
  assert.equal(f.store.retrieve(a, { factKey: 'preference' }).length, 2);
  assert.throws(() => f.store.pin(b, first.memory_id, { expectedRevision: 1 }), code('DENIED'));
  assert.throws(() => f.store.planForget(b, first.memory_id), code('DENIED'));
});

test('04 current revisions close historical intervals, reject stale writers, and remain temporal under pins', t => {
  const f = fixture(t);
  const first = f.remember();
  f.store.pin(f.ctx, first.memory_id, { expectedRevision: 1 });
  const stale = f.source();
  const next = f.store.reviseMemory(f.ctx, { sourceId: f.source().event_id, content: 'Synthetic preference B', factKey: 'preference', expectedRevision: 1 });
  assert.equal(next.revision, 2);
  assert.equal(f.store.retrieve(f.ctx, { factKey: 'preference' })[0].content, next.content);
  const history = f.store.retrieve(f.ctx, { factKey: 'preference', mode: 'history' });
  assert.equal(history.length, 2);
  assert.equal(history[1].valid_until, next.valid_from);
  assert.throws(() => f.store.reviseMemory(f.ctx, { sourceId: stale.event_id, content: 'Old overwrite', factKey: 'preference', expectedRevision: 2 }), code('CONFLICT'));
  assert.throws(() => f.store.reviseMemory(f.ctx, { sourceId: f.source().event_id, content: 'Missing CAS', factKey: 'preference' }), code('CONFLICT'));
});

test('pin preserves original decay, migrates only on explicit revision, and unpins without deleting memory', t => {
  const f = fixture(t);
  const first = f.remember();
  const pin = f.store.pin(f.ctx, first.memory_id, { expectedRevision: 1, trigger: 'mail_summary' });
  assert.equal(f.store.pin(f.ctx, first.memory_id, { expectedRevision: 1 }).pin_id, pin.pin_id);
  assert.equal(f.store.getMemory(f.ctx, first.memory_id).decay_policy, 'none');
  const next = f.store.reviseMemory(f.ctx, { sourceId: f.source().event_id, content: 'Synthetic revision', factKey: 'preference', expectedRevision: 1, migratePin: true });
  assert.equal(f.store.getMemory(f.ctx, first.memory_id).decay_policy, 'natural');
  assert.equal(next.decay_policy, 'none');
  f.store.unpin(f.ctx, pin.pin_id);
  assert.equal(f.store.getMemory(f.ctx, next.memory_id).decay_policy, 'natural');
});

test('pins never bypass expiry, disclosure bans, or conditional tool loading', t => {
  const f = fixture(t);
  const memory = f.remember(f.ctx, { factKey: 'mail.advertisements', conditionKey: 'mail_summary', validUntil: BASE + 1000 });
  f.store.pin(f.ctx, memory.memory_id, { expectedRevision: 1, trigger: 'mail_summary' });
  assert.deepEqual(f.store.retrieve(f.ctx, { query: 'Synthetic' }), []);
  assert.equal(f.store.retrieve(f.ctx, { factKey: 'mail.advertisements', conditionKey: 'mail_summary', mode: 'tool' }).length, 1);
  f.store.setMentionPolicy(f.ctx, memory.memory_id, 'no_disclosure', 1);
  assert.deepEqual(f.store.retrieve(f.ctx, { factKey: 'mail.advertisements', conditionKey: 'mail_summary', mode: 'explicit' }), []);
  f.advance(2000);
  f.store.setMentionPolicy(f.ctx, memory.memory_id, 'allow', 1);
  assert.deepEqual(f.store.retrieve(f.ctx, { factKey: 'mail.advertisements', conditionKey: 'mail_summary' }), []);
});

test('temporary and banned messages have no event, topic, job or memory persistence', t => {
  const f = fixture(t);
  assert.equal(f.store.recordEvent(f.ctx, { platformId: 'tmp', content: 'TEMP_MARKER', temporary: true }), null);
  f.store.setNoStore(f.ctx, 'private category');
  assert.equal(f.store.recordEvent(f.ctx, { platformId: 'ban', content: 'private category MARKER' }), null);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM raw_events').get().n, 0);
  f.store.setNoStore(f.ctx);
  assert.equal(f.store.canStore(f.ctx, 'any text'), false);
  f.store.setNoStore(f.ctx, '*', false);
  assert.equal(f.store.canStore(f.ctx, 'ordinary text'), true);
});

test('sensitive fields are rejected before event persistence and error messages contain no secrets', t => {
  const f = fixture(t);
  const secret = 'Bearer SYNTHETIC_CREDENTIAL';
  assert.throws(() => f.source(f.ctx, secret), error => error.code === 'SENSITIVE_CONTENT' && !error.message.includes(secret));
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM raw_events').get().n, 0);
});

test('07 authorized SQL search handles short CJK tokens without private top-k contamination', t => {
  const f = fixture(t);
  f.remember(f.ctx, { content: 'PRIVATE_UNIQUE 标记 小七' });
  const group = f.store.context(f.identity('U1', 'group', 'A'));
  for (let i = 0; i < 25; i++) f.remember(f.ctx, { content: `PRIVATE_UNIQUE ${i}`, factKey: '' });
  const publicMemory = f.remember(group, { content: '公开 小七' });
  const result = f.store.retrieve(group, { query: '小七', mode: 'explicit' });
  assert.deepEqual(result.map(m => m.memory_id), [publicMemory.memory_id]);
  assert.ok(!JSON.stringify(result).includes('PRIVATE_UNIQUE'));
});

test('08 assistant utterances cannot prove actual purchases or effective preferences', t => {
  const f = fixture(t);
  const source = f.source(f.ctx, 'I bought tea', 'assistant');
  assert.throws(() => f.store.reviseMemory(f.ctx, { sourceId: source.event_id, content: 'Real purchase', epistemicType: 'tool_receipt', kind: 'self' }), code('UNSUPPORTED_EVIDENCE'));
  assert.throws(() => f.store.reviseMemory(f.ctx, { sourceId: source.event_id, content: 'Preference' }), code('UNSUPPORTED_EVIDENCE'));
});

test('09 reads never reinforce; an explicit user source reinforces at most once', t => {
  const f = fixture(t);
  const memory = f.remember();
  for (let i = 0; i < 20; i++) f.store.retrieve(f.ctx, { query: 'Synthetic', mode: 'explicit' });
  assert.equal(f.store.getMemory(f.ctx, memory.memory_id).stability_days, 30);
  const confirmed = f.source();
  assert.equal(f.store.reinforce(f.ctx, memory.memory_id, confirmed.event_id), true);
  assert.equal(f.store.reinforce(f.ctx, memory.memory_id, confirmed.event_id), false);
  assert.equal(f.store.getMemory(f.ctx, memory.memory_id).stability_days, 35);
});

test('10 do-not-mention suppresses automatic recall while explicit recall remains possible', t => {
  const f = fixture(t);
  const memory = f.remember();
  f.store.setMentionPolicy(f.ctx, memory.memory_id, 'no_proactive', 1);
  assert.deepEqual(f.store.retrieve(f.ctx, { query: 'Synthetic', mode: 'automatic' }), []);
  assert.equal(f.store.retrieve(f.ctx, { query: 'Synthetic', mode: 'explicit' }).length, 1);
});

test('12 unrelated and ambiguous automatic recall may return zero', t => {
  const f = fixture(t);
  for (let i = 0; i < 3; i++) f.remember(f.ctx, { content: `Synthetic distinct ${i}`, factKey: '' });
  assert.deepEqual(f.store.retrieve(f.ctx, { query: '今天好累', mode: 'automatic' }), []);
  assert.deepEqual(f.store.retrieve(f.ctx, { query: 'Synthetic', mode: 'automatic' }), []);
});

test('15 setting, fiction and receipts retain their evidence types and cannot certify each other', t => {
  const f = fixture(t);
  for (const [kind, epistemicType] of [['setting', 'setting'], ['fiction', 'fiction'], ['tool', 'tool_receipt']]) {
    const source = f.source(f.ctx, `Synthetic ${kind}`, kind);
    const memory = f.remember(f.ctx, { sourceId: source.event_id, factKey: '', kind: kind === 'tool' ? 'self' : kind, epistemicType });
    assert.equal(memory.epistemic_type, epistemicType);
    assert.throws(() => f.remember(f.ctx, { sourceId: source.event_id, factKey: '', epistemicType: 'self_report' }), code('UNSUPPORTED_EVIDENCE'));
  }
});

test('17 same event cluster is aggregated and null cluster IDs stay independent', t => {
  const f = fixture(t);
  for (let i = 0; i < 3; i++) f.remember(f.ctx, { content: `Synthetic cluster ${i}`, factKey: '', clusterId: 'C1' });
  f.remember(f.ctx, { factKey: '' });
  f.remember(f.ctx, { factKey: '' });
  assert.equal(f.store.retrieve(f.ctx, { query: 'Synthetic', mode: 'explicit' }).length, 3);
});

test('05/18 revision invalidates delayed extraction, old snapshots and generated-reply tickets', t => {
  const f = fixture(t);
  const memory = f.remember();
  const ticket = f.store.ticket(f.ctx);
  const snapshotId = f.store.saveSnapshot(f.ctx, { ticket, content: 'Synthetic snapshot', sourceIds: [memory.memory_id] });
  const source = f.source();
  const job = f.store.enqueue(f.ctx, { batchKey: 'batch-1', sourceIds: [source.event_id] });
  const lease = f.store.claimJob(f.ctx, job.job_id);
  f.store.reviseMemory(f.ctx, { sourceId: f.source().event_id, content: 'Corrected', factKey: 'preference', expectedRevision: 1 });
  assert.throws(() => f.store.assertEpoch(f.ctx, ticket), code('STALE_EPOCH'));
  assert.equal(f.store.readSnapshot(f.ctx, snapshotId), null);
  assert.throws(() => f.store.commitJob(f.ctx, lease, { sourceId: source.event_id, content: 'Late falsehood', factKey: 'preference', expectedRevision: 2 }), code('STALE_EPOCH'));
});

test('job leases fence replaced workers and do not accept sources outside the batch', t => {
  const f = fixture(t);
  const source = f.source();
  const other = f.source();
  const job = f.store.enqueue(f.ctx, { batchKey: 'batch-1', sourceIds: [source.event_id] });
  const old = f.store.claimJob(f.ctx, job.job_id, 100);
  assert.equal(f.store.claimJob(f.ctx, job.job_id), null);
  f.advance(101);
  const current = f.store.claimJob(f.ctx, job.job_id);
  assert.throws(() => f.store.commitJob(f.ctx, old, { sourceId: source.event_id, content: 'Stale' }), code('STALE_LEASE'));
  assert.throws(() => f.store.commitJob(f.ctx, current, { sourceId: other.event_id, content: 'Unrelated' }), code('INVALID_SOURCE'));
  assert.ok(f.store.commitJob(f.ctx, current, { sourceId: source.event_id, content: 'Valid suggestion' }).memory_id);
});

test('18 forget fences reads immediately, cascades all revisions and jobs, and blocks replay after restart', t => {
  const f = fixture(t);
  const memory = f.remember();
  const platformId = f.store.db.prepare('SELECT platform_id FROM raw_events WHERE sequence=?').get(memory.source_sequence).platform_id;
  const ticket = f.store.ticket(f.ctx);
  const job = f.store.enqueue(f.ctx, { batchKey: 'late', sourceIds: [f.store.db.prepare('SELECT event_id FROM raw_events WHERE sequence=?').get(memory.source_sequence).event_id] });
  const plan = f.store.planForget(f.ctx, memory.memory_id);
  assert.throws(() => f.store.retrieve(f.ctx, { query: 'Synthetic' }), code('SCOPE_FROZEN'));
  assert.throws(() => f.store.assertEpoch(f.ctx, ticket), code('SCOPE_FROZEN'));
  const result = f.store.commitForget(f.ctx, plan);
  assert.equal(result.deleted, true);
  assert.deepEqual(f.store.retrieve(f.ctx, { query: 'Synthetic' }), []);
  assert.equal(f.store.claimJob(f.ctx, job.job_id), null);
  f.reopen();
  const ctx = f.store.context(f.identity());
  assert.deepEqual(f.store.retrieve(ctx, { query: 'Synthetic' }), []);
  assert.throws(() => f.store.recordEvent(ctx, { platformId, content: 'Synthetic source' }), code('DELETED_SOURCE'));
  assert.ok(f.store.stats().tombstones > 0);
});

test('forget walks cyclic lineage and does not touch another group actor independent source', t => {
  const f = fixture(t);
  const a = f.store.context(f.identity('U1', 'group', 'A'));
  const b = f.store.context(f.identity('U2', 'group', 'A'));
  const first = f.remember(a);
  const other = f.remember(b);
  f.store.db.prepare("INSERT INTO memory_lineage VALUES ('memory',?,'memory',?,'cycle')").run(first.memory_id, first.memory_id);
  f.store.commitForget(a, f.store.planForget(a, first.memory_id));
  assert.equal(f.store.getMemory(b, other.memory_id).content, other.content);
  assert.deepEqual(f.store.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('database rejects future schema and rolls back async transaction callbacks', t => {
  const f = fixture(t);
  assert.throws(() => f.store.transaction(() => Promise.resolve()), code('ASYNC_TRANSACTION'));
  f.store.db.exec('PRAGMA user_version=999');
  assert.throws(() => new MemoryV2Store({ filename: f.filename }), code('NEWER_SCHEMA'));
});

test('hybrid recall matches separated clues, ignores private distractors and abstains on tied automatic candidates', t => {
  const f = fixture(t);
  const other = f.store.context(f.identity('U2'));
  f.remember(other,{factKey:'hidden',content:'论文 备份 secret'});
  const match = f.remember(f.ctx,{factKey:'a',content:'论文提交前需要备份'});
  const hits = f.store.retrieve(f.ctx,{query:'论文 备份',mode:'explicit'});
  assert.deepEqual(hits.map(x=>x.memory_id),[match.memory_id]);
  f.advance(180*86400000);
  assert.equal(f.store.retrieve(f.ctx,{query:'论文',mode:'explicit'})[0].memory_id,match.memory_id);
  f.remember(f.ctx,{factKey:'b',content:'设计稿开始于十二月'});
  f.remember(f.ctx,{factKey:'c',content:'设计稿结束于十一月'});
  assert.deepEqual(f.store.retrieve(f.ctx,{query:'设计稿',mode:'automatic'}),[]);
});

test('03 recover a unique shared phrase from an on-disk backup six months later', async t => {
  const f = fixture(t);
  const quote = '我们把那座小桥叫作青杏渡';
  const remembered = f.remember(f.ctx,{content:quote,factKey:'bridge-name'});
  const file = path.join(f.dir,'half-year.sqlite');
  await f.store.backup(file);
  const later = new MemoryV2Store({filename:file,now:()=>BASE+183*86400000});
  try {
    const rows = later.retrieve(later.context(f.identity()),{query:'青杏渡',mode:'explicit'});
    assert.deepEqual(rows.map(x=>[x.memory_id,x.content]),[[remembered.memory_id,quote]]);
    assert.deepEqual(later.retrieve(later.context(f.identity('U2','group','A')),{query:'青杏渡',mode:'explicit'}),[]);
  } finally { later.close(); }
});
