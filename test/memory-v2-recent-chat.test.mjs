import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryV2Store } from '../src/memory-v2/store.js';
import { TopicRouter } from '../src/memory-v2/topics.js';

function fixture(t) {
  const store = new MemoryV2Store({ filename: ':memory:' });
  t.after(() => store.close());
  const topics = new TopicRouter(store);
  const ctx = store.context({ botId: 'bot', kind: 'private', peerId: 'user', actorId: 'user' });
  let serial = 0;
  const route = (content, owner = ctx) => topics.routeTurn(owner,
    { platformId: `IN-${++serial}`, content, occurredAt: Date.now() });
  return { store, topics, ctx, route };
}

test('ordinary chat crosses topic switches and slot eviction with the requested history count', t => {
  const f = fixture(t);
  let turn;
  for (let i = 0; i < 20; i++) turn = f.route(`unique_${i}`);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM topic_slots').get().n, 3);
  const context = f.topics.promptContext(f.ctx, turn);
  const history = context.store.recent('private:user', { limit: 18 });
  assert.deepEqual(history.map(entry => entry.text), Array.from({ length: 18 }, (_, i) => `unique_${i + 1}`));
  assert.equal(context.triggerEntries[0].text, 'unique_19');
  assert.deepEqual(context.topicStore.recent('private:user'), [], 'topic-specific material remains independently selected');
});

test('basic recent context includes ordinary paused chat and remains readable without changing focus', t => {
  const f = fixture(t);
  f.route('刚才那本书 BOOK_RECENT');
  f.route('先不聊这个');
  const turn = f.topics.recentRoute(f.ctx);
  assert.equal(turn.slotId, null);
  const context = f.topics.promptContext(f.ctx, turn);
  assert.deepEqual(context.triggerEntries, []);
  assert.match(JSON.stringify(context.store.recent('private:user')), /BOOK_RECENT/);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM topic_focus').get().n, 0);
  f.topics.recordReply(f.ctx, turn, [{ messageId: 'NO_FOCUS_REPLY', text: 'CONFIRMED_WITHOUT_FOCUS' }]);
  const next = f.topics.promptContext(f.ctx, f.topics.recentRoute(f.ctx));
  assert.match(JSON.stringify(next.store.recent('private:user')), /CONFIRMED_WITHOUT_FOCUS/);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM topic_focus').get().n, 0,
    'Recording confirmed chat must not reactivate a paused topic');
});

test('recent chat excludes raw tool, fiction, settings, and ordinary sources from other accounts or chats', t => {
  const f = fixture(t);
  const prior = f.route('VISIBLE_PREVIOUS');
  for (const kind of ['tool', 'fiction', 'setting', 'assistant']) {
    f.store.recordEvent(f.ctx, { platformId: `UNROUTED-${kind}`, content: `UNROUTED_${kind}`, kind });
  }
  for (const identity of [{ botId: 'other' }, { peerId: 'elsewhere', actorId: 'elsewhere' }, { kind: 'group', peerId: 'group' }]) {
    const owner = f.store.context({ ...f.ctx, ...identity });
    f.route('FOREIGN_SOURCE', owner);
  }
  const current = f.route('CURRENT_NEW_TOPIC');
  const context = f.topics.promptContext(f.ctx, current);
  assert.deepEqual(context.store.recent('private:user').map(entry => entry.text), ['VISIBLE_PREVIOUS']);
  assert.throws(() => context.store.recent('private:elsewhere'), /DENIED/);
  assert.notEqual(prior.slotId, current.slotId);
});

test('history reads recheck epoch, current no-store rules, and source tombstones', t => {
  const f = fixture(t);
  f.route('HISTORY_NO_STORE');
  const current = f.route('CURRENT_MESSAGE');
  const context = f.topics.promptContext(f.ctx, current);
  assert.equal(context.store.recent('private:user').length, 1);
  f.store.setNoStore(f.ctx, 'history_no_store');
  assert.throws(() => context.store.recent('private:user'), /STALE_EPOCH/);
  const fresh = f.topics.promptContext(f.ctx, f.topics.recentRoute(f.ctx));
  assert.doesNotMatch(JSON.stringify(fresh.store.recent('private:user')), /HISTORY_NO_STORE/);
  const source = f.store.db.prepare("SELECT event_id FROM raw_events WHERE content='CURRENT_MESSAGE'").get();
  f.store.db.prepare("INSERT INTO tombstones VALUES ('event',?,?,0,?)").run(source.event_id, f.ctx.scopeId, Date.now());
  assert.deepEqual(fresh.store.recent('private:user'), []);
});

test('conversation snapshot excludes messages that arrive after the prompt was assembled', t => {
  const f = fixture(t);
  f.route('BEFORE_SNAPSHOT');
  const current = f.route('CURRENT_MESSAGE');
  const context = f.topics.promptContext(f.ctx, current);
  f.route('LATE_MESSAGE');
  assert.deepEqual(context.store.recent('private:user').map(entry => entry.text), ['BEFORE_SNAPSHOT']);
});

test('a cross-topic confirmed reply inherits every consumed ordinary history source', t => {
  const f = fixture(t);
  const prior = f.route('HISTORY_FIRST_TOPIC');
  const current = f.route('OTHER_TOPIC_CURRENT');
  const context = f.topics.promptContext(f.ctx, current);
  assert.equal(context.store.recent('private:user').length, 1);
  f.topics.recordReply(f.ctx, current, [{ messageId: 'CONFIRMED', text: 'SENT_AFTER_READING_HISTORY' }]);
  const reply = f.store.db.prepare("SELECT event_id FROM raw_events WHERE platform_id='CONFIRMED'").get();
  const parents = f.store.db.prepare("SELECT parent_id FROM memory_lineage WHERE child_type='event' AND child_id=? AND parent_type='event' ORDER BY parent_id")
    .all(reply.event_id).map(row => row.parent_id);
  assert.deepEqual(parents, [prior.sourceId, current.sourceId].sort());
});

test('group recent chat checks each participant\'s current no-store policy', t => {
  const f = fixture(t);
  const alice = f.store.context({ ...f.ctx, kind: 'group', peerId: 'group', actorId: 'alice' });
  const bob = f.store.context({ ...alice, actorId: 'bob' });
  f.route('ALICE_PUBLIC_MESSAGE', alice);
  f.route('BOB_PUBLIC_MESSAGE', bob);
  const current = f.route('ALICE_CURRENT_MESSAGE', alice);
  let context = f.topics.promptContext(alice, current);
  assert.match(JSON.stringify(context.store.recent('group:group')), /BOB_PUBLIC_MESSAGE/);
  f.store.setNoStore(bob);
  assert.throws(() => context.store.recent('group:group'), /STALE_EPOCH/);
  context = f.topics.promptContext(alice, f.topics.recentRoute(alice));
  const text = JSON.stringify(context.store.recent('group:group'));
  assert.match(text, /ALICE_PUBLIC_MESSAGE/);
  assert.doesNotMatch(text, /BOB_PUBLIC_MESSAGE/);
});

test('authorized history fills its requested window after skipping multiple pages of no-store messages', t => {
  const f = fixture(t);
  const alice = f.store.context({ ...f.ctx, kind: 'group', peerId: 'group', actorId: 'alice' });
  const bob = f.store.context({ ...alice, actorId: 'bob' });
  for (let i = 0; i < 4; i++) f.route(`ALICE_VISIBLE_${i}`, alice);
  for (let i = 0; i < 70; i++) f.route(`BOB_RESTRICTED_${i}`, bob);
  f.store.setNoStore(bob);
  const current = f.route('ALICE_CURRENT', alice);
  const context = f.topics.promptContext(alice, current);
  assert.deepEqual(context.store.recent('group:group', { limit: 3 }).map(entry => entry.text), [
    'ALICE_VISIBLE_1', 'ALICE_VISIBLE_2', 'ALICE_VISIBLE_3'
  ]);
});

test('completed task slots cannot turn late task replies into ordinary conversation history', t => {
  const f = fixture(t);
  f.route('ORDINARY_BEFORE_TASK');
  const request = f.route('TASK_REQUEST');
  const task = f.topics.interrupt(f.ctx, { taskKey: 'synthetic-task', route: request });
  const duplicate = f.topics.routeTurn(f.ctx, { platformId: 'IN-2', content: 'TASK_REQUEST' });
  f.topics.completeTask(f.ctx, task);
  for (const route of [request, duplicate]) {
    f.topics.recordReply(f.ctx, route, [{ messageId: `TASK-${route.reason}`, text: 'TASK_BODY_MUST_STAY_OUT' }]);
  }
  const context = f.topics.promptContext(f.ctx, f.topics.recentRoute(f.ctx));
  assert.match(JSON.stringify(context.store.recent('private:user')), /ORDINARY_BEFORE_TASK/);
  assert.doesNotMatch(JSON.stringify(f.store.db.prepare('SELECT * FROM raw_events').all()), /TASK_BODY_MUST_STAY_OUT/);
});
