// Actual host/orchestrator/recall tool and authenticated HTTP routes. All model,
// embedding and QQ transports are deterministic in-process fixtures.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createEmbeddingAdapter } from '../src/memory-v2/embeddings.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-memory-retrieval-host-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const { DEFAULT_CONFIG, updateConfig } = await import('../src/core/config.js');
const { createApp } = await import('../src/console/app.js');
const token = 'synthetic-retrieval-admin';
const usage = { prompt_tokens: 20, completion_tokens: 3 };
const response = calls => Response.json({ model: 'synthetic-chat', usage, choices: [{ message: { content: null,
  tool_calls: calls.map(([name, args], i) => ({ id: `synthetic-${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })) } }] });

test('real host recall uses scoped embeddings, simulation stays read-only, and deletion blocks an in-flight reply', async t => {
  const localFetch = globalThis.fetch, embeddingCalls = [], deliveries = [], requests = [], logs = [];
  let app, serial = 100, round = 0, query = '海滩带回的纪念品', delay = null;
  const portServer = http.createServer();
  await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve));
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  const cfg = structuredClone(DEFAULT_CONFIG);
  Object.assign(cfg.server, { host: '127.0.0.1', port, token });
  cfg.runtime.mode = 'active'; cfg.runtime.paused = false;
  cfg.allow.private = ['10001']; cfg.allow.groups = ['1'];
  Object.assign(cfg.api, { baseUrl: 'https://retrieval.invalid/v1', apiKey: '', model: 'synthetic-chat', priceRemoteUrl: 'none' });
  cfg.memoryV2 = { enabled: true, retrieval: { vectorsEnabled: true } };
  for (const key of ['pacing', 'humanize', 'proactive', 'sticker', 'plugins', 'groupGame', 'autoUpdate']) cfg[key].enabled = false;
  cfg.conversation.replyGuardEnabled = false; cfg.conversation.mode = 'lifecycle'; cfg.send.typingIndicator = false;
  updateConfig(cfg);
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    assert.ok(String(url).startsWith('https://retrieval.invalid/'), 'Unexpected network forbidden');
    const body = JSON.parse(options.body); requests.push(body);
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE_FOREIGN_MARKER/);
    if (++round === 1) return response([['recall_memory', { query }]]);
    assert.match(JSON.stringify(body.messages), /SYNTHETIC_BLUE_STONE/);
    return response([['send_message', { messages: '合成回忆已核验' }], ['finish', { summary: 'Synthetic completion' }]]);
  });
  for (const method of ['log', 'warn', 'error', 'debug']) t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
  const adapter = createEmbeddingAdapter({ provider: 'synthetic', modelVersion: 'host-v1', dimensions: 2,
    embed: async request => {
      embeddingCalls.push(request);
      if (delay && request.purpose === 'query' && request.texts[0] === query) {
        delay.started.resolve(); await delay.result.promise;
      }
      return { vectors: request.texts.map(() => [1, 0]), usage: { prompt_tokens: 3 } };
    } });
  app = createApp({ log: (...args) => logs.push(args.join(' ')), memoryV2Adapters: { embeddingAdapter: adapter } });
  const recallAsync = app.memoryV2.recallAsync.bind(app.memoryV2);
  t.mock.method(app.memoryV2, 'recallAsync', async (turn, args) => {
    const result = await recallAsync(turn, args);
    assert.equal(turn.sensitive, true);
    const before = embeddingCalls.length;
    assert.throws(() => recallAsync(turn, args), error => error.code === 'RECALL_LIMIT');
    assert.equal(embeddingCalls.length, before, 'a second explicit recall must not request another embedding');
    return result;
  });
  t.after(async () => {
    await app.stop(); fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(root + '.memory-v2-deletions', { recursive: true, force: true });
    fs.rmSync(root + '.memory-v2-deletions-evolution', { recursive: true, force: true });
  });
  app.onebot.selfInfo = { user_id: 88888, nickname: 'Synthetic bot' };
  app.onebot.connect = async () => {};
  app.onebot.call = async action => {
    if (['get_group_list', 'get_friend_list'].includes(action)) return [];
    if (['get_group_info', 'get_group_member_info'].includes(action)) return {};
    throw new Error('Unexpected QQ action forbidden');
  };
  app.onebot.sendText = async (kind, id, text) => { deliveries.push({ kind, id, text }); return { message_id: ++serial }; };
  app.orchestrator.onIncoming = () => {};
  const origin = `http://127.0.0.1:${await app.start()}`;
  clearInterval(app.orchestrator.retryTimer); app.orchestrator.stopReminderLoop(); app.memoryV2.maintenance.stop();
  const request = async (route, body) => {
    const result = await localFetch(origin + '/api/memory-v2/' + route, { method: 'POST', headers: {
      connection: 'close', 'content-type': 'application/json', 'x-console-token': token }, body: JSON.stringify(body) });
    assert.equal(result.status, 200); return result.json();
  };
  const identity = { botId: '88888', kind: 'private', peerId: '10001', actorId: '10001' };
  const ctx = app.memoryV2.context(identity), foreign = app.memoryV2.context({ ...identity, kind: 'group', peerId: '1' });
  const seed = (context, content) => {
    const source = app.memoryV2.store.recordEvent(context, { platformId: String(++serial), content });
    return app.memoryV2.store.reviseMemory(context, { sourceId: source.event_id, content });
  };
  const saved = seed(ctx, '海边捡到蓝石头 SYNTHETIC_BLUE_STONE'); seed(foreign, 'PRIVATE_FOREIGN_MARKER 海边');
  await app.memoryV2.runMaintenance();
  const ingress = async text => app.onebot.onEvent({ post_type: 'message', message_type: 'private', user_id: 10001,
    sender: { user_id: 10001, nickname: 'Synthetic actor' }, message_id: ++serial,
    time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] });
  await ingress('请按线索回忆合成经历');
  await app.orchestrator.wake('private:10001');
  assert.equal(round, 2); assert.deepEqual(deliveries, [{ kind: 'private', id: '10001', text: '合成回忆已核验' }]);
  // Automatic association uses the verified incoming text; explicit recall uses
  // the tool query. Each may encode once, under the same recall budget.
  assert.deepEqual(embeddingCalls.filter(call => call.purpose === 'query').map(call => call.texts),
    [['请按线索回忆合成经历'], [query]]);
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /untrusted_memory_data|SYNTHETIC_BLUE_STONE/);
  assert.equal(requests[1].store, false, 'explicit recall makes the generation sensitive');
  const queryUsage = app.memoryV2.store.db.prepare("SELECT * FROM memory_v2_usage WHERE tier='recall' AND embeddings=1").all();
  assert.equal(queryUsage.length, 2);
  for (const row of queryUsage) {
    assert.equal(row.settled, 1); assert.equal(row.input, 3); assert.equal(row.reserved, 0);
    assert.equal(row.provider, 'synthetic'); assert.equal(row.model, 'host-v1');
  }
  const selected = { scopeId: ctx.scopeId, actorId: ctx.actorId };
  const beforeChanges = app.memoryV2.store.db.prepare('SELECT total_changes() AS n').get().n, beforeCalls = embeddingCalls.length;
  const simulation = await request('simulate', { ...selected, query, mode: 'explicit' });
  assert.equal(simulation.memories[0].memory_id, saved.memory_id); assert.equal(simulation.trace.channels.vector, 1);
  assert.equal(embeddingCalls.length, beforeCalls);
  assert.equal(app.memoryV2.store.db.prepare('SELECT total_changes() AS n').get().n, beforeChanges);
  query = '海岸上带回的藏品'; round = 0;
  delay = { started: Promise.withResolvers(), result: Promise.withResolvers() };
  await ingress('再回忆一次合成经历');
  const running = app.orchestrator.wake('private:10001'); await delay.started.promise;
  assert.equal(round, 1, 'deletion must interrupt explicit recall after the initial model request');
  assert.deepEqual(embeddingCalls.filter(call => call.purpose === 'query').map(call => call.texts),
    [['请按线索回忆合成经历'], ['海滩带回的纪念品'], ['再回忆一次合成经历'], [query]]);
  const target = { ...selected, memoryId: saved.memory_id, confirm: true };
  const plan = await request('forget/plan', target);
  await request('forget/commit', { ...target, epoch: plan.plan.epoch });
  delay.result.resolve(); await running;
  assert.equal(deliveries.length, 1); assert.equal(round, 1, 'stale recall cannot feed another generation');
  assert.equal(app.memoryV2.store.retrieval.status().queryCacheEntries, 0);
  assert.doesNotMatch(JSON.stringify(requests) + logs.join('\n'), /PRIVATE_FOREIGN_MARKER/);
});
