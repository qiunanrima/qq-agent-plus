import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-memory-v2-conversation-host-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
after(() => fs.rmSync(root, { recursive: true, force: true }));

const [{ MemoryV2 }, { ChatStore }, { Orchestrator }, { SessionRegistry }, config] = await Promise.all([
  import('../src/memory-v2/index.js'), import('../src/core/store.js'), import('../src/core/orchestrator.js'),
  import('../src/core/sessions.js'), import('../src/core/config.js')
]);
const { DEFAULT_CONFIG, setRuntimeConfig } = config;
const GROUP = { botId: 'B1', kind: 'group', peerId: 'A', actorId: 'U1' };
const PRIVATE = { botId: 'B1', kind: 'private', peerId: 'U1', actorId: 'U1' };
let fixtureId = 0;
let fetchHandler;

beforeEach(t => {
  fetchHandler = async () => { throw new Error('Unexpected network'); };
  t.mock.method(globalThis, 'fetch', (...args) => fetchHandler(...args));
});

function fixture(t, { temporaryReply = async () => '临时合成回复' } = {}) {
  const dataDir = path.join(root, `case-${++fixtureId}`);
  fs.mkdirSync(dataDir);
  const config = { memoryV2: { enabled: true, graduated: false }, reminders: { enabled: true } };
  const sent = [];
  const sender = { async sendTextBatch(chatKey, parts, options = {}) {
    options.beforeSend?.();
    const result = { sent: parts.map(text => ({ text, messageId: `OUT${sent.length + 1}` })), failed: [] };
    sent.push({ chatKey, parts, privateContext: options.privateContext });
    return result;
  } };
  const memory = new MemoryV2({ dataDir, config: () => config, sender, temporaryReply,
    authorize: () => false, now: () => Date.parse('2026-12-05T00:00:00Z') });
  memory.sync();
  t.after(() => memory.close());
  let incomingId = 0;
  const ingress = (identity, content, extra = {}) => memory.handleIngress({ ...identity,
    platformId: `IN${++incomingId}`, content, occurredAt: Date.parse('2026-12-05T00:00:00Z'), ...extra });
  return { dataDir, config, memory, sender, sent, ingress };
}

test('temporary inference uses the host model path but leaves no message, history, memory or reply archive', async t => {
  const temporaryIdentity = { ...PRIVATE, peerId: '101', actorId: '101' };
  let runner;
  const f = fixture(t, { temporaryReply: args => runner.temporaryReply(args) });
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime.mode = 'active'; cfg.allow.private = ['101']; cfg.api.provider = 'openai';
  cfg.api.baseUrl = 'https://model.invalid/v1'; cfg.api.apiKey = 'synthetic-key'; cfg.api.model = 'synthetic-model';
  cfg.memoryV2 = { enabled: true, graduated: false };
  setRuntimeConfig(cfg);
  const chatStore = new ChatStore(0, { dataDir: path.join(f.dataDir, 'chat') });
  const sessions = new SessionRegistry();
  t.mock.method(sessions, 'update', () => {});
  runner = new Orchestrator({ store: chatStore, sessions, memoryV2: f.memory,
    sender: f.sender, stickers: {}, onebot: { selfId: 'B1', selfNickname: 'synthetic' } });
  t.after(async () => { await runner.abortAll(); chatStore.close(); });
  const requests = [];
  fetchHandler = async (_url, options) => {
    const request = JSON.parse(options.body); requests.push(request);
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'TEMPORARY_SYNTHETIC_REPLY' } }],
      usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } });
  };
  const result = await f.ingress(temporaryIdentity, '这条不要记：TEMPORARY_UNIQUE_INPUT');
  assert.deepEqual(result, { handled: true });
  assert.equal(requests.length, 1);
  assert.match(JSON.stringify(requests[0].messages), /TEMPORARY_UNIQUE_INPUT/);
  assert.equal(f.sent[0].parts[0], 'TEMPORARY_SYNTHETIC_REPLY');
  assert.equal(f.sent[0].privateContext, true);

  await f.ingress(temporaryIdentity, '以后都不要记任何内容');
  await f.ingress(temporaryIdentity, 'NO_STORE_UNIQUE_INPUT');
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].messages), /NO_STORE_UNIQUE_INPUT/);
  assert.equal(f.sent.at(-1).parts[0], 'TEMPORARY_SYNTHETIC_REPLY');
  assert.equal(f.sent.at(-1).privateContext, true);
  assert.equal(chatStore.recent('private:101', { limit: 20 }).length, 0);
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM raw_events').get().n, 0);
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM memories').get().n, 0);
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM ingress_receipts').get().n, 1,
    'only the explicit persistent no-store policy command has a receipt');
  for (const table of ['topic_slots', 'async_jobs']) {
    assert.equal(f.memory.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  }
  assert.doesNotMatch(JSON.stringify(f.memory.store.db.prepare('SELECT * FROM raw_events').all()), /TEMPORARY_UNIQUE_INPUT/);
});

test('generic fact corrections and retractions keep versions/evidence and stale extraction cannot restore old values', async t => {
  const f = fixture(t);
  await f.ingress(PRIVATE, '记住事实 drink=奶茶');
  const ctx = f.memory.context(PRIVATE);
  const first = f.memory.store.retrieve(ctx, { factKey: 'drink', subjectId: 'U1', mode: 'history' })[0];
  assert.equal(first.revision, 1);
  assert.equal(f.memory.sources(ctx, first.memory_id)[0].content, '记住事实 drink=奶茶');

  const staleSource = f.memory.store.recordEvent(ctx, { platformId: 'OLD_JOB', content: '旧抽取候选' });
  const job = f.memory.store.enqueue(ctx, { batchKey: 'old-fact-extraction', sourceIds: [staleSource.event_id] });
  const lease = f.memory.store.claimJob(ctx, job.job_id);
  await f.ingress(PRIVATE, '更正事实 drink=咖啡');
  const corrected = f.memory.store.retrieve(ctx, { factKey: 'drink', subjectId: 'U1', mode: 'current' })[0];
  assert.equal(corrected.content, '咖啡');
  assert.equal(corrected.revision, 2);
  assert.equal(f.memory.store.retrieve(ctx, { factKey: 'drink', subjectId: 'U1', mode: 'history' })
    .find(memory => memory.revision === 1).valid_until, corrected.valid_from);
  assert.throws(() => f.memory.store.commitJob(ctx, lease, { sourceId: staleSource.event_id,
    factKey: 'drink', content: '旧抽取值', expectedRevision: 2 }), error => error.code === 'STALE_EPOCH');

  await f.ingress(PRIVATE, '撤回事实 drink');
  const history = f.memory.store.retrieve(ctx, { factKey: 'drink', subjectId: 'U1', mode: 'history' });
  assert.equal(history.length, 3);
  const retracted = history.find(memory => memory.revision === 3);
  assert.match(retracted.content, /已撤回/u);
  assert.equal(f.memory.sources(ctx, retracted.memory_id)[0].content, '撤回事实 drink');
  assert.equal(f.memory.store.retrieve(ctx, { factKey: 'drink', subjectId: 'U1', mode: 'current' })[0].revision, 3);
});

test('shared fiction requires separate group consent, stays labeled/scoped, and is not injected after exit', async t => {
  const f = fixture(t);
  const u1 = { ...GROUP, actorId: 'U1' };
  const u2 = { ...GROUP, actorId: 'U2' };
  const otherGroup = { ...GROUP, peerId: 'B', actorId: 'U2' };
  await f.ingress(u1, '同意共同虚构：月面茶馆');
  const activated = await f.ingress(u2, '同意共同虚构：月面茶馆');
  assert.deepEqual(activated, { handled: true });
  const story = await f.ingress(u1, '店门口的月桂樹在发光。', { platformId: 'FICTION1' });
  assert.equal(story.eventKind, 'fiction');
  const imageStory = await f.ingress(u1, '', { platformId: 'FICTION_IMAGE', hasImages: true });
  assert.equal(imageStory.eventKind, 'fiction');
  assert.equal(f.memory.store.db.prepare("SELECT content FROM raw_events WHERE platform_id='FICTION_IMAGE'").get().content,
    '【共同虚构场景图片】');
  const fiction = f.memory.store.db.prepare("SELECT * FROM raw_events WHERE platform_id='FICTION1'").get();
  assert.equal(fiction.kind, 'fiction');
  const fictionMemory = f.memory.store.db.prepare("SELECT * FROM memories WHERE epistemic_type='fiction'").get();
  assert.ok(fictionMemory);
  assert.deepEqual(f.memory.store.retrieve(f.memory.context(u1), { query: '月桂樹', mode: 'explicit' }), []);
  assert.deepEqual(f.memory.store.retrieve(f.memory.context(otherGroup), { query: '月桂樹', mode: 'explicit' }), []);

  const entry = { mid: 'FICTION1', senderId: 'U1', text: '店门口的月桂樹在发光。', eventKind: 'fiction' };
  const turn = f.memory.beginTurn(u1);
  const prompt = f.memory.prepareTopicTurn(turn, [entry]);
  assert.match(prompt.clarification, /月面茶馆/u);
  assert.match(prompt.clarification, /虚构演绎，不是现实事实/u);
  assert.match(JSON.stringify(prompt.triggerEntries), /月桂樹/u);
  assert.equal(turn.fictionSceneId, f.memory.store.db.prepare("SELECT scene_id FROM conversation_fiction_scenes WHERE status='active'").get().scene_id);
  await f.memory.wrapSender(turn).sendTextBatch('group:A', ['她把茶杯递了过来。']);
  assert.equal(f.memory.store.db.prepare("SELECT count(*) AS n FROM memories WHERE epistemic_type='fiction'").get().n, 3,
    'the delivered bot reply is retained only as fiction evidence');
  assert.equal(f.memory.store.db.prepare("SELECT actor_id FROM raw_events WHERE platform_id LIKE 'fiction-reply:%'").get().actor_id, 'B1');

  f.memory.store.setNoStore(f.memory.context(u2));
  const exited = await f.ingress(u2, '退出共同虚构');
  assert.deepEqual(exited, { handled: true });
  const afterExit = f.memory.prepareTopicTurn(f.memory.beginTurn(u1), [entry]);
  assert.match(afterExit.clarification, /场景已关闭/u);
  assert.doesNotMatch(afterExit.clarification, /月桂樹|茶杯/u);
  assert.deepEqual(afterExit.triggerEntries, [], 'closed-scene source text is removed from the next prompt');
  assert.equal(f.memory.store.db.prepare("SELECT status FROM conversation_fiction_scenes").get().status, 'disabled');
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM tombstones').get().n, 0);
});

test('casual pause is not deletion, while explicit authorized deletion removes the fact lineage', async t => {
  const f = fixture(t);
  await f.ingress(PRIVATE, '记住事实 color=蓝色');
  const ctx = f.memory.context(PRIVATE);
  const memory = f.memory.store.retrieve(ctx, { factKey: 'color', subjectId: 'U1', mode: 'current' })[0];
  assert.equal(await f.ingress(PRIVATE, '算了忘了吧'), null);
  assert.ok(f.memory.store.getMemory(ctx, memory.memory_id));
  await f.ingress(PRIVATE, `彻底忘掉记忆 ${memory.memory_id}`);
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM memories').get().n, 0);
  assert.ok(f.memory.store.db.prepare("SELECT 1 FROM tombstones WHERE target_type='event'").get());
});
