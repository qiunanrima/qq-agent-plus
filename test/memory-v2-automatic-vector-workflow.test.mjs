import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-automatic-vector-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
const [{ MemoryV2 }, { createEmbeddingAdapter }, { Orchestrator }, { ChatStore }, { SessionRegistry },
  { DEFAULT_CONFIG, setRuntimeConfig }] = await Promise.all([
  import('../src/memory-v2/index.js'), import('../src/memory-v2/embeddings.js'),
  import('../src/core/orchestrator.js'), import('../src/core/store.js'), import('../src/core/sessions.js'),
  import('../src/core/config.js')
]);
const identity = { botId: '900', kind: 'private', peerId: '101', actorId: '101' };
const query = '银月灯塔';
const selected = '银月灯塔的蓝色灯';
const other = '银月灯塔的红色灯';
let serial = 0;

function fixture(t) {
  const cfg = structuredClone(DEFAULT_CONFIG), calls = [], requests = [], sent = [];
  cfg.runtime.mode = 'active'; cfg.runtime.paused = false; cfg.allow.private = ['101'];
  Object.assign(cfg.api, { baseUrl: 'https://automatic.invalid/v1', apiKey: 'synthetic', model: 'synthetic' });
  cfg.api.fallback.enabled = false;
  cfg.memoryV2 = { enabled: true, retrieval: { automaticEnabled: true, vectorsEnabled: true, ftsEnabled: false } };
  for (const key of ['sticker', 'pacing', 'humanize', 'proactive', 'plugins', 'groupGame']) cfg[key].enabled = false;
  cfg.conversation.replyGuardEnabled = false; cfg.send.typingIndicator = false;
  setRuntimeConfig(cfg);
  let encode = null;
  const adapter = createEmbeddingAdapter({ provider: 'synthetic', modelVersion: 'automatic-v1', dimensions: 2,
    embed: async request => {
      calls.push(request);
      if (encode) return encode(request);
      return { vectors: request.texts.map(text => text === other ? [0, 1] : [1, 0]),
        usage: { prompt_tokens: request.texts.length } };
    } });
  const sender = { async sendTextBatch(chatKey, parts, options = {}) {
    options.beforeSend?.();
    const result = parts.map(text => ({ text, messageId: `OUT-${++serial}` }));
    sent.push(...result); return { sent: result, failed: [] };
  } };
  const dataDir = fs.mkdtempSync(path.join(root, 'case-'));
  const memory = new MemoryV2({ dataDir, config: () => cfg, embeddingAdapter: adapter, sender }); memory.sync();
  const store = new ChatStore(0, { dataDir: path.join(dataDir, 'chat') }), sessions = new SessionRegistry();
  const runner = new Orchestrator({ store, sessions, memoryV2: memory, sender, stickers: {},
    onebot: { selfId: identity.botId, selfNickname: 'synthetic' } });
  t.after(async () => {
    await runner.abortAll(); memory.stop(); await memory.drain(); await sessions.drain();
    memory.close(); store.close(); setRuntimeConfig(structuredClone(DEFAULT_CONFIG));
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://automatic.invalid/v1/chat/completions');
    const body = JSON.parse(options.body); requests.push(body);
    const finish = body.messages.some(message => message.role === 'tool' && message.name === 'send_message');
    return Response.json({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{
      id: `CALL-${++serial}`, type: 'function', function: finish
        ? { name: 'finish', arguments: '{}' }
        : { name: 'send_message', arguments: JSON.stringify({ messages: ['SYNTHETIC_CONFIRMED_REPLY'] }) }
    }] } }], usage: { prompt_tokens: 80, completion_tokens: 10, total_tokens: 90 } });
  });
  const ctx = memory.context(identity);
  const seed = (text, target = ctx) => {
    const source = memory.store.recordEvent(target, { platformId: `SEED-${++serial}`, content: text });
    return memory.store.reviseMemory(target, { sourceId: source.event_id, content: text });
  };
  const ingress = async (text = query) => {
    const mid = `IN-${++serial}`;
    await memory.handleIngress({ ...identity, platformId: mid, content: text });
    return store.appendIncoming('private:101', { mid, text, senderId: '101' });
  };
  const prepare = async (text = query, signal) => {
    const entry = await ingress(text), turn = memory.beginTurn(identity);
    return { turn, context: await memory.prepareTopicTurnAsync(turn, [entry], { signal }) };
  };
  return { cfg, memory, ctx, seed, calls, requests, sent, runner, ingress, prepare,
    setEncode: callback => { encode = callback; } };
}

test('index, automatic query vector, ranking and actual generation payload form one workflow', async t => {
  const f = fixture(t);
  f.seed(selected); f.seed(other);
  const foreign = f.memory.context({ ...identity, botId: '901' });
  f.seed('银月灯塔的其他账号秘密', foreign);
  await f.memory.store.retrieval.rebuildBatch(f.ctx, { channel: 'vector' });
  assert.deepEqual(f.calls.flatMap(call => call.texts).sort(), [selected, other].sort());
  assert.equal(f.memory.store.retrieval.search(f.ctx, { query, mode: 'automatic' }).memories.length, 0,
    'lexical-only candidates are ambiguous, so merely calling the encoder cannot satisfy this test');
  await f.ingress(); await f.runner.wake('private:101', { manual: true });
  assert.deepEqual(f.calls.filter(call => call.purpose === 'query').map(call => call.texts), [[query]]);
  assert.ok(f.requests.length >= 2);
  const payload = f.requests[0].messages.map(message => message.content).join('\n');
  assert.match(payload, /"memories":\[\{"id":"[^"]+","content":"银月灯塔的蓝色灯"/);
  assert.doesNotMatch(payload, /其他账号秘密/);
  assert.equal(f.requests[0].store, false);
  assert.equal(f.sent.length, 1);
});

test('disabled vectors keep lexical association without invoking any encoder', async t => {
  const f = fixture(t); f.seed(selected);
  f.cfg.memoryV2.retrieval.vectorsEnabled = false;
  const { context } = await f.prepare();
  assert.match(context.clarification, /银月灯塔的蓝色灯/);
  assert.equal(f.calls.length, 0);
});

test('optional encoder failure uses current authorized lexical candidates instead of a previous vector result', async t => {
  const f = fixture(t); f.seed(selected); f.seed(other);
  await f.memory.store.retrieval.rebuildBatch(f.ctx, { channel: 'vector' });
  f.setEncode(async () => { throw new Error('SYNTHETIC_ENCODER_UNAVAILABLE'); });
  const { context, turn } = await f.prepare();
  assert.equal(context.clarification, ''); assert.equal(turn.sensitive, false);
  assert.equal(f.memory.store.retrieval.lastError, 'EMBEDDING_UNAVAILABLE');
  assert.equal(f.calls.filter(call => call.purpose === 'query').length, 1);
});

for (const operation of ['abort', 'disable', 'delete']) test(`query completion after ${operation} cannot inject or reach the model`, async t => {
  const f = fixture(t), item = f.seed(selected);
  const controller = new AbortController();
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  f.setEncode(async () => { entered(); return pending; });
  const preparing = f.prepare(query, controller.signal);
  await started;
  if (operation === 'abort') controller.abort(new Error('SYNTHETIC_ABORT'));
  else if (operation === 'disable') { f.cfg.memoryV2.enabled = false; f.memory.sync(); }
  else f.memory.store.commitForget(f.ctx, f.memory.store.planForget(f.ctx, item.memory_id));
  release({ vectors: [[1, 0]], usage: { prompt_tokens: 1 } });
  await assert.rejects(preparing);
  assert.equal(f.requests.length, 0); assert.equal(f.sent.length, 0);
});
