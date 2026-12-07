// Real loopback HTTP, synthetic vectors/identities only. No model or QQ service.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { test, after } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm2embed-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const { normalizeEmbeddingConfig, prepareEmbeddingPatch, embeddingEndpoint } = await import('../src/memory-v2/embedding-config.js');
const { createConfiguredEmbeddingResolver } = await import('../src/memory-v2/embedding-provider.js');
const { sanitizeConfigSecrets } = await import('../src/core/secret-keys.js');
const { DEFAULT_CONFIG, getConfig, updateConfig, reloadConfig } = await import('../src/core/config.js');
after(async () => {
  for (const dir of [root, root + '.memory-v2-deletions', root + '.memory-v2-deletions-evolution']) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

async function service(t) {
  const requests = []; let respond = (_req, res, body) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: [1, 0, 0] })).reverse(), usage: { prompt_tokens: 7 } }));
  };
  const server = http.createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text); requests.push({ path: req.url, method: req.method, auth: req.headers.authorization, body });
    respond(req, res, body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { requests, endpoint: `http://127.0.0.1:${server.address().port}/v1`, respond(fn) { respond = fn; } };
}
const settings = endpoint => ({ enabled: true, retrieval: { vectorsEnabled: true },
  embedding: { endpoint, model: 'synthetic-embedding', modelVersion: 'weights-v1', dimensions: 3, allowPrivate: true } });

test('embedding schema, masking, endpoint ownership and replacement fail closed', () => {
  assert.equal(embeddingEndpoint('http://localhost:8080/v1/'), 'http://localhost:8080/v1/embeddings');
  for (const patch of [{ dimensions: 4097 }, { dimensions: 1.5 }, { dimensions: '3' }, { allowPrivate: 1 },
    { sendDimensions: 'true' }, { apiKey: 'x\ny' }, { extraHeaders: {} }, { modelVersion: 'with spaces' },
    ...['file:///a', 'http://u:p@localhost/v1', 'https://example.invalid/?token=secret', 'http://localhost/#secret'].map(endpoint => ({ endpoint }))]) {
    assert.throws(() => normalizeEmbeddingConfig(patch), { code: 'INVALID_CONFIG' });
  }
  const body = { embedding: { endpoint: 'https://example.invalid/v1', apiKey: 'SYNTHETIC_SECRET', model: 'm', dimensions: 3 } };
  prepareEmbeddingPatch(body);
  const old = body.embedding;
  for (const apiKey of ['', '******', undefined]) {
    const same = { embedding: { apiKey, modelVersion: 'v2', hasApiKey: true } };
    prepareEmbeddingPatch(same, old); assert.equal(same.embedding.apiKey, old.apiKey);
  }
  const next = { embedding: { __replace__: { endpoint: 'https://other.invalid/v1', apiKeyEndpoint: old.endpoint, hasApiKey: true } } };
  prepareEmbeddingPatch(next, old); assert.equal(next.embedding.__replace__.apiKey, '');
  const cleared = { embedding: { clearApiKey: true } }; prepareEmbeddingPatch(cleared, old);
  assert.equal(cleared.embedding.apiKey, '');
  const safe = sanitizeConfigSecrets({ memoryV2: { embedding: old } });
  assert.equal(safe.memoryV2.embedding.hasApiKey, true);
  assert.doesNotMatch(JSON.stringify(safe), /SYNTHETIC_SECRET/);
});

test('OpenAI-compatible transport uses real local POST, optional key/dimensions and ordered finite vectors', async t => {
  const local = await service(t), config = { memoryV2: settings(local.endpoint) };
  const resolver = createConfiguredEmbeddingResolver(() => config);
  const adapter = resolver();
  assert.equal(resolver(), adapter);
  assert.deepEqual((await adapter.encode(['a', 'b'], {})).vectors, [[1, 0, 0], [1, 0, 0]]);
  assert.deepEqual(local.requests[0], { path: '/v1/embeddings', method: 'POST', auth: undefined,
    body: { model: 'synthetic-embedding', input: ['a', 'b'], encoding_format: 'float' } });
  Object.assign(config.memoryV2.embedding, { sendDimensions: true, apiKey: 'SYNTHETIC_KEY', apiKeyEndpoint: embeddingEndpoint(local.endpoint) });
  await resolver().encode(['c'], {});
  assert.equal(local.requests[1].auth, 'Bearer SYNTHETIC_KEY'); assert.equal(local.requests[1].body.dimensions, 3);
  const prior = resolver(); config.memoryV2.embedding.model = 'other';
  assert.notEqual(resolver().provider, prior.provider);
  config.memoryV2.embedding.modelVersion = 'weights-v2'; assert.notEqual(resolver().modelVersion, prior.modelVersion);
  local.respond((_req, res) => res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] })));
  await assert.rejects(resolver().encode(['bad'], {}), { code: 'INVALID_EMBEDDING' });
  local.respond((_req, res) => res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }, { index: 0, embedding: [1, 0, 0] }] })));
  await assert.rejects(resolver().encode(['a', 'b'], {}), { code: 'EMBEDDING_UNAVAILABLE' });
});

test('private network opt-in, disabled runtime, redirects, oversized bodies and HTTP errors do not leak or retry', async t => {
  const local = await service(t), config = { memoryV2: settings(local.endpoint) };
  const resolver = createConfiguredEmbeddingResolver(() => config);
  config.memoryV2.embedding.allowPrivate = false;
  await assert.rejects(resolver().encode(['x'], {}), { code: 'EMBEDDING_UNAVAILABLE' });
  assert.equal(local.requests.length, 0);
  config.memoryV2.embedding.allowPrivate = true; config.memoryV2.enabled = false;
  await assert.rejects(resolver().encode(['x'], {}), { code: 'EMBEDDING_UNAVAILABLE' });
  config.memoryV2.enabled = true; config.memoryV2.retrieval.vectorsEnabled = false;
  await assert.rejects(resolver().encode(['x'], {}), { code: 'EMBEDDING_UNAVAILABLE' });
  assert.equal(local.requests.length, 0); config.memoryV2.retrieval.vectorsEnabled = true;
  local.respond((_req, res) => { res.writeHead(307, { location: local.endpoint + '/stolen' }); res.end(); });
  await assert.rejects(resolver().encode(['x'], {}), { code: 'EMBEDDING_UNAVAILABLE' });
  assert.equal(local.requests.length, 1);
  local.respond((_req, res) => { res.writeHead(401); res.end('SYNTHETIC_SECRET_ERROR_BODY'); });
  await assert.rejects(resolver().encode(['x'], {}), error => error.code === 'EMBEDDING_UNAVAILABLE' && !/SECRET/.test(error.message));
  assert.equal(local.requests.length, 2);
  await assert.rejects(resolver().encode(['很'.repeat(16000), '很'.repeat(16000)], {}), { code: 'EMBEDDING_UNAVAILABLE' });
  assert.equal(local.requests.length, 2, '64KB transport cap rejects before network');
});

test('in-flight result is rejected after service configuration changes or cancellation', async t => {
  const local = await service(t), config = { memoryV2: settings(local.endpoint) }, resolver = createConfiguredEmbeddingResolver(() => config);
  let release, arrived;
  const ready = new Promise(resolve => { arrived = resolve; });
  local.respond((_req, res) => { release = () => res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] })); arrived(); });
  const pending = resolver().encode(['x'], {}); await ready;
  config.memoryV2.embedding.modelVersion = 'new'; release();
  await assert.rejects(pending, { code: 'EMBEDDING_UNAVAILABLE' });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(resolver().encode(['x'], { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(local.requests.length, 1);
  await assert.rejects(resolver().encode(['timeout'], { signal: AbortSignal.timeout(40) }), { code: 'EMBEDDING_UNAVAILABLE' });
  assert.equal(local.requests.length, 2, 'in-flight HTTP timeout aborts without retry');
});

test('production console wiring persists masked settings and performs budgeted rebuild/query against loopback service', async t => {
  const local = await service(t), { createApp } = await import('../src/console/app.js');
  const cfg = structuredClone(DEFAULT_CONFIG), token = 'synthetic-embedding-console';
  const portProbe = http.createServer();
  await new Promise(resolve => portProbe.listen(0, '127.0.0.1', resolve));
  const availablePort = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));
  Object.assign(cfg.server, { host: '127.0.0.1', port: availablePort, token });
  cfg.runtime.mode = 'observe'; cfg.api.priceRemoteUrl = 'none'; cfg.api.apiKey = ''; cfg.api.baseUrl = '';
  for (const name of ['plugins', 'proactive', 'groupGame', 'autoUpdate', 'dailyMoments', 'qzoneInteractions', 'groupDigest', 'adminBriefing', 'antigravityCli', 'codexCli']) {
    if (cfg[name]) cfg[name].enabled = false;
  }
  cfg.memoryV2 = { enabled: false, graduated: false }; updateConfig(cfg);
  const app = createApp({ log: () => {} });
  app.onebot.selfInfo = { user_id: 88888 }; app.onebot.connect = async () => {};
  app.onebot.call = async action => { if (['get_friend_list', 'get_group_list'].includes(action)) return []; throw new Error('Synthetic QQ disabled'); };
  app.onebot.sendText = async () => { throw new Error('Synthetic sends disabled'); };
  const port = await app.start();
  t.after(async () => { await app.stop(); });
  const request = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, { method,
      headers: { 'content-type': 'application/json', 'x-console-token': token }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const patch = async body => {
    const response = await request('POST', '/api/config', { memoryV2: body }); assert.equal(response.status, 200, JSON.stringify(response.body)); return response.body;
  };
  const initial = await request('GET', '/api/memory-v2/status');
  assert.equal(initial.body.embeddingService.state, 'unconfigured');
  assert.equal(fs.existsSync(path.join(root, 'memory-v2')), false);
  await patch({ embedding: { ...settings(local.endpoint).embedding, apiKey: 'SYNTHETIC_SAVED_KEY' }, retrieval: { vectorsEnabled: true } });
  assert.equal(local.requests.length, 0, 'disabled save does not probe a provider');
  assert.equal((await request('GET', '/api/memory-v2/status')).body.embeddingService.state, 'disabled');
  const persisted = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
  assert.equal(persisted.memoryV2.embedding.apiKey, 'SYNTHETIC_SAVED_KEY');
  reloadConfig(); assert.equal(getConfig().memoryV2.embedding.apiKey, 'SYNTHETIC_SAVED_KEY');
  // A fresh process reads the exact saved bytes in its own temporary directory;
  // startup migrations must not contend with the running console's config file.
  const restartDir = fs.mkdtempSync(path.join(root, 'restart-'));
  fs.copyFileSync(path.join(root, 'config.json'), path.join(restartDir, 'config.json'));
  const restarted = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    const { getConfig } = await import(${JSON.stringify(new URL('../src/core/config.js', import.meta.url).href)});
    const config = getConfig().memoryV2;
    assert.equal(config.enabled, false);
    assert.equal(config.retrieval.vectorsEnabled, true);
    assert.equal(config.embedding.apiKey, 'SYNTHETIC_SAVED_KEY');
    assert.equal(config.embedding.apiKeyEndpoint, config.embedding.endpoint);
    assert.equal(config.embedding.dimensions, 3);
    console.log('EMBEDDING_RESTART_OK');
  `], { encoding: 'utf8', env: { ...process.env, QQ_AGENT_DATA_DIR: restartDir } });
  assert.match(restarted, /EMBEDDING_RESTART_OK/);
  const safe = await request('GET', '/api/config'); assert.equal(safe.body.memoryV2.embedding.hasApiKey, true);
  assert.doesNotMatch(JSON.stringify(await request('GET', '/api/memory-v2/status')), /SYNTHETIC_SAVED_KEY|apiKeyEndpoint/);
  await patch({ embedding: { apiKey: '', dimensions: 3 } });
  assert.equal(getConfig().memoryV2.embedding.apiKey, 'SYNTHETIC_SAVED_KEY');
  await patch({ enabled: true }); app.memoryV2.sync(); app.memoryV2.maintenance.stop();
  const ctx = app.memoryV2.context({ botId: '88888', kind: 'private', peerId: '10001', actorId: '10001' });
  const source = app.memoryV2.store.recordEvent(ctx, { platformId: 'S1', content: '合成蓝石纪念品', occurredAt: Date.now() });
  const saved = app.memoryV2.store.reviseMemory(ctx, { sourceId: source.event_id, content: source.content });
  const retrieval = app.memoryV2.store.retrieval;
  const result = await retrieval.rebuildBatch(ctx, { channel: 'vector' }); assert.equal(result.processed, 1);
  assert.equal(app.memoryV2.store.db.prepare('SELECT count(*) AS n FROM memory_vectors').get().n, 1);
  const query = '岸滩珍藏';
  const beforeQuery = await request('POST', '/api/memory-v2/simulate', { scopeId: ctx.scopeId, actorId: ctx.actorId, query, mode: 'explicit' });
  assert.deepEqual(beforeQuery.body.memories, [], 'no lexical overlap and no cached vector');
  assert.equal(local.requests.length, 1, 'console simulation does not encode');
  const turn = app.memoryV2.beginTurn({ botId: '88888', kind: 'private', peerId: '10001', actorId: '10001' });
  const tool = app.memoryV2.toolDefs(turn).find(item => item.name === 'recall_memory');
  const recalled = JSON.parse((await tool.execute({}, { query })).content);
  assert.deepEqual(recalled.memories.map(row => row.id), [saved.memory_id]);
  assert.equal(recalled.memories[0].content, '合成蓝石纪念品');
  await assert.rejects(tool.execute({}, { query }), { code: 'RECALL_LIMIT' });
  assert.equal(local.requests.length, 2); assert.equal(local.requests[0].auth, 'Bearer SYNTHETIC_SAVED_KEY');
  assert.deepEqual(local.requests[1].body.input, [query]);
  const afterQuery = await request('POST', '/api/memory-v2/simulate', { scopeId: ctx.scopeId, actorId: ctx.actorId, query, mode: 'explicit' });
  assert.equal(afterQuery.body.trace.channels.vector, 1);
  assert.equal(afterQuery.body.memories[0].memory_id, saved.memory_id);
  assert.equal(local.requests.length, 2, 'console uses the valid query cache without another request');
  const status = (await request('GET', '/api/memory-v2/status')).body;
  assert.equal(status.retrieval.vectors, true); assert.equal(status.retrieval.errorCode, '');
  assert.ok(status.resources.workloads.some(row => row.buckets.some(bucket => bucket.embeddings > 0)));
  await patch({ embedding: { endpoint: local.endpoint + '/other' } });
  assert.equal(getConfig().memoryV2.embedding.apiKey, '');
  assert.equal(app.memoryV2.store.retrieval.simulate(ctx, { query, mode: 'explicit' }).trace.channels.vector, 0);
  local.respond((_req, res) => { res.writeHead(401); res.end('SYNTHETIC_PROVIDER_SECRET'); });
  const degraded = await retrieval.retrieve(ctx, { query: '合成蓝石', mode: 'explicit' });
  assert.equal(degraded[0].memory_id, saved.memory_id, 'failed provider retains authorized lexical recall');
  assert.equal(local.requests.at(-1).auth, undefined, 'new endpoint never receives previous key');
  const failedStatus = await request('GET', '/api/memory-v2/status');
  assert.equal(failedStatus.body.embeddingService.state, 'unavailable');
  assert.doesNotMatch(JSON.stringify(failedStatus), /SYNTHETIC_PROVIDER_SECRET|SYNTHETIC_SAVED_KEY/);
  await patch({ embedding: { clearApiKey: true }, enabled: false });
  await assert.rejects(retrieval.retrieve(ctx, { query: '关闭后查询', mode: 'explicit' }), { code: 'DISABLED' });
  assert.equal(local.requests.length, 3);
  const before = fs.readFileSync(path.join(root, 'config.json'), 'utf8');
  const invalid = await request('POST', '/api/config', { memoryV2: { embedding: { endpoint: 'http://localhost/?key=secret' } } });
  assert.equal(invalid.status, 400); assert.equal(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), before);
  const auditDir = path.join(root, 'audit-log');
  const audits = fs.readdirSync(auditDir).filter(name => name.endsWith('.jsonl')).map(name => fs.readFileSync(path.join(auditDir, name), 'utf8')).join('\n');
  assert.match(audits, /config.update/);
  assert.doesNotMatch(audits, /SYNTHETIC_SAVED_KEY|SYNTHETIC_PROVIDER_SECRET/);
});
