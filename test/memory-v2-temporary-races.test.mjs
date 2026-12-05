import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-v2-temporary-races-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const [{ MemoryV2 }, { ChatStore }, { SendQueue }, { DEFAULT_CONFIG, setRuntimeConfig }] = await Promise.all([
  import('../src/memory-v2/index.js'), import('../src/core/store.js'), import('../src/onebot/sender.js'), import('../src/core/config.js')
]);
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
const identity = { botId: '88888', kind: 'private', peerId: '10001', actorId: '10001' };
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
let serial = 0;

function fixture(t, { blockedModel = false, blockedQueue = false } = {}) {
  const dataDir = path.join(root, `fixture-${++serial}`);
  fs.mkdirSync(dataDir);
  const config = structuredClone(DEFAULT_CONFIG);
  config.memoryV2 = { enabled: true, graduated: false };
  config.runtime.mode = 'active'; config.allow.private = ['10001', '10002'];
  config.pacing.enabled = false; config.humanize.enabled = false; config.send.typingIndicator = false;
  setRuntimeConfig(config);
  const chat = new ChatStore(0, { dataDir });
  const state = { active: true, modelCalls: 0, now: 1900000000000 };
  const deliveries = [], started = deferred(), model = deferred(), queue = deferred();
  const onebot = { selfId: '88888', async sendText(kind, id, text) {
    deliveries.push({ botId: onebot.selfId, kind, id, text }); return { message_id: deliveries.length };
  } };
  const sender = new SendQueue({ onebot, store: chat });
  const send = sender.sendTextBatch.bind(sender);
  if (blockedQueue) sender.sendTextBatch = async (...args) => { started.resolve(); await queue.promise; return send(...args); };
  const signals = [];
  const memory = new MemoryV2({ dataDir, config: () => config, sender, now: () => state.now,
    maintenanceBotId: () => onebot.selfId,
    maintenanceAuthorize: ctx => state.active && ctx.botId === onebot.selfId,
    temporaryReply: async ({ signal }) => {
      state.modelCalls++; signals.push(signal); if (!blockedQueue) started.resolve();
      if (blockedModel) await model.promise;
      return 'TEMPORARY_REPLY_SECRET';
    } });
  memory.sync();
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected external request'); });
  t.after(() => { memory.close(); chat.close(); });
  const ingress = (content, extra = {}) => memory.handleIngress({ ...identity, platformId: 'SYNTHETIC_INPUT', content, ...extra });
  const assertNoBody = () => {
    assert.equal(memory.store.db.prepare('SELECT count(*) AS n FROM raw_events').get().n, 0);
    assert.equal(memory.store.db.prepare('SELECT count(*) AS n FROM memories').get().n, 0);
    assert.equal(chat.recent('private:10001', { limit: 100 }).length, 0);
    assert.equal(memory.store.db.prepare('SELECT count(*) AS n FROM ingress_receipts').get().n, 0);
  };
  return { memory, config, state, onebot, sender, deliveries, signals, started, model, queue, ingress, assertNoBody };
}

test('a disabled temporary turn cannot send under a replacement bot account', async t => {
  const f = fixture(t, { blockedModel: true });
  const pending = f.ingress('这条不要记：TEMPORARY_INPUT_SECRET');
  await f.started.promise;
  f.config.memoryV2.enabled = false; f.memory.sync(); f.onebot.selfId = '99999';
  f.model.resolve();
  assert.deepEqual(await pending, { handled: true });
  assert.deepEqual(f.deliveries, []);
  assert.equal(f.signals[0]?.aborted, true);
  f.assertNoBody();
});

test('live runtime revocation during temporary inference prevents both answer and error delivery', async t => {
  const f = fixture(t, { blockedModel: true });
  const pending = f.ingress('这条不要记：TEMPORARY_INPUT_SECRET');
  await f.started.promise; f.state.active = false; f.model.resolve();
  await pending;
  assert.deepEqual(f.deliveries, []); f.assertNoBody();
});

test('the real SendQueue checks the original identity after waiting in its queue', async t => {
  const f = fixture(t, { blockedQueue: true });
  const pending = f.ingress('这条不要记：TEMPORARY_INPUT_SECRET');
  await f.started.promise; f.onebot.selfId = '99999'; f.queue.resolve();
  await pending;
  assert.deepEqual(f.deliveries, []); f.assertNoBody();
});

test('persistent command acknowledgements also retain the original account while queued', async t => {
  const f = fixture(t, { blockedQueue: true });
  const pending = f.ingress('记住事实 drink=合成白水');
  await f.started.promise; f.onebot.selfId = '99999'; f.queue.resolve();
  await pending;
  assert.deepEqual(f.deliveries, []);
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM memories').get().n, 1,
    'the committed fact remains authoritative even when its acknowledgement cannot be delivered');
});

test('catch-up never generates or delivers ordinary no-store messages', async t => {
  const f = fixture(t);
  const ctx = f.memory.context(identity); f.memory.store.setNoStore(ctx);
  await f.ingress('NO_STORE_CATCHUP_SECRET', { executeCommands: false });
  await f.ingress('NO_STORE_CATCHUP_SECRET', { executeCommands: false });
  assert.equal(f.state.modelCalls, 0); assert.deepEqual(f.deliveries, []); f.assertNoBody();
});

test('temporary and ordinary no-store retries share scoped memory-only deduplication', async t => {
  const f = fixture(t, { blockedModel: true });
  const pending = f.ingress('这条不要记：TEMPORARY_INPUT_SECRET');
  await f.started.promise;
  await f.ingress('这条不要记：TEMPORARY_INPUT_SECRET');
  f.model.resolve(); await pending;
  await f.ingress('这条不要记：TEMPORARY_INPUT_SECRET');
  assert.equal(f.state.modelCalls, 1); assert.equal(f.deliveries.length, 1);
  await f.ingress('这条不要记：OTHER_SCOPE_SECRET', { peerId: '10002', actorId: '10002' });
  assert.equal(f.state.modelCalls, 2); assert.equal(f.deliveries.length, 2);
  const ctx = f.memory.context(identity); f.memory.store.setNoStore(ctx);
  await f.ingress('NO_STORE_BODY_SECRET', { platformId: 'NO_STORE_INPUT' });
  await f.ingress('NO_STORE_BODY_SECRET', { platformId: 'NO_STORE_INPUT' });
  assert.equal(f.state.modelCalls, 3); assert.equal(f.deliveries.length, 3); f.assertNoBody();
});

test('privacy changes and policy backend failure fence temporary output already being generated', async t => {
  for (const change of ['epoch', 'backend']) {
    await t.test(change, async t => {
      const f = fixture(t, { blockedModel: true });
      const pending = f.ingress('这条不要记：TEMPORARY_INPUT_SECRET');
      await f.started.promise;
      if (change === 'epoch') f.memory.store.setNoStore(f.memory.context(identity));
      else t.mock.method(f.memory.store, 'noStorePolicy', () => { throw new Error('synthetic unavailable'); });
      f.model.resolve(); await pending;
      assert.deepEqual(f.deliveries, []); f.assertNoBody();
    });
  }
});

test('unknown temporary delivery is not retried for a repeated event and dedup state is bounded and body-free', async t => {
  const f = fixture(t);
  let attempts = 0;
  t.mock.method(f.sender, 'sendTextBatch', async (_key, _parts, options) => {
    options.beforeSend(); attempts++; throw new Error('synthetic unknown delivery');
  });
  for (let i = 0; i < 2048; i++) f.memory.temporaryIngress.set(`SYNTHETIC_ID_${i}`, f.state.now + 60000);
  await f.ingress('这条不要记：TEMPORARY_INPUT_SECRET');
  await f.ingress('这条不要记：TEMPORARY_INPUT_SECRET');
  assert.equal(attempts, 1); assert.equal(f.state.modelCalls, 1);
  assert.equal(f.memory.temporaryIngress.size, 2048);
  assert.doesNotMatch(JSON.stringify([...f.memory.temporaryIngress]), /TEMPORARY_INPUT_SECRET|TEMPORARY_REPLY_SECRET/);
  f.assertNoBody();
});
