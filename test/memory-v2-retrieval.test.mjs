// Only synthetic identities, private temporary DBs and injected deterministic
// embeddings. Never imports host config, provider clients or live conversations.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MemoryV2Store } from '../src/memory-v2/store.js';
import { MemoryV2 } from '../src/memory-v2/index.js';
import { createEmbeddingAdapter } from '../src/memory-v2/embeddings.js';
import { MaintenanceBudget } from '../src/memory-v2/maintenance-budget.js';
import { normalizeMemoryV2Config } from '../src/memory-v2/config.js';
import { ftsTerms, TOKENIZER_VERSION } from '../src/memory-v2/retrieval.js';

const BASE = Date.parse('2026-12-05T00:00:00Z');
const identity = (actorId = 'U1', kind = 'private', peerId = actorId, botId = 'B1') => ({ botId, actorId, kind, peerId });
const code = expected => error => error.code === expected;
const semantic = text => /(?:蓝石|海边|海滩|纪念品|海岸)/u.test(text) ? [1, 0, 0] : /(?:论文|稿件|备份|存档)/u.test(text) ? [0, 1, 0] : [0, 0, 1];
function fixture(t, { disk = false, config = {}, embed, version = 'synthetic-v1', budgetConfig = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-v2-retrieval-'));
  let now = BASE, serial = 0, calls = [];
  const settings = { vectorsEnabled: true, batchSize: 2, ...config };
  const adapter = createEmbeddingAdapter({ modelVersion: version, dimensions: 3, provider: 'synthetic',
    embed: async request => { calls.push(request); return embed ? embed(request) : { vectors: request.texts.map(semantic), usage: { prompt_tokens: request.texts.length * 3 } }; } });
  const filename = disk ? path.join(dir, 'memory.sqlite') : ':memory:';
  const options = { filename, now: () => now, retrieval: { config: () => settings, embeddingAdapter: adapter } };
  let store = new MemoryV2Store(options);
  const bind = () => { store.retrieval.budget = new MaintenanceBudget(store, { config: () => budgetConfig, now: () => now }); };
  bind();
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const remember = (ctx, content, extra = {}) => {
    const source = store.recordEvent(ctx, { platformId: `M${++serial}`, content, occurredAt: now });
    return { source, memory: store.reviseMemory(ctx, { sourceId: source.event_id, content, ...extra }) };
  };
  return { dir, filename, options, adapter, settings, calls, remember, get store() { return store; },
    ctx: (id = identity()) => store.context(id), advance: ms => { now += ms; },
    reopen() { store.close(); store = new MemoryV2Store(options); bind(); return store; } };
}
const ids = rows => rows.map(row => row.memory_id);
const vectorCount = store => store.db.prepare('SELECT count(*) AS n FROM memory_vectors').get().n;
async function rebuild(f, ctx, channel = 'vector') {
  for (let n = 0; n < 100; n++) {
    const result = await f.store.retrieval.rebuildBatch(ctx, { channel });
    assert.equal(result.errorCode, undefined);
    if (result.status === 'completed') return result;
  }
  assert.fail('bounded rebuild did not complete');
}

test('local Chinese FTS5 segmentation, short-name fallback, normalization and MATCH syntax are validated', t => {
  const f = fixture(t), ctx = f.ctx();
  assert.equal(f.store.retrieval.ftsAvailable, true);
  const bridge = f.remember(ctx, '我们把那座小桥叫作青杏渡，小七负责备份 ABC 项目').memory;
  for (const query of ['青杏渡', '小七', '七', 'ＡＢＣ', '小桥 备份']) {
    const result = f.store.simulateRecall(ctx, { query, mode: 'explicit' });
    assert.deepEqual(ids(result.memories), [bridge.memory_id]);
    assert.ok(result.trace.channels.fts > 0, query);
  }
  const table = f.store.db.prepare('SELECT * FROM memory_fts_partitions').get();
  assert.equal(table.tokenizer_version, TOKENIZER_VERSION);
  assert.ok(f.store.db.prepare(`SELECT count(*) AS n FROM ${table.table_name} WHERE ${table.table_name} MATCH ?`).get(`"${ftsTerms('青杏渡').at(-1)}"`).n > 0);
  assert.doesNotThrow(() => f.store.retrieve(ctx, { query: '" OR * - NEAR() :', mode: 'explicit' }));
  f.settings.ftsEnabled = false;
  assert.deepEqual(ids(f.store.retrieve(ctx, { query: '小七', mode: 'explicit' })), [bridge.memory_id]);
  assert.equal(f.calls.length, 0);
});

test('validated aliases and weighted tags are normalized, evidence-linked and atomic', t => {
  const f = fixture(t), ctx = f.ctx(), { memory, source } = f.remember(ctx, '在海边捡到蓝石头');
  const put = patch => f.store.retrieval.setMetadata(ctx, { memoryId: memory.memory_id, expectedRevision: 1,
    ticket: f.store.ticket(ctx), ...patch });
  put({ aliases: [{ type: 'nickname', value: ' ＸＱ ', sourceId: source.event_id }],
    tags: [{ type: 'topic', value: '共同纪念', weight: 0.8, sourceId: source.event_id }] });
  assert.deepEqual(ids(f.store.retrieve(ctx, { query: 'xq', mode: 'explicit' })), [memory.memory_id]);
  const tagged = f.store.simulateRecall(ctx, { query: '共同纪念', mode: 'explicit' });
  assert.deepEqual(ids(tagged.memories), [memory.memory_id]);
  assert.equal(tagged.trace.channels.tag, 1);
  const foreign = f.remember(f.ctx(identity('U2')), 'other source').source;
  for (const aliases of [
    [{ type: 'nickname', value: 'bad', sourceId: foreign.event_id }],
    [{ type: 'unknown', value: 'bad', sourceId: source.event_id }],
    [{ type: 'nickname', value: 'bad\u0000', sourceId: source.event_id }],
    [{ type: 'name', value: 'dup', sourceId: source.event_id }, { type: 'name', value: 'ＤＵＰ', sourceId: source.event_id }],
    [{ type: 'name', value: 'Bearer SYNTHETIC_SECRET', sourceId: source.event_id }]
  ]) assert.throws(() => put({ aliases }), code('INVALID_METADATA'));
  for (const weight of [-1, 2, NaN, '0.5']) assert.throws(() => put({ tags: [{ type: 'topic', value: 'invalid', weight, sourceId: source.event_id }] }), code('INVALID_METADATA'));
  assert.deepEqual(ids(f.store.retrieve(ctx, { query: 'xq', mode: 'explicit' })), [memory.memory_id]);
});

test('every channel prefilters account, scope, subject, validity, conditions, fiction and policies', async t => {
  const f = fixture(t), home = f.ctx(), group = f.ctx(identity('U1', 'group', 'A'));
  const target = f.remember(group, '公开海边的蓝石头').memory;
  for (const ctx of [home, f.ctx(identity('U2')), f.ctx(identity('U1', 'group', 'B')), f.ctx(identity('U1', 'group', 'A', 'B2'))]) {
    for (let i = 0; i < 12; i++) {
      const { memory, source } = f.remember(ctx, `PRIVATE_MARKER 海边 纪念品 ${i}`);
      f.store.retrieval.setMetadata(ctx, { memoryId: memory.memory_id, expectedRevision: 1, ticket: f.store.ticket(ctx),
        aliases: [{ type: 'phrase', value: '海岸', sourceId: source.event_id }], tags: [{ type: 'topic', value: '海岸', sourceId: source.event_id }] });
    }
    await rebuild(f, ctx);
  }
  const expired = f.remember(group, '海边旧记录', { validUntil: BASE + 1 }).memory;
  const conditional = f.remember(group, '海边条件记录', { factKey: 'conditional', conditionKey: 'tool' }).memory;
  const hidden = f.remember(group, '海边禁止披露').memory;
  f.store.setMentionPolicy(group, hidden.memory_id, 'no_disclosure', 1);
  const fictional = f.store.recordEvent(group, { platformId: 'fiction', content: '海边虚构', kind: 'fiction' });
  f.store.reviseMemory(group, { sourceId: fictional.event_id, content: '海边虚构', kind: 'fiction', epistemicType: 'fiction' });
  await rebuild(f, group); f.advance(2);
  for (const mode of ['explicit', 'automatic', 'current']) {
    const result = await f.store.retrieveAsync(group, { query: '海边', mode });
    assert.deepEqual(ids(result), [target.memory_id]);
    assert.ok(!JSON.stringify(result).includes('PRIVATE_MARKER'));
  }
  assert.equal(ids(f.store.retrieve(group, { query: '海边', mode: 'history' })).includes(expired.memory_id), true);
  assert.equal(ids(f.store.retrieve(group, { factKey: 'conditional', conditionKey: 'tool', mode: 'tool' })).includes(conditional.memory_id), true);
  assert.throws(() => f.store.retrieve({ ...group }, { query: '海边', mode: 'explicit' }), code('DENIED'));
  for (const call of f.calls.filter(call => call.purpose === 'rebuild' && call.scopeId === group.scopeId)) assert.ok(call.texts.every(text => !text.includes('PRIVATE_MARKER') && !text.includes('禁止披露') && !text.includes('虚构')));
});

test('optional vectors retrieve paraphrases and isolate model version and dimensions', async t => {
  const f = fixture(t), ctx = f.ctx(), memory = f.remember(ctx, '在海边捡到蓝石头').memory;
  f.remember(ctx, '论文提交前需要备份');
  assert.deepEqual(f.store.retrieve(ctx, { query: '海滩上的纪念品', mode: 'explicit' }), []);
  await rebuild(f, ctx);
  assert.deepEqual(ids(await f.store.retrieveAsync(ctx, { query: '海滩上的纪念品', mode: 'explicit' })), [memory.memory_id]);
  f.store.retrieval.adapter = createEmbeddingAdapter({ provider: 'synthetic', modelVersion: 'synthetic-v2', dimensions: 2,
    embed: async ({ texts }) => ({ vectors: texts.map(() => [1, 0]), usage: { prompt_tokens: 2 } }) });
  assert.deepEqual(await f.store.retrieveAsync(ctx, { query: '海岸的收藏', mode: 'explicit' }), []);
  await rebuild(f, ctx);
  assert.equal(vectorCount(f.store), 4);
  f.settings.vectorsEnabled = false;
  assert.deepEqual(await f.store.retrieveAsync(ctx, { query: '海岸的收藏', mode: 'explicit' }), []);
  assert.deepEqual(ids(await f.store.retrieveAsync(ctx, { query: '蓝石头', mode: 'explicit' })), [memory.memory_id]);
  assert.equal(vectorCount(f.store), 4, 'disable preserves versioned rows');
});

test('rebuilds are row bounded and resumable on disk', async t => {
  const f = fixture(t, { disk: true }), ctx = f.ctx();
  for (let i = 0; i < 5; i++) f.remember(ctx, `论文备份 ${i}`);
  const first = await f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
  assert.equal(first.processed, 2); assert.equal(first.status, 'pending'); assert.equal(vectorCount(f.store), 2);
  f.reopen();
  const reopened = f.ctx();
  assert.equal((await f.store.retrieval.rebuildBatch(reopened, { channel: 'vector' })).processed, 2);
  await rebuild(f, reopened);
  assert.equal(vectorCount(f.store), 5);
  assert.deepEqual(f.calls.filter(call => call.purpose === 'rebuild').map(call => call.texts.length), [2, 2, 1]);
  assert.equal(f.store.db.prepare('PRAGMA foreign_key_check').all().length, 0);
});

test('character budgets cap batches and overlapping or replaced leases cannot commit', async t => {
  let release;
  const f = fixture(t, { config: { batchSize: 64, maxBatchChars: 16000 }, embed: request => new Promise(resolve => {
    release = () => resolve({ vectors: request.texts.map(semantic), usage: { prompt_tokens: 3 } });
  }) });
  const ctx = f.ctx();
  for (let i = 0; i < 3; i++) f.remember(ctx, `论文${'合'.repeat(7999)}`);
  const first = f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
  assert.equal(f.calls[0].texts.length, 1);
  assert.equal((await f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' })).processed, 0);
  f.store.retrieval.requestRebuild(ctx, { channel: 'vector', restart: true });
  release(); assert.equal((await first).errorCode, 'STALE_LEASE'); assert.equal(vectorCount(f.store), 0);
  const second = f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
  release(); assert.equal((await second).processed, 1);
});

test('separate connections share rebuild leases and a replacement worker fences the older result', async t => {
  let release;
  const f = fixture(t, { disk: true, embed: request => new Promise(resolve => {
    release = () => resolve({ vectors: request.texts.map(semantic), usage: { prompt_tokens: 3 } });
  }) });
  const ctx = f.ctx(); f.remember(ctx, '论文备份');
  const other = new MemoryV2Store(f.options);
  try {
    const second = other.context(identity());
    const pending = f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
    assert.equal((await other.retrieval.rebuildBatch(second, { channel: 'vector' })).status, 'leased');
    assert.equal(f.calls.length, 1);
    other.retrieval.requestRebuild(second, { channel: 'vector', restart: true });
    release(); assert.equal((await pending).errorCode, 'STALE_LEASE');
    assert.equal(vectorCount(other), 0);
  } finally { other.close(); }
});

test('maintenance advances bounded rebuilds without an extraction model and refreshes metadata changes', async t => {
  const f = fixture(t), ctx = f.ctx();
  const saved = [];
  for (let i = 0; i < 5; i++) saved.push(f.remember(ctx, `论文备份 ${i}`));
  for (let i = 0; i < 3; i++) await f.store.retrieval.maintain({ botId: 'B1' });
  assert.equal(vectorCount(f.store), 5);
  const calls = f.calls.length;
  await f.store.retrieval.maintain({ botId: 'B1' }); assert.equal(f.calls.length, calls);
  const { memory, source } = saved[0];
  f.store.retrieval.setMetadata(ctx, { memoryId: memory.memory_id, expectedRevision: 1, ticket: f.store.ticket(ctx),
    tags: [{ type: 'topic', value: '稿件', sourceId: source.event_id }] });
  assert.equal(vectorCount(f.store), 4);
  for (let i = 0; i < 3; i++) await f.store.retrieval.maintain({ botId: 'B1' });
  assert.equal(vectorCount(f.store), 5);
  assert.equal(f.calls.length, calls + 3);
  assert.ok(f.store.retrieval.budget.status().workloads.find(row => row.tier === 'consolidate').buckets.every(row => row.embeddings > 0 && row.reserved === 0));
});

test('maintenance authorization is checked before dispatch and after embedding, with bounded failure retries', async t => {
  let release, allowed = false;
  const f = fixture(t, { embed: request => new Promise(resolve => {
    release = () => resolve({ vectors: request.texts.map(semantic), usage: { prompt_tokens: 3 } });
  }) });
  const ctx = f.ctx(); f.remember(ctx, '论文备份');
  await f.store.retrieval.maintain({ botId: 'B1', authorize: () => allowed });
  assert.equal(f.calls.length, 0);
  allowed = true;
  const pending = f.store.retrieval.maintain({ botId: 'B1', authorize: () => allowed });
  allowed = false; release(); await pending; assert.equal(vectorCount(f.store), 0);
  assert.equal(f.store.db.prepare('SELECT attempts FROM memory_rebuilds').get().attempts, 0);
  f.advance(30001); allowed = true;
  f.store.retrieval.adapter = createEmbeddingAdapter({ provider: 'synthetic', modelVersion: 'fails', dimensions: 3,
    embed: async () => { throw new Error('untrusted text'); } });
  for (let i = 0; i < 3; i++) { await f.store.retrieval.maintain({ botId: 'B1', authorize: () => allowed }); f.advance(30001); }
  const review = f.store.db.prepare("SELECT * FROM memory_rebuilds WHERE model_version=?").get(JSON.stringify(['synthetic', 'fails']));
  assert.equal(review.status, 'review'); assert.equal(review.attempts, 3);
  const before = f.store.retrieval.budget.status();
  await f.store.retrieval.maintain({ botId: 'B1', authorize: () => allowed });
  assert.deepEqual(f.store.retrieval.budget.status(), before);
});

test('group rebuild ownership keeps other members authorization and no-store policies independent', async t => {
  const f = fixture(t), a = f.ctx(identity('U1', 'group', 'A')), b = f.ctx(identity('U2', 'group', 'A'));
  const one = f.remember(a, '论文备份 MEMBER_ONE').memory;
  const two = f.remember(b, '论文备份 MEMBER_TWO').memory;
  let allowTwo = false;
  const authorize = ctx => ctx.actorId !== 'U2' || allowTwo;
  for (let i = 0; i < 3; i++) await f.store.retrieval.maintain({ botId: 'B1', authorize });
  assert.equal(vectorCount(f.store), 1);
  assert.ok(f.calls.every(call => call.actorId === 'U1' && call.texts.every(text => !text.includes('MEMBER_TWO'))));
  assert.deepEqual(f.store.db.prepare('SELECT actor_id FROM memory_rebuilds').all().map(row => row.actor_id), ['U1']);
  allowTwo = true;
  f.store.setNoStore(b, '*', true);
  await f.store.retrieval.maintain({ botId: 'B1', authorize });
  assert.equal(vectorCount(f.store), 1); assert.equal(f.calls.length, 1);
  f.store.setNoStore(b, '*', false);
  f.store.retrieval.requestRebuild(b, { channel: 'vector', restart: true });
  await f.store.retrieval.maintain({ botId: 'B1', authorize });
  assert.equal(vectorCount(f.store), 2);
  assert.deepEqual(new Set(f.store.db.prepare(`SELECT m.memory_id FROM memory_vectors v JOIN memory_search_documents d USING(search_id)
    JOIN memories m USING(memory_id)`).all().map(row => row.memory_id)), new Set([one.memory_id, two.memory_id]));
});

test('bounded maintenance rotates across scopes instead of draining one backlog first', async t => {
  const f = fixture(t, { config: { batchSize: 1 } }), first = f.ctx(), second = f.ctx(identity('U2'));
  for (let i = 0; i < 5; i++) f.remember(first, `论文备份 ${i}`);
  f.remember(second, '论文备份 second');
  for (let i = 0; i < 2; i++) await f.store.retrieval.maintain({ botId: 'B1' });
  assert.deepEqual(f.calls.map(call => call.scopeId), [first.scopeId, second.scopeId]);
  assert.equal(vectorCount(f.store), 2);
});

test('a reclaimed crash counts as an attempt and a third expired lease requires review', async t => {
  const f = fixture(t), ctx = f.ctx(); f.remember(ctx, '论文备份');
  f.store.retrieval.requestRebuild(ctx, { channel: 'vector' });
  f.store.db.prepare("UPDATE memory_rebuilds SET status='leased',attempts=3,lease_epoch=3,lease_until=?").run(BASE - 1);
  await f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
  assert.equal(f.calls.length, 0); assert.equal(vectorCount(f.store), 0);
  const job = f.store.db.prepare('SELECT * FROM memory_rebuilds').get();
  assert.equal(job.status, 'review'); assert.equal(job.error_code, 'ATTEMPTS_EXHAUSTED');
  f.store.retrieval.requestRebuild(ctx, { channel: 'vector', restart: true });
  assert.equal((await f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' })).processed, 1);
});

test('a tokenizer version change creates fresh bounded FTS work while keyword fallback remains available', async t => {
  const f = fixture(t, { config: { vectorsEnabled: false, batchSize: 1 } }), ctx = f.ctx();
  const memory = f.remember(ctx, '青杏渡小桥').memory; f.remember(ctx, '另一座桥');
  f.store.db.prepare("UPDATE memory_fts_partitions SET tokenizer_version='retired-tokenizer'").run();
  assert.deepEqual(ids(f.store.retrieve(ctx, { query: '青杏渡', mode: 'explicit' })), [memory.memory_id]);
  await f.store.retrieval.maintain({ botId: 'B1' });
  assert.equal(f.store.db.prepare('SELECT tokenizer_version FROM memory_fts_partitions').get().tokenizer_version, TOKENIZER_VERSION);
  assert.equal(f.store.db.prepare('SELECT cursor,status FROM memory_rebuilds').get().status, 'pending');
  await f.store.retrieval.maintain({ botId: 'B1' });
  assert.equal(f.store.db.prepare('SELECT status FROM memory_rebuilds').get().status, 'completed');
  assert.equal(f.calls.length, 0);
});

test('an unknown independent retrieval schema blocks opening before indexes are changed', async t => {
  const f = fixture(t, { disk: true }), ctx = f.ctx(); f.remember(ctx, '论文备份');
  const future = path.join(f.dir, 'future.sqlite');
  f.store.db.exec('DROP TABLE memory_retrieval_schema; CREATE TABLE memory_retrieval_schema(version INTEGER PRIMARY KEY); INSERT INTO memory_retrieval_schema VALUES(99)');
  await f.store.backup(future);
  assert.throws(() => new MemoryV2Store({ ...f.options, filename: future }), code('NEWER_RETRIEVAL_SCHEMA'));
});

test('source fingerprints, model changes and disable/re-enable fence in-flight embedding commits', async t => {
  let release;
  const f = fixture(t, { embed: request => new Promise(resolve => {
    release = () => resolve({ vectors: request.texts.map(semantic), usage: { prompt_tokens: 3 } });
  }) });
  const ctx = f.ctx(), { source } = f.remember(ctx, '论文备份');
  const pending = f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
  f.store.db.prepare('UPDATE raw_events SET content=? WHERE event_id=?').run('changed synthetic evidence', source.event_id);
  release(); assert.equal((await pending).errorCode, 'DELETED_SOURCE'); assert.equal(vectorCount(f.store), 0);
  f.advance(30001);
  const second = f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
  f.settings.vectorsEnabled = false; f.store.retrieval.synchronize();
  f.settings.vectorsEnabled = true; f.store.retrieval.synchronize();
  release(); assert.equal((await second).errorCode, 'STALE_INDEX_VERSION'); assert.equal(vectorCount(f.store), 0);
  f.advance(30001);
  const third = f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
  f.store.retrieval.adapter = createEmbeddingAdapter({ provider: 'synthetic', modelVersion: 'next', dimensions: 3,
    embed: async ({ texts }) => ({ vectors: texts.map(semantic), usage: { prompt_tokens: 3 } }) });
  release(); assert.equal((await third).errorCode, 'STALE_INDEX_VERSION'); assert.equal(vectorCount(f.store), 0);
});

test('embedding budget exhaustion, provider errors, timeout and FTS outage degrade to authorized lexical recall', async t => {
  const f = fixture(t, { budgetConfig: { dailyCaps: { recall: 0, consolidate: 0 } } }), ctx = f.ctx();
  const memory = f.remember(ctx, '论文提交前需要备份').memory;
  const paused = await f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
  assert.equal(paused.errorCode, 'BUDGET_EXHAUSTED'); assert.equal(f.calls.length, 0);
  assert.deepEqual(ids(await f.store.retrieveAsync(ctx, { query: '论文', mode: 'explicit' })), [memory.memory_id]);
  f.store.retrieval.budget = new MaintenanceBudget(f.store);
  f.store.retrieval.adapter = createEmbeddingAdapter({ provider: 'synthetic', modelVersion: 'offline', dimensions: 3,
    embed: async () => { throw new Error('PRIVATE_PROVIDER_ERROR'); } });
  f.store.retrieval.ftsAvailable = false;
  assert.deepEqual(ids(await f.store.retrieveAsync(ctx, { query: '论文', mode: 'explicit' })), [memory.memory_id]);
  assert.equal(f.store.retrieval.lastError, 'EMBEDDING_UNAVAILABLE');
  assert.ok(!JSON.stringify(f.store.retrieval.status()).includes('PRIVATE_PROVIDER_ERROR'));
  f.settings.timeoutMs = 10;
  f.store.retrieval.adapter = createEmbeddingAdapter({ provider: 'synthetic', modelVersion: 'hung', dimensions: 3,
    embed: () => new Promise(() => {}) });
  assert.deepEqual(ids(await f.store.retrieveAsync(ctx, { query: '论文', mode: 'explicit' })), [memory.memory_id]);
  assert.equal(f.store.retrieval.lastError, 'EMBEDDING_TIMEOUT');
  assert.ok(f.store.retrieval.budget.status().workloads.find(row => row.tier === 'recall').buckets.some(row => row.reserved > 0 && row.embeddings === 1));
});

test('late usage after an embedding timeout settles the attempt without filling the query cache', async t => {
  let release;
  const f = fixture(t, { config: { timeoutMs: 10 }, embed: request => new Promise(resolve => {
    release = () => resolve({ vectors: request.texts.map(semantic), usage: { prompt_tokens: 3 } });
  }) }), ctx = f.ctx();
  const memory = f.remember(ctx, '论文备份').memory;
  assert.deepEqual(ids(await f.store.retrieveAsync(ctx, { query: '论文', mode: 'explicit' })), [memory.memory_id]);
  const bucket = () => f.store.retrieval.budget.status().workloads.find(row => row.tier === 'recall').buckets[0];
  assert.equal(bucket().unsettled, 1); assert.equal(bucket().embeddings, 1); assert.ok(bucket().reserved > 0);
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(bucket().unsettled, 0); assert.equal(bucket().embeddings, 1); assert.equal(bucket().reserved, 0); assert.equal(bucket().input, 3);
  assert.equal(f.store.retrieval.status().queryCacheEntries, 0); assert.equal(vectorCount(f.store), 0);
});

test('query caches bind scope, actor, epoch and model; simulation has zero writes and zero calls', async t => {
  const f = fixture(t), ctx = f.ctx(), { memory, source } = f.remember(ctx, '海边捡到蓝石头');
  await rebuild(f, ctx);
  const query = { query: '海滩纪念品', mode: 'explicit' };
  await f.store.retrieveAsync(ctx, query); const calls = f.calls.length;
  await f.store.retrieveAsync(ctx, query); assert.equal(f.calls.length, calls);
  const before = f.store.db.prepare('SELECT total_changes() AS n').get().n;
  const status = f.store.retrieval.status();
  for (let i = 0; i < 3; i++) f.store.simulateRecall(ctx, query);
  assert.equal(f.calls.length, calls); assert.equal(f.store.db.prepare('SELECT total_changes() AS n').get().n, before);
  assert.deepEqual(f.store.retrieval.status(), status);
  assert.deepEqual(ids(f.store.simulateRecall(ctx, query).memories), [memory.memory_id], 'simulation can reuse a valid cached vector without changing it');
  f.store.retrieval.setMetadata(ctx, { memoryId: memory.memory_id, expectedRevision: 1, ticket: f.store.ticket(ctx),
    tags: [{ type: 'topic', value: '纪念品', sourceId: source.event_id }] });
  assert.equal(f.store.retrieval.status().queryCacheEntries, 0);
  await f.store.retrieveAsync(ctx, query); assert.equal(f.calls.length, calls + 1);
  await f.store.retrieveAsync(f.ctx(identity('U1', 'group', 'A')), query); assert.equal(f.calls.length, calls + 2);
  const a = f.ctx(identity('U1', 'group', 'B')), b = f.ctx(identity('U2', 'group', 'B'));
  await f.store.retrieveAsync(a, query); await f.store.retrieveAsync(b, query); assert.equal(f.calls.length, calls + 4);
  f.store.setMentionPolicy(ctx, memory.memory_id, 'no_disclosure', 1);
  assert.deepEqual(await f.store.retrieveAsync(ctx, query), []);
});

test('cluster RRF deduplicates fragments, caps independent support, and abstains on ambiguity and weak cues', t => {
  const f = fixture(t), ctx = f.ctx();
  const first = f.remember(ctx, '考试时带准考证', { clusterId: 'one' }).memory;
  f.remember(ctx, '论文提交前需要备份', { clusterId: first.memory_id });
  f.remember(ctx, '考试时带准考证', { clusterId: 'two' });
  for (let i = 0; i < 20; i++) f.remember(ctx, '考试时带准考证', { clusterId: 'one' });
  assert.equal(f.store.retrieve(ctx, { query: '考试', mode: 'explicit' }).length, 2);
  assert.deepEqual(f.store.retrieve(ctx, { query: '考试', mode: 'automatic' }), []);
  assert.deepEqual(f.store.retrieve(ctx, { query: '今天好累', mode: 'automatic' }), []);
  assert.deepEqual(f.store.retrieve(ctx, { query: '考试', mode: 'automatic', focus: 'distress' }), []);
  assert.equal(f.store.getMemory(ctx, first.memory_id).stability_days, 30);
});

test('delete during query or rebuild rejects old results and cannot refill cache/index', async t => {
  let release;
  const f = fixture(t, { embed: request => new Promise(resolve => { release = () => resolve({ vectors: request.texts.map(semantic), usage: { prompt_tokens: 3 } }); }) });
  const ctx = f.ctx(), { memory } = f.remember(ctx, '海边捡到蓝石头');
  const task = f.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
  assert.equal(typeof release, 'function');
  f.store.commitForget(ctx, f.store.planForget(ctx, memory.memory_id));
  release(); assert.equal((await task).errorCode, 'STALE_EPOCH'); assert.equal(vectorCount(f.store), 0);
  const second = f.remember(ctx, '海边新的蓝石头').memory;
  const recall = f.store.retrieveAsync(ctx, { query: '海滩纪念品', mode: 'explicit' });
  f.store.commitForget(ctx, f.store.planForget(ctx, second.memory_id));
  release(); await assert.rejects(recall, code('STALE_EPOCH'));
  assert.equal(f.store.retrieval.status().queryCacheEntries, 0);
  assert.ok(f.store.retrieval.budget.status().workloads.some(row => row.buckets.some(bucket => bucket.embeddings > 0 && bucket.reserved === 0)));
});

test('source removal fences derived candidates and synchronously removes every index channel', async t => {
  const f = fixture(t), ctx = f.ctx(), { memory, source } = f.remember(ctx, '海边捡到蓝石头');
  f.store.retrieval.setMetadata(ctx, { memoryId: memory.memory_id, expectedRevision: 1, ticket: f.store.ticket(ctx),
    aliases: [{ type: 'name', value: '蓝宝', sourceId: source.event_id }], tags: [{ type: 'topic', value: '纪念品', sourceId: source.event_id }] });
  await rebuild(f, ctx);
  f.store.db.prepare('DELETE FROM raw_events WHERE event_id=?').run(source.event_id);
  assert.equal(vectorCount(f.store), 0);
  for (const table of ['memory_aliases', 'memory_tags', 'memory_search_documents']) assert.equal(f.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  const partition = f.store.db.prepare('SELECT table_name FROM memory_fts_partitions').get().table_name;
  assert.equal(f.store.db.prepare(`SELECT count(*) AS n FROM ${partition}`).get().n, 0);
  for (const query of ['蓝石头', '蓝宝', '纪念品']) assert.deepEqual(await f.store.retrieveAsync(ctx, { query, mode: 'explicit' }), []);
});

test('optional vector and metadata index failures cannot block keyword fallback', async t => {
  const f = fixture(t), ctx = f.ctx(), memory = f.remember(ctx, '论文提交前备份').memory;
  await rebuild(f, ctx);
  f.store.db.exec('ALTER TABLE memory_vectors RENAME TO unavailable_vectors; ALTER TABLE memory_aliases RENAME TO unavailable_aliases; ALTER TABLE memory_tags RENAME TO unavailable_tags');
  assert.deepEqual(ids(await f.store.retrieveAsync(ctx, { query: '论文', mode: 'explicit' })), [memory.memory_id]);
  const trace = f.store.simulateRecall(ctx, { query: '论文', mode: 'explicit' }).trace;
  assert.ok(trace.degraded.includes('VECTOR_UNAVAILABLE'));
  assert.ok(trace.degraded.includes('ALIAS_UNAVAILABLE'));
  assert.ok(trace.degraded.includes('TAG_UNAVAILABLE'));
});

test('vector-only weak automatic association and low-weight tags are not sufficient cues', async t => {
  const f = fixture(t), ctx = f.ctx(), { memory, source } = f.remember(ctx, '海边捡到蓝石头');
  f.store.retrieval.setMetadata(ctx, { memoryId: memory.memory_id, expectedRevision: 1, ticket: f.store.ticket(ctx),
    tags: [{ type: 'topic', value: '海岸', weight: 0.3, sourceId: source.event_id }] });
  await rebuild(f, ctx);
  assert.deepEqual(await f.store.retrieveAsync(ctx, { query: '海滩的纪念品', mode: 'automatic' }), []);
  assert.deepEqual(f.store.retrieve(ctx, { query: '海岸', mode: 'automatic' }), []);
  assert.deepEqual(ids(await f.store.retrieveAsync(ctx, { query: '海滩的纪念品', mode: 'explicit' })), [memory.memory_id]);
});

test('restoring a pre-delete backup replays deletion before FTS, aliases, tags or vectors can return', async t => {
  const f = fixture(t, { disk: true }), ctx = f.ctx(), { memory, source } = f.remember(ctx, '海边捡到蓝石头 PRIVATE_MARKER');
  f.store.retrieval.setMetadata(ctx, { memoryId: memory.memory_id, expectedRevision: 1, ticket: f.store.ticket(ctx),
    aliases: [{ type: 'name', value: '蓝宝', sourceId: source.event_id }], tags: [{ type: 'topic', value: '纪念品', sourceId: source.event_id }] });
  await rebuild(f, ctx);
  const file = path.join(f.dir, 'pre-delete.sqlite'); await f.store.backup(file);
  const other = f.ctx(identity('U2')); f.remember(other, '独立海边记录');
  f.store.commitForget(ctx, f.store.planForget(ctx, memory.memory_id));
  const restored = new MemoryV2Store({ ...f.options, filename: file });
  try {
    const context = restored.context(identity());
    for (const query of ['蓝石头', '蓝宝', '纪念品']) assert.deepEqual(restored.simulateRecall(context, { query, mode: 'explicit' }).memories, []);
    assert.equal(vectorCount(restored), 0);
    for (const table of ['memory_aliases', 'memory_tags', 'memory_search_documents']) assert.equal(restored.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
    assert.equal((await restored.retrieval.rebuildBatch(context, { channel: 'vector' })).processed, 0);
  } finally { restored.close(); }
});

test('ordinary recall tool uses the adapter/budget once per turn and retains sender epoch fences', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-v2-recall-entry-'));
  let calls = 0;
  const config = { memoryV2: { enabled: true, retrieval: { vectorsEnabled: true } } };
  const memory = new MemoryV2({ dataDir: path.join(dir, 'data'), config: () => config,
    embeddingAdapter: createEmbeddingAdapter({ provider: 'synthetic', modelVersion: 'ordinary-v1', dimensions: 3,
      embed: async ({ texts }) => { calls++; return { vectors: texts.map(semantic), usage: { prompt_tokens: 3 } }; } }) });
  t.after(() => { memory.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const ctx = memory.context(identity());
  const source = memory.store.recordEvent(ctx, { platformId: 'one', content: '海边捡到蓝石头' });
  const saved = memory.store.reviseMemory(ctx, { sourceId: source.event_id, content: source.content });
  await memory.store.retrieval.rebuildBatch(ctx, { channel: 'vector' });
  const turn = memory.beginTurn(identity()), tool = memory.toolDefs(turn).find(tool => tool.name === 'recall_memory');
  const result = JSON.parse((await tool.execute({}, { query: '海滩纪念品' })).content);
  assert.deepEqual(result.memories.map(row => row.id), [saved.memory_id]); assert.equal(calls, 2);
  await assert.rejects(tool.execute({}, { query: '海滩纪念品' }), code('RECALL_LIMIT'));
  const forged = memory.toolDefs(memory.beginTurn(identity())).find(tool => tool.name === 'recall_memory');
  await assert.rejects(forged.execute({}, { query: '海滩', actorId: 'U2' }), code('INVALID_INPUT'));
  memory.store.setMentionPolicy(ctx, saved.memory_id, 'no_disclosure', 1);
  assert.throws(turn.guard, code('STALE_EPOCH'));
  config.memoryV2.enabled = false; memory.sync();
  assert.equal(vectorCount(memory.store), 1);
});

test('retrieval flags default vectors off and reject malformed configuration/adapters', () => {
  assert.deepEqual(normalizeMemoryV2Config({ enabled: true }), { enabled: true, graduated: false });
  assert.equal(normalizeMemoryV2Config({ retrieval: {} }).retrieval.vectorsEnabled, false);
  for (const retrieval of [{ vectorsEnabled: 'true' }, { batchSize: 0 }, { unknown: true }, { timeoutMs: 1 }]) assert.throws(() => normalizeMemoryV2Config({ retrieval }, { strict: true }));
  for (const dimensions of [0, 4097, NaN]) assert.throws(() => createEmbeddingAdapter({ modelVersion: 'bad', dimensions, embed: () => {} }), code('INVALID_EMBEDDING_ADAPTER'));
});
