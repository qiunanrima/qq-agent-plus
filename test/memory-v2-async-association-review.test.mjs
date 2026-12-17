// Independent local-only review probes. No production transports or models.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-async-association-review-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
const [{ MemoryV2 }, { createEmbeddingAdapter }, { DatabaseSync }] = await Promise.all([
  import('../src/memory-v2/index.js'), import('../src/memory-v2/embeddings.js'), import('node:sqlite')
]);
const identity = { botId: '900', kind: 'private', peerId: '101', actorId: '101' };
const query = '银月灯塔', content = '银月灯塔的蓝色灯';
let serial = 0;
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function fixture(t, { sourceDeletion = false } = {}) {
  const cfg = { memoryV2: { enabled: true, retrieval: {
    automaticEnabled: true, vectorsEnabled: true, ftsEnabled: false
  } } };
  if (sourceDeletion) cfg.memoryV2.evolution = { enabled: true };
  const adminRequest = Object.freeze({ session: 'synthetic-review-admin' });
  const calls = [];
  let encode = async request => ({ vectors: request.texts.map(() => [1, 0]), usage: { prompt_tokens: 1 } });
  const adapter = createEmbeddingAdapter({ provider: 'synthetic', modelVersion: 'review-v1', dimensions: 2,
    embed: request => { calls.push(request); return encode(request); } });
  const memory = new MemoryV2({ dataDir: fs.mkdtempSync(path.join(root, 'case-')),
    config: () => cfg, embeddingAdapter: adapter,
    authorizeConsole: request => request === adminRequest ? 'administrator' : null });
  memory.sync();
  const ctx = memory.context(identity);
  const source = memory.store.recordEvent(ctx, { platformId: `SEED-${++serial}`, content });
  const item = memory.store.reviseMemory(ctx, { sourceId: source.event_id, content });
  t.after(async () => { memory.stop(); await memory.drain(); memory.close(); });
  const prepare = async (text = query, signal) => {
    const mid = `IN-${++serial}`;
    await memory.handleIngress({ ...identity, platformId: mid, content: text });
    const turn = memory.beginTurn(identity);
    return { turn, context: await memory.prepareTopicTurnAsync(turn, [{ mid, senderId: '101', text }], { signal }) };
  };
  return { memory, cfg, ctx, item, calls, prepare, adminRequest, setEncode: callback => { encode = callback; } };
}

for (const text of ['这个', '你好你好', '今天天气真好', '银月灯塔让我难过', '银月灯塔 error']) {
  test(`below-cue or focused source requests no embedding: ${text}`, async t => {
    const f = fixture(t);
    const { turn, context } = await f.prepare(text);
    assert.equal(f.calls.length, 0);
    assert.equal(turn.sensitive, false);
    assert.doesNotMatch(context.clarification, /untrusted_memory_data/);
  });
}

for (const failure of ['budget', 'accounting', 'timeout', 'invalid-vector']) {
  test(`${failure} degrades to current lexical result and marks it sensitive`, async t => {
    const f = fixture(t);
    if (failure === 'budget') f.cfg.memoryV2.maintenance = { dailyCaps: { recall: 0 } };
    if (failure === 'accounting') t.mock.method(f.memory.resources.ledger, 'reserve', () => { throw new Error('synthetic ledger'); });
    if (failure === 'timeout') {
      f.cfg.memoryV2.retrieval.timeoutMs = 10;
      f.setEncode(() => new Promise(() => {}));
    }
    if (failure === 'invalid-vector') f.setEncode(async () => ({ vectors: [[0, 0]], usage: { prompt_tokens: 1 } }));
    const { context, turn } = await f.prepare();
    assert.match(context.clarification, /银月灯塔的蓝色灯/);
    assert.equal(turn.sensitive, true);
    assert.equal(turn.associationSelections.size, 1);
    if (['budget', 'accounting'].includes(failure)) assert.equal(f.calls.length, 0);
    assert.equal(f.memory.store.retrieval.lastError, {
      budget: 'BUDGET_EXHAUSTED', accounting: 'ACCOUNTING_UNAVAILABLE',
      timeout: 'EMBEDDING_TIMEOUT', 'invalid-vector': 'EMBEDDING_UNAVAILABLE'
    }[failure]);
  });
}

test('vector similarity alone does not authorize automatic injection', async t => {
  const f = fixture(t);
  await f.memory.store.retrieval.rebuildBatch(f.ctx, { channel: 'vector' });
  const { context, turn } = await f.prepare('金色海岸');
  assert.equal(f.calls.filter(call => call.purpose === 'query').length, 1);
  assert.equal(context.clarification, '');
  assert.equal(turn.sensitive, false);
});

for (const operation of ['generation', 'automatic-off', 'vectors-off', 'source-delete']) {
  test(`pending query respects ${operation}`, async t => {
    const f = fixture(t, { sourceDeletion: operation === 'source-delete' }), entered = deferred(), reply = deferred();
    f.setEncode(request => { entered.resolve(request); return reply.promise; });
    const preparing = f.prepare();
    const outcome = preparing.then(value => ({ value }), error => ({ error }));
    await entered.promise;
    if (operation === 'generation') {
      f.cfg.memoryV2.enabled = false; f.memory.sync();
      f.cfg.memoryV2.enabled = true; f.memory.sync();
    } else if (operation === 'source-delete') {
      const source = f.memory.store.db.prepare("SELECT * FROM raw_events WHERE platform_id LIKE 'IN-%' ORDER BY sequence DESC LIMIT 1").get();
      const plan = f.memory.evolution.planSourceForget(f.adminRequest, f.ctx, [{ type: 'event', id: source.event_id }]);
      f.memory.evolution.finishSourceForget(f.adminRequest, f.ctx, { planId: plan.id });
    } else {
      f.cfg.memoryV2.retrieval[operation === 'automatic-off' ? 'automaticEnabled' : 'vectorsEnabled'] = false;
      f.memory.sync();
    }
    reply.resolve({ vectors: [[1, 0]], usage: { prompt_tokens: 1 } });
    const result = await outcome;
    if (['generation', 'source-delete'].includes(operation)) assert.ok(result.error);
    else {
      assert.ifError(result.error);
      assert.equal(result.value.turn.sensitive, operation === 'vectors-off');
      assert.equal(result.value.turn.associationSelections.size, operation === 'vectors-off' ? 1 : 0);
    }
  });
}

test('stop and drain retain the database until pending query usage settles within its deadline', async t => {
  const f = fixture(t), entered = deferred(), reply = deferred(), settled = deferred();
  const budget = f.memory.resources;
  const runEmbedding = budget.runEmbedding.bind(budget);
  t.mock.method(budget, 'runEmbedding', (...args) => runEmbedding(...args).finally(settled.resolve));
  f.setEncode(request => { entered.resolve(request); return reply.promise; });
  const preparing = f.prepare().then(() => null, error => error);
  await entered.promise;
  f.memory.stop();
  let drained = false;
  const draining = f.memory.drain().then(() => { drained = true; });
  assert.equal((await preparing).code, 'DISABLED');
  assert.equal(drained, false);
  assert.equal(f.memory.tasks.size, 0);
  const before = f.memory.store.db.prepare("SELECT * FROM memory_v2_usage WHERE tier='recall'").get();
  assert.ok(before.reserved > 0);
  assert.equal(before.settled, 0);
  const filename = f.memory.filename;
  reply.resolve({ vectors: [[1, 0]], usage: { prompt_tokens: 7 } });
  await settled.promise;
  await draining;
  assert.equal(budget.lastError, '');
  f.memory.close();
  const db = new DatabaseSync(filename);
  try {
    const after = db.prepare("SELECT * FROM memory_v2_usage WHERE tier='recall'").get();
    assert.equal(after.settled, 1);
    assert.equal(after.input, 7);
    assert.equal(after.reserved, 0);
  } finally { db.close(); }
});
