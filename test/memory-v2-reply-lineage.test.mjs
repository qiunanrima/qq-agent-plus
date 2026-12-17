import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, test } from 'node:test';
import { MemoryV2Store } from '../src/memory-v2/store.js';
import { TopicRouter } from '../src/memory-v2/topics.js';

const identity = { botId: 'BOT', kind: 'private', peerId: 'ALICE', actorId: 'ALICE' };
beforeEach(t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network'); });
});

function fixture(t, options = {}) {
  const store = new MemoryV2Store({ filename: ':memory:' });
  t.after(() => store.close());
  const topics = new TopicRouter(store, { batchSize: 100, ...options });
  const ctx = store.context(identity);
  let serial = 0;
  const route = (text, owner = ctx, extra = {}) => topics.routeTurn(owner,
    { platformId: `IN${++serial}`, content: text, ...extra });
  const reply = (turn, text, owner = ctx, messageId = `OUT${++serial}`) => {
    topics.recordReply(owner, turn, [{ text, messageId }]);
    return store.db.prepare('SELECT * FROM raw_events WHERE scope_id=? AND platform_id=?').get(owner.scopeId, messageId);
  };
  const event = id => store.db.prepare('SELECT * FROM raw_events WHERE event_id=?').get(id);
  const parents = id => store.db.prepare("SELECT parent_id FROM memory_lineage WHERE child_type='event' AND child_id=? AND parent_type='event'")
    .all(id).map(row => row.parent_id).sort();
  const memory = (turn, owner = ctx) => store.reviseMemory(owner,
    { sourceId: turn.sourceId, content: event(turn.sourceId).content, factKey: turn.sourceId });
  const forget = (remembered, owner = ctx) => {
    const plan = store.planForget(owner, remembered.memory_id);
    store.commitForget(owner, plan);
    return plan;
  };
  return { store, topics, ctx, route, reply, event, parents, memory, forget };
}
const eventTargets = plan => plan.targets.filter(target => target.type === 'event').map(target => target.id).sort();

test('forgetting a source physically deletes every ordinary reply part and transitive paraphrase', t => {
  const f = fixture(t);
  const original = f.route('考试 SOURCE_SECRET');
  f.topics.promptContext(f.ctx, original);
  const first = f.reply(original, '考试 SOURCE_SECRET 的普通复述');
  const second = f.reply(original, '考试 SOURCE_SECRET 的第二段');
  const followup = f.route('考试 然后呢');
  const prompt = f.topics.promptContext(f.ctx, followup);
  assert.ok(prompt.store.recent('private:ALICE').some(entry => entry.id === first.event_id));
  const derived = f.reply(followup, '换一种说法 SOURCE_SECRET');
  const remembered = f.memory(original);
  const plan = f.forget(remembered);
  assert.deepEqual(eventTargets(plan), [original.sourceId, first.event_id, second.event_id, derived.event_id].sort());
  for (const reply of [first, second, derived]) assert.equal(f.event(reply.event_id), undefined);
  assert.equal(f.event(followup.sourceId)?.kind, 'user', 'independent later requests survive');
  assert.doesNotMatch(JSON.stringify(f.store.db.prepare('SELECT * FROM raw_events').all()), /SOURCE_SECRET/);
  assert.throws(() => f.reply(original, 'late reply'), /STALE_EPOCH/);
});

test('recordReply always depends on its own request even without a history accessor', t => {
  const f = fixture(t);
  const turn = f.route('考试 SOURCE_DIRECT');
  const sent = f.reply(turn, 'SOURCE_DIRECT');
  assert.deepEqual(f.parents(sent.event_id), [turn.sourceId]);
  const remembered = f.memory(turn);
  f.forget(remembered);
  assert.equal(f.event(sent.event_id), undefined);
});

test('history dependencies reflect returned accessor limits, excluding unconsumed and trimmed entries', t => {
  const f = fixture(t);
  const older = f.route('考试 EXCLUDED_OLD');
  const recent = f.route('考试 INCLUDED_RECENT');
  const turn = f.route('考试 REQUEST');
  const prompt = f.topics.promptContext(f.ctx, turn);
  const withoutHistory = f.reply(turn, 'only the trigger');
  assert.deepEqual(f.parents(withoutHistory.event_id), [turn.sourceId]);
  assert.deepEqual(prompt.store.recent('private:ALICE', { limit: 0 }), []);
  const history = prompt.store.recent('private:ALICE', { limit: 1 });
  assert.deepEqual(history.map(entry => entry.id), [recent.sourceId], 'the prompt snapshot excludes replies recorded after assembly');
  const withHistory = f.reply(turn, 'request plus recent');
  assert.deepEqual(f.parents(withHistory.event_id), [recent.sourceId, turn.sourceId].sort());
  f.forget(f.memory(older));
  assert.ok(f.event(withHistory.event_id), 'an unconsumed older source cannot delete this reply');
  assert.ok(f.event(withoutHistory.event_id));
});

test('topic-specific token budget trimming does not make unread sources reply parents', t => {
  const f = fixture(t, { tokenBudget: 70, blockSize: 2 });
  const older = f.route(`考试 ${'OLD'.repeat(50)}`);
  f.route(`考试 ${'MIDDLE'.repeat(50)}`);
  const turn = f.route('考试 REQUEST');
  const prompt = f.topics.promptContext(f.ctx, turn);
  assert.deepEqual(prompt.topicStore.recent('private:ALICE'), []);
  const sent = f.reply(turn, 'short answer');
  assert.deepEqual(f.parents(sent.event_id), [turn.sourceId]);
  f.forget(f.memory(older));
  assert.ok(f.event(sent.event_id));
});

test('context reads and multi-entry triggers are included without trusting supplied source IDs or quoted text', t => {
  const f = fixture(t);
  const first = f.route('考试 SOURCE_TRIGGER');
  const turn = f.route('考试 REQUEST');
  const prompt = f.topics.promptContext(f.ctx, turn, [
    { mid: f.event(first.sourceId).platform_id, senderId: identity.actorId, id: 'FORGED_ID', text: 'FORGED_BODY' }
  ]);
  assert.doesNotMatch(JSON.stringify(prompt.triggerEntries), /FORGED/);
  const triggerReply = f.reply(turn, 'multi-trigger reply');
  assert.deepEqual(f.parents(triggerReply.event_id), [first.sourceId, turn.sourceId].sort());
  const direct = f.route('考试 DIRECT_CONTEXT');
  const delivered = f.topics.context(f.ctx, direct);
  const directReply = f.reply(direct, 'direct context reply');
  assert.deepEqual(f.parents(directReply.event_id), delivered.map(entry => entry.id).sort());
});

test('delayed replies retain inputs seen before recent IDs roll over and exclude later turns', t => {
  const f = fixture(t, { recentLimit: 2 });
  const original = f.route('考试 OLD_SNAPSHOT_SECRET');
  const remembered = f.memory(original);
  const pending = f.route('考试 PENDING_REQUEST');
  const prompt = f.topics.promptContext(f.ctx, pending);
  assert.deepEqual(prompt.store.recent('private:ALICE').map(entry => entry.id), [original.sourceId]);
  const newer = f.route('考试 NEWER_REQUEST');
  const newest = f.route('考试 NEWEST_REQUEST');
  const sent = f.reply(pending, 'OLD_SNAPSHOT_SECRET');
  assert.deepEqual(f.parents(sent.event_id), [original.sourceId, pending.sourceId].sort());
  f.forget(remembered);
  assert.equal(f.event(sent.event_id), undefined);
  for (const turn of [pending, newer, newest]) assert.ok(f.event(turn.sourceId));
});

test('reply input sets track consumed cross-topic history while isolating conversations and bot accounts', t => {
  const f = fixture(t);
  const original = f.route('考试 SOURCE_PRIVATE');
  f.topics.context(f.ctx, original);
  const ownReply = f.reply(original, 'SOURCE_PRIVATE');
  const others = [];
  let crossTopicReply;
  for (const fields of [identity, { ...identity, peerId: 'BOB', actorId: 'BOB' },
    { ...identity, kind: 'group', peerId: 'G1' }, { ...identity, botId: 'BOT2' }]) {
    const ctx = f.store.context(fields);
    const turn = f.route('图片 OTHER_SOURCE', ctx);
    const history = f.topics.promptContext(ctx, turn).store.recent(`${ctx.kind}:${ctx.peerId}`);
    const sent = f.reply(turn, 'OTHER_REPLY', ctx);
    assert.deepEqual(f.parents(sent.event_id), [...history.map(entry => entry.id), turn.sourceId].sort());
    others.push(turn.sourceId);
    if (ctx.scopeId === f.ctx.scopeId) {
      assert.deepEqual(history.map(entry => entry.id), [original.sourceId, ownReply.event_id]);
      crossTopicReply = sent;
    } else {
      assert.deepEqual(history, []);
      others.push(sent.event_id);
    }
  }
  const remembered = f.memory(original);
  const plan = f.forget(remembered);
  assert.deepEqual(eventTargets(plan), [original.sourceId, ownReply.event_id, crossTopicReply.event_id].sort());
  assert.equal(f.event(crossTopicReply.event_id), undefined, 'a derived reply must be forgotten even after switching topics');
  for (const id of others) assert.ok(f.event(id));
});

test('group deletion removes same-owner derivatives without deleting another participant sources or replies', t => {
  const f = fixture(t);
  const alice = f.store.context({ ...identity, kind: 'group', peerId: 'G' });
  const bob = f.store.context({ ...alice, actorId: 'BOB' });
  const bobSource = f.route('考试 BOB_INDEPENDENT_SOURCE', bob);
  f.topics.promptContext(bob, bobSource);
  const bobReply = f.reply(bobSource, 'BOB_INDEPENDENT_REPLY', bob);
  const aliceSource = f.route('考试 ALICE_SECRET', alice);
  assert.equal(aliceSource.slotId, bobSource.slotId);
  f.topics.promptContext(alice, aliceSource).store.recent('group:G');
  const aliceReply = f.reply(aliceSource, 'ALICE_SECRET', alice);
  const remembered = f.memory(aliceSource, alice);
  const plan = f.forget(remembered, alice);
  assert.deepEqual(eventTargets(plan), [aliceSource.sourceId, aliceReply.event_id].sort());
  assert.equal(f.event(aliceReply.event_id), undefined);
  assert.ok(f.event(bobSource.sourceId));
  assert.ok(f.event(bobReply.event_id));
});

test('group replies by another participant depend on consumed sources, preserving their independent request', t => {
  const f = fixture(t);
  const alice = f.store.context({ ...identity, kind: 'group', peerId: 'G' });
  const bob = f.store.context({ ...alice, actorId: 'BOB' });
  const aliceSource = f.route('考试 ALICE_GROUP_SECRET', alice);
  const remembered = f.memory(aliceSource, alice);
  const bobSource = f.route('考试 BOB_QUESTION', bob);
  f.topics.promptContext(bob, bobSource).store.recent('group:G');
  const bobReply = f.reply(bobSource, 'ALICE_GROUP_SECRET', bob);
  assert.deepEqual(f.parents(bobReply.event_id), [aliceSource.sourceId, bobSource.sourceId].sort());
  const plan = f.forget(remembered, alice);
  assert.deepEqual(eventTargets(plan), [aliceSource.sourceId, bobReply.event_id].sort());
  assert.ok(f.event(bobSource.sourceId), 'other participant user sources must survive');
  assert.equal(f.event(bobReply.event_id), undefined, 'same-scope derived assistant replies must be physically deleted');
  assert.equal(f.store.isDeletedEvent(bob, f.event(bobSource.sourceId).platform_id), false);
  assert.equal(f.store.isDeletedEvent(bob, bobReply.platform_id), true);
  assert.throws(() => f.store.recordEvent(bob, { platformId: bobReply.platform_id,
    content: bobReply.content, kind: 'assistant' }), /DELETED_SOURCE/);
});

test('replayed receipts keep their original dependencies instead of adopting a later request', t => {
  const f = fixture(t);
  const original = f.route('考试 ORIGINAL_REQUEST');
  const sent = f.reply(original, 'SAME_REPLY', f.ctx, 'RECEIPT');
  const unrelated = f.route('图片 NEW_REQUEST');
  f.reply(unrelated, 'SAME_REPLY', f.ctx, 'RECEIPT');
  assert.deepEqual(f.parents(sent.event_id), [original.sourceId]);
  const remembered = f.memory(unrelated);
  f.forget(remembered);
  assert.ok(f.event(sent.event_id));
});

test('reply lineage survives reopening a synthetic database and prevents receipt resurrection', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-memory-v2-reply-lineage-'));
  const filename = path.join(root, 'memory.sqlite');
  let store;
  t.after(() => { store?.close(); fs.rmSync(root, { recursive: true, force: true }); });
  store = new MemoryV2Store({ filename });
  const ctx = store.context(identity);
  const topics = new TopicRouter(store);
  const turn = topics.routeTurn(ctx, { platformId: 'REQUEST', content: '考试 DURABLE_SECRET' });
  topics.promptContext(ctx, turn);
  topics.recordReply(ctx, turn, [{ messageId: 'REPLY', text: 'DURABLE_SECRET' }]);
  const remembered = store.reviseMemory(ctx, { sourceId: turn.sourceId, content: 'DURABLE_SECRET' });
  store.close();
  store = new MemoryV2Store({ filename });
  const reopened = store.context(identity);
  store.commitForget(reopened, store.planForget(reopened, remembered.memory_id));
  assert.equal(store.db.prepare("SELECT 1 FROM raw_events WHERE platform_id='REPLY'").get(), undefined);
  assert.throws(() => store.recordEvent(reopened, { platformId: 'REPLY', content: 'DURABLE_SECRET', kind: 'assistant' }), /DELETED_SOURCE/);
  store.close();
  store = new MemoryV2Store({ filename });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM raw_events').get().n, 0);
});

test('group reply deletion replays into older snapshots without erasing independent participants or scopes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-memory-v2-group-reply-restore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const live = new MemoryV2Store({ filename: path.join(root, 'live.sqlite') });
  const before = path.join(root, 'before.sqlite');
  const withSources = path.join(root, 'sources.sqlite');
  const withReply = path.join(root, 'reply.sqlite');
  const aliceIdentity = { ...identity, kind: 'group', peerId: 'G' };
  const bobIdentity = { ...aliceIdentity, actorId: 'BOB' };
  const secret = { platformId: 'SECRET', content: '考试 RESTORE_SECRET' };
  const question = { platformId: 'QUESTION', content: '考试 BOB_QUESTION' };
  const receipt = { platformId: 'REPLY', content: 'RESTORE_SECRET', kind: 'assistant' };
  try {
    await live.backup(before);
    const topics = new TopicRouter(live);
    const alice = live.context(aliceIdentity);
    const bob = live.context(bobIdentity);
    const other = live.context({ ...bobIdentity, peerId: 'OTHER_GROUP' });
    live.recordEvent(other, receipt);
    const original = topics.routeTurn(alice, secret);
    const remembered = live.reviseMemory(alice, { sourceId: original.sourceId, content: secret.content });
    const request = topics.routeTurn(bob, question);
    await live.backup(withSources);
    topics.promptContext(bob, request).store.recent('group:G');
    topics.recordReply(bob, request, [{ messageId: receipt.platformId, text: receipt.content }]);
    // Another same-scope assistant reply has no dependency on Alice's source.
    live.recordEvent(bob, { platformId: 'UNRELATED', content: 'INDEPENDENT_REPLY', kind: 'assistant' });
    await live.backup(withReply);
    live.commitForget(alice, live.planForget(alice, remembered.memory_id));
    assert.equal(live.isDeletedEvent(bob, receipt.platformId), true);
    assert.equal(live.db.prepare("SELECT 1 FROM raw_events WHERE scope_id=? AND platform_id='REPLY'").get(bob.scopeId), undefined);
  } finally { live.close(); }
  for (const filename of [before, withSources, withReply]) {
    const restored = new MemoryV2Store({ filename });
    try {
      const alice = restored.context(aliceIdentity);
      const bob = restored.context(bobIdentity);
      const other = restored.context({ ...bobIdentity, peerId: 'OTHER_GROUP' });
      assert.throws(() => restored.recordEvent(alice, secret), /DELETED_SOURCE/);
      assert.throws(() => restored.recordEvent(bob, receipt), /DELETED_SOURCE/);
      assert.equal(restored.isDeletedEvent(bob, question.platformId), false);
      assert.equal(restored.isDeletedEvent(other, receipt.platformId), false);
      if (filename !== before) {
        assert.equal(restored.db.prepare('SELECT content FROM raw_events WHERE scope_id=? AND platform_id=?')
          .get(bob.scopeId, question.platformId)?.content, question.content);
        assert.equal(restored.db.prepare('SELECT content FROM raw_events WHERE scope_id=? AND platform_id=?')
          .get(other.scopeId, receipt.platformId)?.content, receipt.content);
      }
      if (filename === withReply) assert.equal(restored.db.prepare("SELECT content FROM raw_events WHERE scope_id=? AND platform_id='UNRELATED'")
        .get(bob.scopeId)?.content, 'INDEPENDENT_REPLY');
    } finally { restored.close(); }
  }
});

test('client-added deletion targets cannot erase another participant user input or unrelated assistant replies', t => {
  const f = fixture(t);
  const alice = f.store.context({ ...identity, kind: 'group', peerId: 'G' });
  const bob = f.store.context({ ...alice, actorId: 'BOB' });
  const turn = f.route('考试 ALICE_SECRET', alice);
  const question = f.store.recordEvent(bob, { platformId: 'BOB', content: 'BOB_INDEPENDENT_SOURCE' });
  const reply = f.store.recordEvent(bob, { platformId: 'OUT', content: 'INDEPENDENT_REPLY', kind: 'assistant' });
  const remembered = f.memory(turn, alice);
  const plan = f.store.planForget(alice, remembered.memory_id);
  plan.targets.push(...[question, reply].map(event => ({ type: 'event', id: event.event_id })));
  f.store.commitForget(alice, plan);
  for (const event of [question, reply]) {
    assert.ok(f.event(event.event_id));
    assert.equal(f.store.isDeletedEvent(bob, event.platform_id), false);
  }
});

test('restore tombstones a snapshot-only derived group reply whose live receipt was already pruned', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-memory-v2-pruned-reply-restore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filename = path.join(root, 'live.sqlite');
  const snapshot = path.join(root, 'snapshot.sqlite');
  const live = new MemoryV2Store({ filename });
  const aliceIdentity = { ...identity, kind: 'group', peerId: 'G' };
  const bobIdentity = { ...aliceIdentity, actorId: 'BOB' };
  const receipt = { platformId: 'PRUNED_REPLY', content: 'PRUNED_REPLY_SECRET', kind: 'assistant' };
  try {
    const topics = new TopicRouter(live);
    const alice = live.context(aliceIdentity);
    const bob = live.context(bobIdentity);
    const original = topics.routeTurn(alice, { platformId: 'ORIGINAL', content: '考试 PRUNED_REPLY_SECRET' });
    const remembered = live.reviseMemory(alice, { sourceId: original.sourceId, content: 'PRUNED_REPLY_SECRET' });
    const request = topics.routeTurn(bob, { platformId: 'QUESTION', content: '考试 BOB_QUESTION' });
    topics.promptContext(bob, request).store.recent('group:G');
    topics.recordReply(bob, request, [{ messageId: receipt.platformId, text: receipt.content }]);
    await live.backup(snapshot);
    const reply = live.db.prepare('SELECT event_id FROM raw_events WHERE scope_id=? AND platform_id=?').get(bob.scopeId, receipt.platformId);
    live.db.prepare('DELETE FROM raw_events WHERE event_id=?').run(reply.event_id);
    live.db.prepare("DELETE FROM memory_lineage WHERE child_type='event' AND child_id=?").run(reply.event_id);
    live.commitForget(alice, live.planForget(alice, remembered.memory_id));
  } finally { live.close(); }
  const restored = new MemoryV2Store({ filename: snapshot });
  try {
    const bob = restored.context(bobIdentity);
    assert.equal(restored.db.prepare('SELECT 1 FROM raw_events WHERE scope_id=? AND platform_id=?').get(bob.scopeId, receipt.platformId), undefined);
    assert.ok(restored.db.prepare("SELECT 1 FROM raw_events WHERE scope_id=? AND platform_id='QUESTION'").get(bob.scopeId));
    assert.throws(() => restored.recordEvent(bob, receipt), /DELETED_SOURCE/);
  } finally { restored.close(); }
});
