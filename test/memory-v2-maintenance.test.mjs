import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryV2Store } from '../src/memory-v2/store.js';
import { TopicRouter } from '../src/memory-v2/topics.js';
import { MaintenanceBudget, providerUsage, resourceBucket } from '../src/memory-v2/maintenance-budget.js';
import { MemoryMaintenance } from '../src/memory-v2/maintenance.js';
import { normalizeMaintenanceConfig } from '../src/memory-v2/maintenance-config.js';

const BASE = Date.parse('2026-12-05T00:00:00Z');
const identity = { botId: 'B1', kind: 'private', peerId: 'U1', actorId: 'U1' };
const response = (candidates = [], extra = {}) => ({ message: { content: JSON.stringify({ candidates }) },
  usage: { prompt_tokens: 30, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 20 } },
  model: 'reported-model', originBaseUrl: 'https://synthetic.invalid/v1', ...extra });
const candidate = (sources, extra = {}) => ({ sourceIds: sources.map(source => source.event_id),
  kind: 'semantic', content: 'Synthetic preference', factKey: 'preference.color', ...extra });

function fixture(t, config = {}) {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Network forbidden'); });
  let clock = BASE; let active = true; let authorized = true; let serial = 0;
  const store = new MemoryV2Store({ filename: ':memory:', now: () => clock });
  const ctx = store.context(identity);
  const settings = { retryBaseMs: 1, ...config };
  const budget = new MaintenanceBudget(store, { config: () => settings });
  const calls = []; let model = () => response();
  const worker = new MemoryMaintenance(store, { budget, config: () => settings,
    descriptor: () => ({ baseUrl: 'https://synthetic.invalid/v1', model: 'requested-model' }),
    authorize: () => authorized,
    guard: () => { if (!active) throw Object.assign(new Error('DISABLED'), { code: 'DISABLED' }); },
    complete: async request => { calls.push(request); return model(request); } });
  t.after(() => { worker.stop(); store.close(); });
  const event = (content = 'SYNTHETIC_SOURCE', extra = {}) => store.recordEvent(ctx,
    { platformId: `M${++serial}`, content, occurredAt: clock, ...extra });
  const queue = sources => store.enqueue(ctx, { batchKey: `batch:${++serial}`, sourceIds: sources.map(source => source.event_id) });
  return { store, ctx, budget, worker, calls, event, queue, settings,
    setModel: fn => { model = fn; }, advance: (ms = 100) => { clock += ms; },
    disable: () => { active = false; worker.stop(); }, enable: () => { active = true; },
    setAuthorized: value => { authorized = value; },
    tick: () => worker.tick({ botId: 'B1' }),
    job: id => store.db.prepare('SELECT * FROM async_jobs WHERE job_id=?').get(id) };
}

test('topic outbox is consumed once, commits a whole batch and advances only the successful watermark', async t => {
  const f = fixture(t); const router = new TopicRouter(f.store, { batchSize: 2 });
  const a = router.routeTurn(f.ctx, { platformId: 'A', content: '合成蓝色偏好', occurredAt: BASE });
  router.routeTurn(f.ctx, { platformId: 'B', content: '合成蓝色说明', occurredAt: BASE + 1 });
  const sources = f.store.db.prepare('SELECT * FROM raw_events ORDER BY sequence').all();
  f.setModel(() => response([candidate([sources[0]]), candidate([sources[1]], { factKey: 'preference.food', content: 'Synthetic food' })]));
  assert.equal((await f.tick()).processed, 1);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM memories').get().n, 2);
  assert.equal(f.store.db.prepare('SELECT watermark FROM topic_slot_state WHERE slot_id=?').get(a.slotId).watermark, sources[1].sequence);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM async_jobs WHERE type='consolidate' AND status='pending'").get().n, 1);
  f.setModel(() => response([]));
  await f.tick(); await f.tick();
  assert.equal(f.calls.length, 2);
  const workloads = f.budget.status().workloads;
  assert.equal(workloads.length, 6);
  for (const tier of ['extract', 'consolidate']) {
    const row = workloads.find(workload => workload.tier === tier).buckets[0];
    assert.deepEqual([row.input, row.cached, row.output, row.reserved, row.calls], [30, 20, 8, 0, 1]);
    assert.equal(row.model, 'reported-model'); assert.equal(row.provider, 'synthetic.invalid');
  }
});

test('malformed output is retried with bounded backoff, no partial candidates/watermark, then review', async t => {
  const f = fixture(t); const source = f.event(); const job = f.queue([source]);
  f.setModel(() => response([candidate([source]), candidate([source], { subjectId: 'forged' })]));
  for (let attempt = 1; attempt <= 3; attempt++) {
    await f.tick();
    assert.equal(f.job(job.job_id).retries, attempt);
    assert.equal(f.store.stats().memories, 0);
    await f.tick(); assert.equal(f.calls.length, attempt);
    f.advance();
  }
  assert.equal(f.job(job.job_id).status, 'review');
  await f.tick(); assert.equal(f.calls.length, 3);
  assert.match(JSON.stringify(f.worker.status()), /INVALID_CANDIDATE/);
});

test('exhausted extraction budget leaves durable work untouched and does not block deterministic accounting', async t => {
  const f = fixture(t, { dailyCaps: { extract: 0, direct: 0, recall: 0 } });
  const job = f.queue([f.event()]);
  await f.tick();
  assert.equal(f.calls.length, 0); assert.equal(f.job(job.job_id).retries, 0);
  assert.equal(f.job(job.job_id).status, 'pending');
  f.budget.operation('direct'); f.budget.operation('recall');
  assert.equal(f.budget.status().workloads.find(row => row.tier === 'direct').buckets[0].input, 0);
  f.settings.dailyCaps.extract = 50000; f.advance(); await f.tick();
  assert.equal(f.calls.length, 1); assert.equal(f.job(job.job_id).status, 'completed');
});

test('late source chronology and explicit corrections cannot be overwritten by old extraction', async t => {
  const f = fixture(t); const old = f.event('old'); const job = f.queue([old]);
  f.advance(); const fresh = f.event('new');
  f.store.reviseMemory(f.ctx, { sourceId: fresh.event_id, factKey: 'preference.color', content: 'NEW' });
  f.setModel(() => response([candidate([old], { content: 'OLD' })]));
  await f.tick();
  assert.equal(f.job(job.job_id).status, 'completed');
  assert.deepEqual(f.store.retrieve(f.ctx, { factKey: 'preference.color' }).map(row => row.content), ['NEW']);
  const late = f.event('arrived late', { occurredAt: BASE - 1 });
  const lateJob = f.queue([late]); f.setModel(() => response([candidate([late], { content: 'LATE_OLD' })]));
  await f.tick(); assert.equal(f.job(lateJob.job_id).status, 'completed');
  assert.deepEqual(f.store.retrieve(f.ctx, { factKey: 'preference.color' }).map(row => row.content), ['NEW']);
});

test('a correction during inference fences old output and remains authoritative after a retry', async t => {
  const f = fixture(t); const source = f.event('old original'); const job = f.queue([source]); let release;
  f.setModel(() => new Promise(resolve => { release = resolve; }));
  const running = f.tick(); f.advance();
  const correction = f.event('new correction');
  f.store.reviseMemory(f.ctx, { sourceId: correction.event_id, factKey: 'preference.color', content: 'CORRECTED' });
  release(response([candidate([source], { content: 'STALE' })])); await running;
  assert.equal(f.job(job.job_id).status, 'pending'); assert.equal(f.worker.lastError, 'STALE_EPOCH');
  f.advance(); f.setModel(() => response([candidate([source], { content: 'STALE' })])); await f.tick();
  assert.equal(f.job(job.job_id).status, 'completed');
  assert.deepEqual(f.store.retrieve(f.ctx, { factKey: 'preference.color' }).map(row => row.content), ['CORRECTED']);
});

test('deletion in flight cancels lineage jobs and rejects late results while still accounting provider usage', async t => {
  const f = fixture(t); const source = f.event('DELETE_SYNTHETIC');
  const memory = f.store.reviseMemory(f.ctx, { sourceId: source.event_id, content: 'DELETE_SYNTHETIC', factKey: 'seed' });
  const job = f.queue([source]); let release;
  f.setModel(() => new Promise(resolve => { release = resolve; }));
  const running = f.tick();
  assert.equal(typeof release, 'function');
  f.store.commitForget(f.ctx, f.store.planForget(f.ctx, memory.memory_id));
  release(response([candidate([source], { content: 'DELETE_SYNTHETIC' })]));
  await running;
  assert.equal(f.store.stats().memories, 0); assert.equal(f.job(job.job_id).status, 'canceled');
  assert.equal(f.job(job.job_id).source_ids, '[]');
  const row = f.budget.status().workloads.find(row => row.tier === 'extract').buckets[0];
  assert.deepEqual([row.input, row.output, row.reserved], [30, 8, 0]);
  assert.doesNotMatch(JSON.stringify(f.worker.status()), /DELETE_SYNTHETIC/);
});

test('disable in flight preserves pending jobs and data; re-enable revalidates rather than committing the old result', async t => {
  const f = fixture(t); const source = f.event(); const job = f.queue([source]); let release;
  f.setModel(() => new Promise(resolve => { release = resolve; }));
  const running = f.tick(); f.disable(); await running;
  assert.equal(f.job(job.job_id).status, 'pending');
  assert.equal(f.store.stats().memories, 0);
  release(response([candidate([source])]));
  await Promise.resolve(); await Promise.resolve();
  assert.equal(f.store.stats().memories, 0);
  f.enable(); f.advance(); f.setModel(() => response([candidate([source])]));
  await f.tick(); assert.equal(f.store.stats().memories, 1);
});

test('no-store set during extraction fences results and prevents retrying forbidden sources', async t => {
  const f = fixture(t); const source = f.event(); const job = f.queue([source]); let release;
  f.setModel(() => new Promise(resolve => { release = resolve; }));
  const running = f.tick(); f.store.setNoStore(f.ctx);
  release(response([candidate([source])])); await running;
  assert.equal(f.store.stats().memories, 0);
  f.advance(); await f.tick();
  assert.equal(f.job(job.job_id).status, 'canceled'); assert.equal(f.calls.length, 1);
});

test('restricted evidence cannot be copied into an unrestricted fact under a different key', async t => {
  for (const policy of ['no_proactive', 'no_disclosure']) {
    const f = fixture(t); const source = f.event();
    const memory = f.store.reviseMemory(f.ctx, { sourceId: source.event_id, factKey: 'protected', content: 'protected original' });
    const job = f.queue([source]);
    f.store.setMentionPolicy(f.ctx, memory.memory_id, policy, memory.revision);
    f.setModel(() => response([candidate([source], { factKey: 'different.key' })]));
    await f.tick();
    assert.equal(f.calls.length, 0); assert.equal(f.job(job.job_id).status, 'review');
    assert.equal(f.worker.lastError, 'RESTRICTED_SOURCE'); assert.equal(f.store.stats().memories, 1);
  }
});

test('a disclosure restriction added in flight rejects the result and prevents a fresh inference', async t => {
  const f = fixture(t); const source = f.event();
  const memory = f.store.reviseMemory(f.ctx, { sourceId: source.event_id, factKey: 'protected', content: 'protected original' });
  const job = f.queue([source]); let release;
  f.setModel(() => new Promise(resolve => { release = resolve; }));
  const running = f.tick();
  f.store.setMentionPolicy(f.ctx, memory.memory_id, 'no_disclosure', memory.revision);
  release(response([candidate([source], { factKey: 'different.key' })])); await running;
  f.advance(); await f.tick();
  assert.equal(f.calls.length, 1); assert.equal(f.store.stats().memories, 1);
  assert.equal(f.job(job.job_id).status, 'review');
});

test('live authorization gates dispatch and commit without deleting the queued sources', async t => {
  const f = fixture(t); const source = f.event(); const job = f.queue([source]);
  f.setAuthorized(false); await f.tick();
  assert.equal(f.calls.length, 0); assert.equal(f.job(job.job_id).retries, 0);
  assert.equal(f.worker.lastError, 'DENIED');
  let release; f.setAuthorized(true); f.advance();
  f.setModel(() => new Promise(resolve => { release = resolve; }));
  const running = f.tick(); f.setAuthorized(false);
  release(response([candidate([source])])); await running;
  assert.equal(f.calls.length, 1); assert.equal(f.store.stats().memories, 0);
  assert.equal(f.job(job.job_id).status, 'pending'); assert.equal(f.job(job.job_id).source_ids, job.source_ids);
  assert.ok(f.store.db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(source.event_id));
});

test('a reclaimed lease cannot commit an old worker result and crashed attempts reach review', async t => {
  const f = fixture(t, { maxAttempts: 2 }); const source = f.event(); const job = f.queue([source]); let release;
  f.setModel(() => new Promise(resolve => { release = resolve; }));
  const running = f.tick(); f.advance(60001);
  const replacement = f.store.claimJob(f.ctx, job.job_id);
  assert.ok(replacement); assert.ok(replacement.lease_epoch > f.job(job.job_id).lease_epoch - 1);
  release(response([candidate([source])])); await running;
  assert.equal(f.store.stats().memories, 0); assert.equal(f.job(job.job_id).status, 'leased');
  f.store.db.prepare('UPDATE async_jobs SET retries=2 WHERE job_id=?').run(job.job_id);
  f.advance(60001); await f.tick();
  assert.equal(f.job(job.job_id).status, 'review'); assert.equal(f.calls.length, 1);
});

test('sources outside the batch, assistant claims and sensitive candidate bodies never commit', async t => {
  const f = fixture(t, { maxAttempts: 1 });
  const a = f.event(); const b = f.event('assistant said it', { kind: 'assistant' });
  for (const [sources, result] of [
    [[a], candidate([b])], [[b], candidate([b])], [[a], candidate([a], { content: 'password=synthetic_secret' })]
  ]) {
    const job = f.queue(sources); f.setModel(() => response([result]));
    await f.tick(); assert.equal(f.job(job.job_id).status, 'review');
  }
  assert.equal(f.store.stats().memories, 0);
  assert.doesNotMatch(JSON.stringify(f.worker.status()), /synthetic_secret/);
});

test('same evidence deduplicates across jobs and consolidation uses original sources without summary chains', async t => {
  const f = fixture(t); const a = f.event(); const b = f.event('second original');
  const roots = [a, b]; f.queue(roots);
  f.setModel(() => response([candidate(roots, { kind: 'event', factKey: '', content: 'Synthetic shared event' })]));
  await f.tick(); f.queue(roots); await f.tick(); await f.tick();
  assert.equal(f.store.stats().memories, 1);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM memory_lineage WHERE child_type='memory' AND parent_type='event'").get().n, 2);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM memory_lineage WHERE child_type='memory' AND parent_type='memory'").get().n, 0);
  assert.equal(f.calls.length, 3);
  const consolidation = f.calls.find(call => call.tier === 'consolidate');
  assert.deepEqual(JSON.parse(consolidation.messages[1].content).sources.map(source => source.id), roots.map(source => source.event_id));
});

test('missing usage stays unknown/reserved and actual model aliases cannot reset the admission budget', async t => {
  const f = fixture(t, { dailyCaps: { extract: 1200 } });
  const request = { tier: 'extract', provider: 'synthetic', model: 'alias', messages: [], maxTokens: 128 };
  await f.budget.runModel(request, async () => response([], { usage: { prompt_tokens: 700, completion_tokens: 200 } }));
  await assert.rejects(f.budget.runModel(request, () => { throw new Error('must not call'); }), /BUDGET_EXHAUSTED/);
  const unknown = { ...request, tier: 'consolidate' };
  await f.budget.runModel(unknown, async () => response([], { usage: null }));
  const row = f.budget.status().workloads.find(workload => workload.tier === 'consolidate').buckets[0];
  assert.equal(row.unsettled, 1); assert.ok(row.reserved > 0); assert.equal(row.input, 0);
  await assert.rejects(f.budget.runModel({ ...unknown, tier: 'executor' }, async () => { throw new Error('PRIVATE_MARKER'); }), /PRIVATE_MARKER/);
  assert.doesNotMatch(JSON.stringify(f.budget.status()), /PRIVATE_MARKER/);
});

test('legacy ledger migration preserves outstanding reservations and their admission provenance', t => {
  const store = new MemoryV2Store({ filename: ':memory:' }); t.after(() => store.close());
  store.db.exec(`CREATE TABLE memory_v2_usage (id TEXT PRIMARY KEY,day TEXT NOT NULL,tier TEXT NOT NULL,
    provider TEXT NOT NULL,model TEXT NOT NULL,reserved INTEGER NOT NULL,settled INTEGER NOT NULL DEFAULT 0,
    input INTEGER NOT NULL DEFAULT 0,cached INTEGER NOT NULL DEFAULT 0,output INTEGER NOT NULL DEFAULT 0,
    embeddings INTEGER NOT NULL DEFAULT 0);
    INSERT INTO memory_v2_usage(id,day,tier,provider,model,reserved) VALUES('legacy','1970-01-01','extract','old','alias',70)`);
  const budget = new MaintenanceBudget(store, { now: () => 0 });
  new MaintenanceBudget(store, { now: () => 0 });
  const request = { tier: 'extract', provider: 'old', model: 'alias', tokens: 40, cap: 100, now: 0 };
  assert.equal(budget.ledger.reserve(request), null);
  assert.equal(budget.ledger.settle('legacy', { input: 12, cached: 10, output: 8, provider: 'actual', model: 'reported' }), true);
  assert.equal(budget.ledger.reserve({ ...request, tokens: 81 }), null);
  const row = budget.status().workloads.find(workload => workload.tier === 'extract').buckets[0];
  assert.deepEqual([row.provider, row.model, row.input, row.cached, row.output, row.unsettled], ['actual', 'reported', 12, 10, 8, 0]);
});

test('invalid or unavailable provider counts never become fabricated measured usage', () => {
  for (const usage of [null, {}, { prompt_tokens: '12', completion_tokens: 1 },
    { prompt_tokens: 12, completion_tokens: -1 }, { prompt_tokens: 12, completion_tokens: 1, cached_tokens: 13 },
    { prompt_tokens: 12.5, completion_tokens: 1 }]) assert.equal(providerUsage({ usage }), null);
  const usage = { prompt_tokens: 12, completion_tokens: 1 };
  assert.equal(providerUsage({ usage, raw: { usage_unavailable: true } }), null);
  assert.equal(providerUsage({ usage, usageUnavailable: true }), null);
  assert.deepEqual(providerUsage({ usage: { prompt_tokens: 0, completion_tokens: 0 } }), { input: 0, output: 0, cached: 0 });
  assert.deepEqual(providerUsage({ usage: { input: 12, cached: 8, output: 1 } }), { input: 12, output: 1, cached: 8 });
  assert.equal(providerUsage({ usage: { input: 0, output: 0 }, raw: { usageUnavailable: true } }), null);
  assert.equal(providerUsage({ usage: { input: 12, output: 1, cached: 13 } }), null);
});

test('CLI quotas belong upstream while historical and new unknown reservations stay intact', async t => {
  const f = fixture(t, { dailyCaps: { extract: 0, recall: 0 } });
  for (const [provider, originBaseUrl, model] of [
    ['antigravityCli', 'antigravity-cli://local', 'antigravity-default'],
    ['codexCli', 'codex-cli://local', 'codex-default']
  ]) {
    assert.deepEqual(resourceBucket({ provider, model: '' }), { provider, model });
    assert.deepEqual(resourceBucket({ originBaseUrl, model }), { provider, model });
    const historical = f.budget.ledger.reserve({ tier: 'extract', provider, model, tokens: 50000, cap: 50000, now: BASE });
    const request = { tier: 'extract', provider, model: '', maxTokens: 128, messages: [] };
    for (let attempt = 0; attempt < 4; attempt++) {
      await f.budget.runModel(request, async () => ({ originBaseUrl, model,
        usage: { input: 0, output: 0 }, raw: { usageUnavailable: true } }));
    }
    await f.budget.runModel(request, async () => ({ originBaseUrl, model, usage: { input: 12, output: 8 } }));
    const bucket = f.budget.status().workloads.find(row => row.tier === 'extract').buckets.find(row => row.provider === provider);
    assert.equal(bucket.model, model); assert.equal(bucket.calls, 6); assert.equal(bucket.unsettled, 5);
    assert.ok(bucket.reserved > 50000); assert.equal(bucket.input, 12); assert.equal(bucket.output, 8);
    assert.deepEqual({ ...f.store.db.prepare('SELECT reserved,settled FROM memory_v2_usage WHERE id=?').get(historical) }, { reserved: 50000, settled: 0 });
    await assert.rejects(f.budget.runEmbedding({ tier: 'recall', provider, model, texts: ['synthetic'] },
      () => { throw new Error('embedding cap must remain enforced, even for a CLI-named provider'); }), { code: 'BUDGET_EXHAUSTED' });
  }
  assert.deepEqual(f.budget.status().textBudgetAuthority, { antigravityCli: 'upstream', codexCli: 'upstream', default: 'local' });
  await assert.rejects(f.budget.runModel({ tier: 'extract', baseUrl: 'https://antigravityCli/v1', model: 'api' },
    () => { throw new Error('HTTP endpoint resembling a CLI must keep local admission'); }), { code: 'BUDGET_EXHAUSTED' });
  f.store.db.exec('DROP TABLE memory_v2_usage');
  await assert.rejects(f.budget.runModel({ tier: 'extract', provider: 'antigravityCli' },
    () => { throw new Error('upstream quota does not bypass durable accounting'); }), { code: 'ACCOUNTING_UNAVAILABLE' });
});

test('maintenance configuration fails closed and accepts bounded six-tier caps', () => {
  for (const config of [null, [], { leaseMs: 0 }, { maxAttempts: 99 }, { dailyCaps: { extract: -1 } },
    { dailyCaps: { unknown: 1 } }, { rawContent: 'not config' }, { toString: 1 },
    JSON.parse('{"__proto__":1}')]) assert.throws(() => normalizeMaintenanceConfig(config));
  assert.equal(normalizeMaintenanceConfig({ dailyCaps: { extract: 0 } }).dailyCaps.extract, 0);
});

test('hung models are bounded by the lease timeout; late usage settles without writing a timed-out result', async t => {
  const f = fixture(t, { leaseMs: 100 }); const source = f.event(); const job = f.queue([source]);
  let release; f.setModel(() => new Promise(resolve => { release = resolve; }));
  const running = f.tick();
  assert.equal(f.tick(), running, 'overlapping host ticks share one worker run');
  await running;
  assert.equal(f.job(job.job_id).status, 'pending'); assert.equal(f.job(job.job_id).retries, 1);
  assert.equal(f.worker.lastError, 'MODEL_TIMEOUT');
  release(response([candidate([source])])); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(f.store.stats().memories, 0);
  f.advance(); f.setModel(() => response([candidate([source])]));
  await f.tick(); assert.equal(f.store.stats().memories, 1);
});

test('oversized sources enter review without spinning or consuming model tokens', async t => {
  const f = fixture(t, { maxSourceChars: 256 }); const job = f.queue([f.event('S'.repeat(300))]);
  await f.tick(); f.advance(); await f.tick();
  assert.equal(f.calls.length, 0); assert.equal(f.job(job.job_id).status, 'review');
  assert.equal(f.job(job.job_id).retries, 0); assert.equal(f.worker.lastError, 'SOURCE_BUDGET');
});

test('group batches stay actor scoped and the watermark waits for every actor to complete', async t => {
  const f = fixture(t); const router = new TopicRouter(f.store, { batchSize: 2 });
  const group = f.store.context({ ...identity, kind: 'group', peerId: 'A' });
  const other = f.store.context({ ...group, actorId: 'U2' });
  const route = router.routeTurn(group, { platformId: 'GA', content: '合成共同主题 U1', occurredAt: BASE });
  router.routeTurn(other, { platformId: 'GB', content: '合成共同主题 U2', occurredAt: BASE + 1 });
  f.setModel(request => {
    const sources = JSON.parse(request.messages[1].content).sources;
    return response([{ sourceIds: [sources[0].id], kind: 'semantic', content: sources[0].content, factKey: 'group.preference' }]);
  });
  await f.tick();
  assert.equal(f.calls.length, 2);
  const memories = f.store.db.prepare('SELECT subject_id,content,disclosure_scope FROM memories ORDER BY subject_id').all();
  assert.deepEqual(memories.map(row => row.subject_id), ['U1', 'U2']);
  assert.match(memories[0].content, /U1/); assert.match(memories[1].content, /U2/);
  assert.ok(memories.every(row => row.disclosure_scope === group.scopeId));
  assert.equal(f.store.db.prepare('SELECT watermark FROM topic_slot_state WHERE slot_id=?').get(route.slotId).watermark, 2);
});

test('consolidation groups original event fragments, retains root lineage and does not strengthen stability', async t => {
  const f = fixture(t); const a = f.event('first original'); const b = f.event('second original'); f.queue([a, b]);
  f.setModel(() => response([candidate([a], { kind: 'event', factKey: '', content: 'first fragment' }),
    candidate([b], { kind: 'event', factKey: '', content: 'second fragment' })]));
  await f.tick();
  f.setModel(() => response([candidate([a, b], { kind: 'event', factKey: '', content: 'consolidated from originals' })]));
  await f.tick();
  const memories = f.store.db.prepare('SELECT cluster_id,stability_days FROM memories').all();
  assert.equal(memories.length, 3); assert.equal(new Set(memories.map(row => row.cluster_id)).size, 1);
  assert.ok(memories.every(row => row.stability_days === 30));
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM memory_lineage WHERE child_type='memory' AND parent_type='event'").get().n, 4);
});
