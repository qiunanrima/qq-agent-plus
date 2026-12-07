// Synthetic facts only: every database is in memory and every timestamp is fixed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryV2Store } from '../src/memory-v2/store.js';
import { MemoryV2Conversation } from '../src/memory-v2/conversation.js';

const BASE = Date.parse('2026-12-07T00:00:00Z');
const UNTIL = BASE + 1000;
const code = expected => error => error.code === expected;

function fixture(t) {
  let now = BASE;
  let serial = 0;
  const store = new MemoryV2Store({ filename: ':memory:', now: () => now });
  t.after(() => store.close());
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network'); });
  const ctx = store.context({ botId: 'B1', kind: 'private', peerId: 'U1', actorId: 'U1' });
  const conversation = new MemoryV2Conversation(store);
  const event = (content, occurredAt = now) => ({ platformId: `SYNTHETIC${++serial}`, content, occurredAt });
  const source = (context = ctx, occurredAt = now) => store.recordEvent(context, event('Synthetic evidence', occurredAt));
  const write = (options = {}, context = ctx) => store.reviseMemory(context, {
    sourceId: options.sourceId ?? source(context).event_id, factKey: 'drink', content: 'old', ...options
  });
  const command = content => conversation.handleIngress(ctx, event(content));
  const current = () => store.retrieve(ctx, { factKey: 'drink', subjectId: ctx.actorId, mode: 'current' });
  return { store, ctx, conversation, source, write, command, current, at(time) { now = time; } };
}

test('chat can remember the same key at expiry, then correct it without extending historical validity', t => {
  const f = fixture(t);
  const first = f.write({ validUntil: UNTIL });
  f.at(UNTIL - 1);
  assert.equal(f.current()[0].memory_id, first.memory_id);
  f.at(UNTIL);
  assert.deepEqual(f.current(), []);
  const eventsBefore = f.store.db.prepare('SELECT count(*) AS n FROM raw_events').get().n;
  for (const command of ['更正事实 drink=new', '撤回事实 drink']) {
    assert.throws(() => f.command(command), code('FACT_NOT_FOUND'));
  }
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM raw_events').get().n, eventsBefore);

  assert.match(f.command('记住事实 drink=new').reply, /已记录.*修订 2/u);
  const next = f.current()[0];
  assert.equal(next.content, 'new');
  assert.equal(next.family_id, first.family_id);
  assert.equal(next.valid_from, UNTIL);
  const historical = f.store.getMemory(f.ctx, first.memory_id);
  assert.equal(historical.status, 'superseded');
  assert.equal(historical.valid_from, BASE);
  assert.equal(historical.valid_until, UNTIL);
  assert.equal(historical.superseded_by, next.memory_id);
  const evidence = f.store.db.prepare('SELECT * FROM raw_events WHERE sequence=?').get(next.source_sequence);
  assert.equal(evidence.content, '记住事实 drink=new');
  assert.equal(evidence.occurred_at, UNTIL);

  f.at(UNTIL + 100);
  assert.match(f.command('更正事实 drink=corrected').reply, /已更正.*修订 3/u);
  assert.equal(f.current()[0].family_id, first.family_id);
  assert.equal(f.current()[0].content, 'corrected');
  assert.equal(f.store.getMemory(f.ctx, next.memory_id).valid_until, UNTIL + 100);
  assert.deepEqual(f.store.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('repeated expiry continues one revision family and preserves gaps in historical intervals', t => {
  const f = fixture(t);
  const first = f.write({ validUntil: UNTIL });
  f.at(UNTIL + 100);
  const second = f.write({ content: 'second', validUntil: UNTIL + 200, expectedRevision: 0 });
  f.at(UNTIL + 300);
  const third = f.write({ content: 'third', expectedRevision: 0 });
  assert.deepEqual([first, second, third].map(memory => memory.revision), [1, 2, 3]);
  assert.equal(second.family_id, first.family_id);
  assert.equal(third.family_id, first.family_id);
  assert.equal(f.store.getMemory(f.ctx, first.memory_id).valid_until, UNTIL);
  assert.equal(f.store.getMemory(f.ctx, second.memory_id).valid_until, UNTIL + 200);
  const history = f.store.retrieve(f.ctx, { factKey: 'drink', mode: 'history' });
  assert.equal(history.length, 3);
  assert.deepEqual(f.current().map(memory => memory.memory_id), [third.memory_id]);
});

test('an ordinary correction before expiry still closes the old interval at the correction time', t => {
  const f = fixture(t);
  const first = f.write({ validUntil: UNTIL });
  f.at(BASE + 100);
  assert.match(f.command('记住事实 drink=corrected').reply, /已更正.*修订 2/u);
  const next = f.current()[0];
  assert.equal(next.family_id, first.family_id);
  assert.equal(f.store.getMemory(f.ctx, first.memory_id).valid_until, BASE + 100);
  assert.equal(next.valid_until, null);
});

test('only one writer observing an expired key as absent wins; stale revisions and epochs still conflict', t => {
  const f = fixture(t);
  const first = f.write({ validUntil: UNTIL });
  f.at(UNTIL);
  assert.deepEqual(f.current(), []);
  const contenderA = f.source();
  const contenderB = f.source();
  const ticket = f.store.ticket(f.ctx);
  const winner = f.write({ sourceId: contenderA.event_id, content: 'winner', expectedRevision: 0 });
  const after = f.store.ticket(f.ctx);
  for (const expectedRevision of [0, first.revision]) {
    assert.throws(() => f.store.reviseMemory(f.ctx, { sourceId: contenderB.event_id,
      factKey: 'drink', content: 'loser', expectedRevision }), code('CONFLICT'));
  }
  assert.throws(() => f.store.reviseMemory(f.ctx, { sourceId: contenderB.event_id,
    factKey: 'drink', content: 'stale epoch', expectedRevision: winner.revision, expectedEpoch: ticket }), code('STALE_EPOCH'));
  assert.equal(f.current()[0].memory_id, winner.memory_id);
  assert.deepEqual(f.store.ticket(f.ctx), after);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM memories').get().n, 2);
});

test('absence writes do not replace unexpired, future, locked or chronologically newer evidence', t => {
  const f = fixture(t);
  const first = f.write({ validUntil: UNTIL });
  f.at(UNTIL - 1);
  assert.throws(() => f.write({ content: 'too early' }), code('CONFLICT'));
  const staleSource = f.source();
  f.at(UNTIL);
  assert.throws(() => f.write({ sourceId: staleSource.event_id, content: 'backdated' }), code('CONFLICT'));
  f.store.db.prepare("UPDATE memories SET mutate_policy='locked' WHERE memory_id=?").run(first.memory_id);
  assert.throws(() => f.command('记住事实 drink=new'), code('CONFLICT'));
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM raw_events WHERE content='记住事实 drink=new'").get().n, 0);
  assert.equal(f.store.getMemory(f.ctx, first.memory_id).status, 'active');
  assert.equal(f.store.getMemory(f.ctx, first.memory_id).valid_until, UNTIL);

  const future = f.write({ factKey: 'future', sourceId: f.source(f.ctx, UNTIL + 1000).event_id });
  assert.deepEqual(f.store.retrieve(f.ctx, { factKey: 'future' }), []);
  assert.throws(() => f.write({ factKey: 'future', content: 'overwrite future' }), code('CONFLICT'));
  assert.equal(f.store.getMemory(f.ctx, future.memory_id).status, 'active');
});

test('expiry never lets a source preceding the family head bypass evidence sequence ordering', t => {
  const f = fixture(t);
  const stale = f.source(f.ctx, UNTIL);
  const first = f.write({ validUntil: UNTIL });
  f.at(UNTIL);
  assert.throws(() => f.write({ sourceId: stale.event_id, content: 'out of sequence' }), code('CONFLICT'));
  assert.equal(f.store.getMemory(f.ctx, first.memory_id).status, 'active');
  assert.equal(f.store.getMemory(f.ctx, first.memory_id).valid_until, UNTIL);
});

test('explicit row revisions remain valid CAS tokens after expiry and cannot use an absence token', t => {
  const f = fixture(t);
  const first = f.write({ validUntil: UNTIL });
  f.at(UNTIL + 500);
  assert.throws(() => f.write({ memoryId: first.memory_id, expectedRevision: 0 }), code('CONFLICT'));
  const second = f.write({ memoryId: first.memory_id, expectedRevision: first.revision, content: 'explicit correction' });
  assert.equal(second.family_id, first.family_id);
  assert.equal(second.revision, 2);
  assert.equal(f.store.getMemory(f.ctx, first.memory_id).valid_until, UNTIL);
  assert.throws(() => f.write({ memoryId: first.memory_id, expectedRevision: first.revision, content: 'stale' }), code('CONFLICT'));

  const keyed = f.write({ factKey: 'keyed', validUntil: UNTIL + 600 });
  f.at(UNTIL + 700);
  const keyedNext = f.write({ factKey: 'keyed', expectedRevision: keyed.revision, content: 'exact head CAS' });
  assert.equal(keyedNext.revision, 2, 'existing writers with an exact head revision remain supported');
  assert.equal(f.store.getMemory(f.ctx, keyed.memory_id).valid_until, UNTIL + 600);
});

test('replaying an expired source is idempotent and never revives it or changes its expiry', t => {
  const f = fixture(t);
  const source = f.source();
  const first = f.write({ sourceId: source.event_id, validUntil: UNTIL });
  const ticket = f.store.ticket(f.ctx);
  f.at(UNTIL + 100);
  const duplicate = f.store.reviseMemory(f.ctx, { sourceId: source.event_id,
    factKey: 'drink', content: 'old', validUntil: null, expectedRevision: 0 });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.memory_id, first.memory_id);
  assert.equal(duplicate.valid_until, UNTIL);
  assert.deepEqual(f.current(), []);
  assert.deepEqual(f.store.ticket(f.ctx), ticket);
});

test('renewal respects actor, scope and condition keys; forgetting still removes the full version family', t => {
  const f = fixture(t);
  const first = f.write({ validUntil: UNTIL });
  const conditional = f.write({ conditionKey: 'synthetic-condition' });
  const other = f.store.context({ botId: 'B1', kind: 'private', peerId: 'U2', actorId: 'U2' });
  const otherFact = f.write({}, other);
  const group = f.store.context({ botId: 'B1', kind: 'group', peerId: 'G1', actorId: 'U1' });
  const groupFact = f.write({}, group);
  const pin = f.store.pin(f.ctx, first.memory_id, { expectedRevision: 1 });
  f.at(UNTIL + 100);
  assert.deepEqual(f.current(), [], 'a retention pin cannot make an expired value current');
  const next = f.write({ content: 'renewed', expectedRevision: 0 });
  assert.equal(f.store.db.prepare('SELECT target_id FROM retention_pins WHERE pin_id=?').get(pin.pin_id).target_id, first.memory_id);
  const plan = f.store.planForget(f.ctx, next.memory_id);
  assert.ok(plan.targets.some(target => target.id === first.memory_id));
  f.store.commitForget(f.ctx, plan);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM memories WHERE family_id=?').get(first.family_id).n, 0);
  for (const [context, memory] of [[f.ctx, conditional], [other, otherFact], [group, groupFact]]) {
    assert.equal(f.store.getMemory(context, memory.memory_id).status, 'active');
  }
  assert.deepEqual(f.store.db.prepare('PRAGMA foreign_key_check').all(), []);
});
