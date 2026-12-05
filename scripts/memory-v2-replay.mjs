// Synthetic local replay only: no application config, live data, model transport,
// credentials or network. Synthetic embeddings test plumbing, NOT model quality.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { MemoryV2Store } from '../src/memory-v2/store.js';
import { createEmbeddingAdapter } from '../src/memory-v2/embeddings.js';
import { MaintenanceBudget } from '../src/memory-v2/maintenance-budget.js';
import { clusterKey } from '../src/memory-v2/rank.js';

const facts = ['论文提交前需要备份', '考试当天带准考证', '绘画时用群青做底色', '散步时在海边捡到蓝石头', '我们把那座小桥叫作青杏渡'];
const explicit = [['论文 备份', 0], ['考试 准考证', 1], ['群青', 2], ['蓝石头', 3], ['绘画 底色', 2], ['海边 蓝石头', 3],
  ['SQ', 4], ['阿青', 4], ['共同纪念', 3], ['海滩带回的纪念品', 3], ['稿件提交前存档', 0]];
const unrelated = ['今天好累', '晚安', '刚吃过饭', '窗外有风', '我到家了', '周末天气'];
const settings = { vectorsEnabled: false, batchSize: 16 };
const semantic = text => /(?:蓝石|海边|海滩|纪念品)/u.test(text) ? [1, 0, 0] : /(?:论文|稿件|备份|存档)/u.test(text) ? [0, 1, 0] : [0, 0, 1];
let adapterCalls = 0;
const adapter = createEmbeddingAdapter({ provider: 'synthetic', modelVersion: 'replay-v1', dimensions: 3,
  embed: async ({ texts }) => { adapterCalls++; return { vectors: texts.map(semantic), usage: { prompt_tokens: texts.length * 3 } }; } });
const store = new MemoryV2Store({ filename: ':memory:', now: () => 1900000000000,
  retrieval: { config: () => settings, embeddingAdapter: adapter } });
store.retrieval.budget = new MaintenanceBudget(store);
try {
  const identity = (kind, peerId, actorId = 'U', botId = 'B') => store.context({ botId, kind, peerId, actorId });
  const home = identity('private', 'U'), group = identity('group', 'A'), other = identity('private', 'V', 'V');
  let serial = 0;
  const seed = (ctx, content, clusterId = null) => {
    const source = store.recordEvent(ctx, { platformId: String(++serial), content, occurredAt: 1890000000000 + serial });
    return { source, memory: store.reviseMemory(ctx, { sourceId: source.event_id, content, clusterId }) };
  };
  const targets = facts.map((content, i) => seed(home, content, `event-${i}`));
  for (let i = 0; i < 2; i++) seed(home, `海边的蓝石头共同经历碎片 ${i}`, 'event-3');
  seed(home, '设计稿开始于十二月'); seed(home, '设计稿结束于十一月');
  for (const ctx of [group, other, identity('group', 'B'), identity('private', 'U', 'U', 'B2')]) {
    for (let i = 0; i < 8; i++) seed(ctx, `PRIVATE_DISTRACTOR 论文备份 海边蓝石头 ${i}`);
  }
  for (const [i, aliases, tags] of [[4, [{ type: 'acronym', value: 'SQ' }, { type: 'nickname', value: '阿青' }], []],
    [3, [], [{ type: 'topic', value: '共同纪念', weight: 1 }]]]) {
    const { memory, source } = targets[i];
    store.retrieval.setMetadata(home, { memoryId: memory.memory_id, expectedRevision: 1, ticket: store.ticket(home),
      aliases: aliases.map(alias => ({ ...alias, sourceId: source.event_id })), tags: tags.map(tag => ({ ...tag, sourceId: source.event_id })) });
  }
  const rows = [];
  for (const config of ['disabled', 'keyword', 'hybrid', 'hybrid-synthetic-vector']) {
    settings.vectorsEnabled = config === 'hybrid-synthetic-vector'; store.retrieval.synchronize();
    if (settings.vectorsEnabled) {
      let result;
      do { result = await store.retrieval.rebuildBatch(home, { channel: 'vector' }); assert.equal(result.errorCode, undefined); }
      while (result.status !== 'completed');
    }
    const elapsed = [], beforeCalls = adapterCalls;
    let hits = 0, falseInjections = 0, privacyLeaks = 0, ambiguousInjections = 0, duplicateClusters = 0;
    const retrieve = (query, mode) => config === 'disabled' ? [] : config === 'keyword'
      ? store.retrieve(home, { query, mode: 'current' }) : store.retrieveAsync(home, { query, mode });
    for (let pass = 0; pass < 25; pass++) {
      for (const [query, target] of [...explicit, ...unrelated.map(q => [q, null]), ['设计稿', -1]]) {
        const start = performance.now();
        const result = await retrieve(query, target === null || target === -1 ? 'automatic' : 'explicit');
        elapsed.push(performance.now() - start);
        if (!pass) {
          if (target >= 0 && target !== null && result[0] && clusterKey(result[0]) === clusterKey(targets[target].memory)) hits++;
          if (target === null && result.length) falseInjections++;
          if (target === -1 && result.length) ambiguousInjections++;
          privacyLeaks += result.filter(row => row.disclosure_scope !== home.scopeId || row.content.includes('PRIVATE_DISTRACTOR')).length;
          duplicateClusters += result.length - new Set(result.map(clusterKey)).size;
        }
      }
    }
    elapsed.sort((a, b) => a - b);
    const percentile = p => Number(elapsed[Math.ceil(elapsed.length * p) - 1].toFixed(3));
    rows.push({ config, top1ClusterHits: hits, explicitQueries: explicit.length, falseInjections, unrelatedQueries: unrelated.length,
      ambiguousInjections, ambiguousQueries: 1, privacyLeaks, duplicateClusters, samples: elapsed.length,
      queryEmbeddingAdapterCalls: adapterCalls - beforeCalls, p50Ms: percentile(0.5), p95Ms: percentile(0.95) });
  }
  const cachedCalls = adapterCalls;
  await store.retrieveAsync(home, { query: '海滩带回的纪念品', mode: 'explicit' });
  assert.equal(adapterCalls, cachedCalls);
  const beforeSimulation = store.db.prepare('SELECT total_changes() AS n').get().n;
  store.simulateRecall(home, { query: '海滩带回的纪念品', mode: 'explicit' });
  assert.equal(store.db.prepare('SELECT total_changes() AS n').get().n, beforeSimulation);
  store.pin(home, targets[3].memory.memory_id, { expectedRevision: 1 });
  await store.retrieveAsync(home, { query: '海滩带回的纪念品', mode: 'explicit' });
  assert.equal(adapterCalls, cachedCalls + 1);
  const beforeDeleteTicket = store.ticket(home);
  store.commitForget(home, store.planForget(home, targets[3].memory.memory_id));
  assert.throws(() => store.assertEpoch(home, beforeDeleteTicket), { code: 'STALE_EPOCH' });
  settings.ftsEnabled = false; settings.vectorsEnabled = false;
  assert.equal(store.retrieve(home, { query: '论文', mode: 'explicit' })[0].memory_id, targets[0].memory.memory_id);
  const probes = { cacheEpochInvalidation: true, readOnlySimulation: true, deletedReplyTicketBlocked: true,
    offlineKeywordFallback: true, externalModelCalls: 0 };
  console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch,
    sqlite: store.db.prepare('SELECT sqlite_version() AS version').get().version, tokenizer: store.retrieval.status().tokenizer,
    fixture: { targetClusters: 5, sameScopeFragments: 2, ambiguousClusters: 2, otherScopeDistractors: 32 },
    model: 'in-process-synthetic/replay-v1', externalModelCalls: 0, embeddingAdapterCalls: adapterCalls,
    latencyIncludes: 'local SQL, ranking and in-process adapter/cache; excludes provider network', rows, probes }, null, 2));
  assert.ok(rows.every(row => !row.privacyLeaks && !row.duplicateClusters && !row.falseInjections));
  assert.equal(rows[2].top1ClusterHits, explicit.length - 2); assert.equal(rows[2].ambiguousInjections, 0);
  assert.equal(rows[3].top1ClusterHits, explicit.length); assert.equal(rows[3].ambiguousInjections, 0);
} finally { store.close(); }
