// Synthetic identities, in-memory SQLite and deterministic embeddings only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryV2Store } from '../src/memory-v2/store.js';
import { createEmbeddingAdapter } from '../src/memory-v2/embeddings.js';
import { MaintenanceBudget } from '../src/memory-v2/maintenance-budget.js';

const BASE = Date.parse('2026-12-07T00:00:00Z');
function fixture(t, { batchSize = 2, embed } = {}) {
  let now = BASE, serial = 0;
  const calls = [], settings = { vectorsEnabled: true, ftsEnabled: false, batchSize };
  const store = new MemoryV2Store({ filename: ':memory:', now: () => now, retrieval: {
    config: () => settings,
    embeddingAdapter: createEmbeddingAdapter({ provider: 'synthetic', modelVersion: 'visibility-v1', dimensions: 2,
      embed: async request => {
        calls.push(request);
        return embed ? embed(request) : { vectors: request.texts.map(() => [1, 0]), usage: { prompt_tokens: request.texts.length } };
      } })
  } });
  store.retrieval.budget = new MaintenanceBudget(store);
  t.after(() => store.close());
  const ctx = (actorId = 'synthetic-a', botId = 'synthetic-bot', peerId = 'synthetic-group') =>
    store.context({ botId, actorId, kind: 'group', peerId });
  const remember = (context, content, options = {}) => {
    const source = store.recordEvent(context, { platformId: `synthetic-${++serial}`, content, occurredAt: now });
    const memory = store.reviseMemory(context, { sourceId: source.event_id, content, ...options });
    return { memory, source };
  };
  const tick = (options = {}) => store.retrieval.maintain({ botId: 'synthetic-bot', ...options });
  const vectorIds = () => store.db.prepare(`SELECT memory_id FROM memory_vectors JOIN memory_search_documents USING(search_id)
    ORDER BY search_id`).all().map(row => row.memory_id);
  const job = context => store.db.prepare("SELECT * FROM memory_rebuilds WHERE scope_id=? AND actor_id=? AND channel='vector'")
    .get(context.scopeId, context.actorId);
  return { store, calls, settings, ctx, remember, tick, vectorIds, job, advance: ms => { now += ms; } };
}

test('a completed job repairs an earlier hidden hole when disclosure is restored', async t => {
  const f = fixture(t), ctx = f.ctx();
  const hidden = f.remember(ctx, 'synthetic hidden record').memory;
  const visible = f.remember(ctx, 'synthetic visible record').memory;
  f.store.setMentionPolicy(ctx, hidden.memory_id, 'no_disclosure', 1);
  await f.tick();
  assert.deepEqual(f.vectorIds(), [visible.memory_id]);
  const completed = f.job(ctx);
  assert.equal(completed.status, 'completed');
  assert.ok(f.calls.every(call => !call.texts.includes(hidden.content)));
  for (let n = 0; n < 5; n++) await f.tick();
  assert.deepEqual(f.job(ctx), completed, 'hidden hole does not reopen the job');
  assert.equal(f.calls.length, 1);

  f.store.setMentionPolicy(ctx, hidden.memory_id, 'allow', 1);
  await f.tick();
  assert.deepEqual(f.vectorIds(), [hidden.memory_id, visible.memory_id]);
  assert.equal(f.job(ctx).status, 'completed');
  const repaired = f.job(ctx), calls = f.calls.length;
  for (let n = 0; n < 5; n++) await f.tick();
  assert.deepEqual(f.job(ctx), repaired);
  assert.equal(f.calls.length, calls, 'settled holes do not cause repeated encoding');
});

test('explicit batch requests also reopen holes and preserve conditional/history eligibility', async t => {
  const f = fixture(t), ctx = f.ctx();
  const hidden = f.remember(ctx, 'synthetic conditional record', { factKey: 'synthetic-condition', conditionKey: 'tool' }).memory;
  f.store.setMentionPolicy(ctx, hidden.memory_id, 'no_disclosure', 1);
  assert.equal((await f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' })).status, 'completed');
  assert.equal(f.calls.length, 0);
  f.store.setMentionPolicy(ctx, hidden.memory_id, 'no_proactive', 1);
  assert.equal((await f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' })).processed, 1);
  assert.deepEqual(f.vectorIds(), [hidden.memory_id]);
});

test('recovery remains row bounded with new documents and holes behind the old cursor', async t => {
  const f = fixture(t, { batchSize: 1 }), ctx = f.ctx();
  const memories = [];
  for (let n = 0; n < 5; n++) memories.push(f.remember(ctx, `synthetic bounded ${n}`).memory);
  for (const memory of memories.slice(0, 3)) f.store.setMentionPolicy(ctx, memory.memory_id, 'no_disclosure', 1);
  for (let n = 0; n < 5; n++) await f.tick();
  assert.equal(f.job(ctx).status, 'completed');
  assert.deepEqual(f.vectorIds(), memories.slice(3).map(memory => memory.memory_id));
  for (const memory of memories.slice(0, 3)) f.store.setMentionPolicy(ctx, memory.memory_id, 'allow', 1);
  memories.push(f.remember(ctx, 'synthetic newly appended').memory);
  for (let n = 0; n < memories.length; n++) {
    const before = f.calls.length;
    await f.tick();
    assert.ok(f.calls.length - before <= 1);
    assert.ok(f.calls.every(call => call.texts.length <= 1));
  }
  assert.deepEqual(f.vectorIds(), memories.map(memory => memory.memory_id));
  assert.equal(f.job(ctx).status, 'completed');
  const completed = f.job(ctx), calls = f.calls.length;
  for (let n = 0; n < 10; n++) await f.tick();
  assert.deepEqual(f.job(ctx), completed);
  assert.equal(f.calls.length, calls);
});

test('no-store on normalized memory or any root cannot reopen completed jobs; removing it repairs automatically', async t => {
  const f = fixture(t), ctx = f.ctx();
  const one = f.remember(ctx, 'synthetic ＮＯＳＴＯＲＥ memory');
  const two = f.remember(ctx, 'synthetic ＳＯＵＲＣＥ evidence');
  // Make the second record a summary whose no-store selector is only in its root.
  f.store.db.prepare('UPDATE memories SET content=?,normalized_content=? WHERE memory_id=?')
    .run('synthetic short summary', 'synthetic short summary', two.memory.memory_id);
  f.store.setNoStore(ctx, 'nostore', true);
  f.store.setNoStore(ctx, 'source', true);
  await f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
  assert.equal(f.job(ctx).status, 'completed');
  assert.equal(f.calls.length, 0);
  const completed = f.job(ctx);
  for (let n = 0; n < 5; n++) {
    await f.tick();
    await f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
  }
  assert.deepEqual(f.job(ctx), completed);
  assert.equal(f.calls.length, 0);
  f.store.setNoStore(ctx, 'nostore', false);
  f.store.setNoStore(ctx, 'source', false);
  await f.tick();
  assert.deepEqual(f.vectorIds(), [one.memory.memory_id, two.memory.memory_id]);
});

test('future, revoked, fictional and invalid-provenance holes do not repeatedly schedule repairs', async t => {
  const f = fixture(t, { batchSize: 8 }), ctx = f.ctx();
  const future = f.remember(ctx, 'synthetic future').memory;
  f.store.db.prepare('UPDATE memories SET valid_from=? WHERE memory_id=?').run(BASE + 100, future.memory_id);
  const revoked = f.remember(ctx, 'synthetic revoked').memory;
  f.store.db.prepare("UPDATE memories SET status='revoked' WHERE memory_id=?").run(revoked.memory_id);
  const fictional = f.store.recordEvent(ctx, { platformId: 'synthetic-fiction', content: 'synthetic fiction', kind: 'fiction' });
  f.store.reviseMemory(ctx, { sourceId: fictional.event_id, content: fictional.content, kind: 'fiction', epistemicType: 'fiction' });
  const invalid = f.remember(ctx, 'synthetic invalid provenance');
  f.store.db.prepare('UPDATE raw_events SET actor_id=? WHERE event_id=?').run('synthetic-other', invalid.source.event_id);
  const crossScope = f.remember(ctx, 'synthetic cross scope').memory;
  const other = f.ctx('synthetic-a', 'synthetic-bot', 'synthetic-other-group');
  f.store.db.prepare('UPDATE memories SET source_scope=? WHERE memory_id=?').run(other.scopeId, crossScope.memory_id);
  const moved = f.remember(ctx, 'synthetic moved scope').memory;
  f.store.db.prepare('UPDATE memories SET source_scope=?,disclosure_scope=? WHERE memory_id=?')
    .run(other.scopeId, other.scopeId, moved.memory_id);
  await f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
  assert.equal(f.job(ctx).status, 'completed');
  const completed = f.job(ctx);
  for (let n = 0; n < 5; n++) await f.tick();
  assert.deepEqual(f.job(ctx), completed);
  assert.equal(f.calls.length, 0);
  f.advance(100);
  await f.tick();
  assert.deepEqual(f.vectorIds(), [future.memory_id], 'clock eligibility needs no manual restart');
});

test('entirely hidden rows do not create automatic jobs, and failed repairs still stop for review', async t => {
  let fail = false;
  const f = fixture(t, { embed: async request => {
    if (fail) throw new Error('synthetic failure');
    return { vectors: request.texts.map(() => [1, 0]), usage: { prompt_tokens: 1 } };
  } });
  const ctx = f.ctx(), memory = f.remember(ctx, 'synthetic initially hidden').memory;
  f.store.setMentionPolicy(ctx, memory.memory_id, 'no_disclosure', 1);
  await f.tick();
  assert.equal(f.job(ctx), undefined);
  assert.equal(f.calls.length, 0);
  await f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
  assert.equal(f.job(ctx).status, 'completed');
  f.store.setMentionPolicy(ctx, memory.memory_id, 'allow', 1);
  fail = true;
  for (let n = 0; n < 3; n++) { await f.tick(); f.advance(30001); }
  assert.equal(f.calls.length, 3);
  assert.equal(f.job(ctx).status, 'review');
  assert.equal(f.job(ctx).attempts, 3);
  const review = f.job(ctx);
  f.store.setMentionPolicy(ctx, memory.memory_id, 'no_disclosure', 1);
  f.store.setMentionPolicy(ctx, memory.memory_id, 'allow', 1);
  for (let n = 0; n < 5; n++) await f.tick();
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.job(ctx), review, 'visibility changes cannot reset review or its retry limit');
});

test('repair checks actor authorization before dispatch and fences results after revocation or epoch changes', async t => {
  let release, allowed = true;
  const f = fixture(t, { embed: request => new Promise(resolve => {
    release = () => resolve({ vectors: request.texts.map(() => [1, 0]), usage: { prompt_tokens: 1 } });
  }) });
  const ctx = f.ctx(), memory = f.remember(ctx, 'synthetic protected record').memory;
  f.store.setMentionPolicy(ctx, memory.memory_id, 'no_disclosure', 1);
  await f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
  f.store.setMentionPolicy(ctx, memory.memory_id, 'allow', 1);
  allowed = false;
  await f.tick({ authorize: () => allowed });
  assert.equal(f.calls.length, 0);
  assert.equal(f.job(ctx).status, 'completed');
  allowed = true;
  const pending = f.tick({ authorize: () => allowed });
  assert.equal(f.calls.length, 1);
  allowed = false; release(); await pending;
  assert.deepEqual(f.vectorIds(), []);
  assert.equal(f.job(ctx).error_code, 'DENIED');
  assert.equal(f.job(ctx).attempts, 0);
  f.advance(30001); allowed = true;
  const stale = f.tick({ authorize: () => allowed });
  f.store.setMentionPolicy(ctx, memory.memory_id, 'no_disclosure', 1);
  release(); await stale;
  assert.deepEqual(f.vectorIds(), []);
  assert.equal(f.job(ctx).error_code, 'STALE_EPOCH');
  assert.equal(f.job(ctx).attempts, 0);
  f.advance(30001);
  await f.tick({ authorize: () => allowed });
  assert.equal(f.job(ctx).status, 'completed');
  assert.equal(f.calls.length, 2);
  f.store.setMentionPolicy(ctx, memory.memory_id, 'allow', 1);
  const repaired = f.tick({ authorize: () => allowed });
  release(); await repaired;
  assert.deepEqual(f.vectorIds(), [memory.memory_id]);
});

test('disabled vectors retain progress; other actors, scopes and bots remain independent', async t => {
  const f = fixture(t), ctx = f.ctx(), other = f.ctx('synthetic-other');
  const hidden = f.remember(ctx, 'synthetic main actor').memory;
  const theirs = f.remember(other, 'synthetic other actor').memory;
  const otherBot = f.ctx('synthetic-a', 'synthetic-other-bot');
  f.remember(otherBot, 'synthetic different bot');
  for (const [context, memory] of [[ctx, hidden], [other, theirs]]) {
    f.store.setMentionPolicy(context, memory.memory_id, 'no_disclosure', 1);
    await f.store.retrieval.rebuildBatch(context, { channel: 'vector' });
    f.store.setMentionPolicy(context, memory.memory_id, 'allow', 1);
  }
  f.settings.vectorsEnabled = false;
  await f.tick();
  assert.equal(f.calls.length, 0);
  f.settings.vectorsEnabled = true;
  for (let n = 0; n < 4; n++) await f.tick({ authorize: candidate => candidate.actorId === ctx.actorId });
  assert.deepEqual(f.vectorIds(), [hidden.memory_id]);
  assert.ok(f.calls.every(call => call.actorId === ctx.actorId && call.scopeId === ctx.scopeId));
  await f.tick();
  assert.deepEqual(f.vectorIds(), [hidden.memory_id, theirs.memory_id]);
});
