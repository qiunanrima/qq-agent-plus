import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-topic-continuity-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
const [{ MemoryV2 }, { ReminderStore }, { Orchestrator }, { ChatStore }, { SessionRegistry }, { DEFAULT_CONFIG, setRuntimeConfig }] = await Promise.all([
  import('../src/memory-v2/index.js'), import('../src/core/reminders.js'), import('../src/core/orchestrator.js'),
  import('../src/core/store.js'), import('../src/core/sessions.js'), import('../src/core/config.js')
]);
const identity = { botId: '900', kind: 'private', peerId: '101', actorId: '101' };
const chatKey = 'private:101';
const BASE = Date.parse('2026-12-08T00:00:00Z');
const pendingCatchup = { executeCommands: false, recordEvidence: true };
let serial = 0;
beforeEach(t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network'); });
});

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(root, 'case-'));
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.memoryV2 = { enabled: true, work: { enabled: false }, retrieval: { automaticEnabled: false, vectorsEnabled: false } };
  cfg.runtime.mode = 'active'; cfg.runtime.paused = false; cfg.allow.private = ['101'];
  cfg.conversation.mode = 'lifecycle'; cfg.conversation.replyGuardEnabled = false;
  cfg.timeControl.enabled = false;
  for (const key of ['sticker', 'pacing', 'humanize', 'proactive', 'plugins', 'groupGame']) cfg[key].enabled = false;
  cfg.send.typingIndicator = false;
  Object.assign(cfg.api, { baseUrl: 'https://continuity.invalid/v1', apiKey: 'synthetic', model: 'synthetic' });
  cfg.api.fallback.enabled = false;
  setRuntimeConfig(cfg);
  const sent = [];
  const sender = { async sendTextBatch(key, parts, options = {}) {
    options.beforeSend?.();
    const receipts = parts.map(text => ({ text, messageId: `OUT${++serial}`, at: Date.now() }));
    sent.push(...receipts);
    return { sent: receipts, failed: [] };
  } };
  const reminders = new ReminderStore(path.join(dataDir, 'reminders.json'));
  const memory = new MemoryV2({ dataDir, config: () => cfg, sender, reminders });
  memory.sync();
  const ctx = memory.context(identity);
  t.after(async () => { memory.stop(); await memory.drain(); memory.close(); setRuntimeConfig(structuredClone(DEFAULT_CONFIG)); });
  const ingress = async (content, extra = {}) => {
    const input = { ...identity, platformId: `IN${++serial}`, content, occurredAt: Date.now(), ...extra };
    const result = await memory.handleIngress(input);
    return { result, input, entry: { mid: input.platformId, ts: input.occurredAt, text: content,
      senderId: input.actorId, senderName: input.actorId, self: false, media: [] } };
  };
  const prepare = entries => {
    const turn = memory.beginTurn(identity);
    return { turn, context: memory.prepareTopicTurn(turn, entries) };
  };
  const reply = async (turn, text) => memory.wrapSender(turn).sendTextBatch(chatKey, [text]);
  return { cfg, memory, ctx, sent, sender, reminders, ingress, prepare, reply };
}
const text = context => JSON.stringify(context.triggerEntries) + JSON.stringify(context.store.recent(chatKey));
const routes = f => f.memory.store.db.prepare('SELECT * FROM topic_slots').all();

test('actual Unicode answer follows a confirmed question, without lexical overlap or ASCII cues', async t => {
  const f = fixture(t);
  const first = await f.ingress('我想挑一件衬衫');
  const original = f.prepare([first.entry]);
  text(original.context);
  await f.reply(original.turn, '你想要什么颜色？');
  const answer = await f.ingress('蓝色');
  const next = f.prepare([answer.entry]);
  assert.equal(next.turn.topicRoute.slotId, original.turn.topicRoute.slotId);
  assert.match(text(next.context), /我想挑一件衬衫/);
  assert.match(text(next.context), /你想要什么颜色？/);
  assert.equal(next.context.triggerEntries.at(-1).text, '蓝色');
  assert.equal(routes(f).length, 1);
});

test('typed answers are conservative: size and quantity follow questions, unrelated short statements do not', async t => {
  const f = fixture(t);
  for (const [request, question, answer] of [
    ['我想买鞋子', '你穿多大尺码？', '42码'],
    ['我想买饼干', '你要多少份？', '两份']
  ]) {
    const first = await f.ingress(request);
    const original = f.prepare([first.entry]);
    await f.reply(original.turn, question);
    const next = f.prepare([(await f.ingress(answer)).entry]);
    assert.equal(next.turn.topicRoute.slotId, original.turn.topicRoute.slotId, answer);
  }
  const first = f.prepare([(await f.ingress('我想挑一件衬衫')).entry]);
  await f.reply(first.turn, '你想要什么颜色？');
  const other = f.prepare([(await f.ingress('午饭吃饺子')).entry]);
  assert.notEqual(other.turn.topicRoute.slotId, first.turn.topicRoute.slotId);
  assert.equal(other.context.triggerEntries.at(-1).text, '午饭吃饺子');
  assert.match(text(other.context), /我想挑一件衬衫/);
});

test('unconfirmed questions and replayed answers cannot manufacture a continuation', async t => {
  const f = fixture(t);
  const original = f.prepare([(await f.ingress('我想挑一件衬衫')).entry]);
  f.memory.topicRouter().recordReply(f.ctx, original.turn.topicRoute, [{ text: '你想要什么颜色？' }]);
  const answer = f.prepare([(await f.ingress('蓝色')).entry]);
  assert.notEqual(answer.turn.topicRoute.slotId, original.turn.topicRoute.slotId);
  const current = f.prepare([(await f.ingress('我想挑一件外套')).entry]);
  await f.reply(current.turn, '你想要什么颜色？');
  const old = await f.ingress('红色', { occurredAt: BASE - 60000, ...pendingCatchup });
  assert.notEqual(f.prepare([old.entry]).turn.topicRoute.slotId, current.turn.topicRoute.slotId);
});

test('OneBot second-precision answers can follow a millisecond reply in the same second, but older catch-up cannot', async t => {
  const f = fixture(t);
  const original = f.prepare([(await f.ingress('我想挑一件衬衫', { occurredAt: BASE })).entry]);
  t.mock.timers.tick(650);
  await f.reply(original.turn, '你想要什么颜色？');
  t.mock.timers.tick(100);
  const response = await f.ingress('蓝色', { occurredAt: Math.floor(Date.now() / 1000) * 1000 });
  const continued = f.prepare([response.entry]);
  assert.equal(continued.turn.topicRoute.slotId, original.turn.topicRoute.slotId);
  assert.match(text(continued.context), /我想挑一件衬衫/);
  await f.reply(continued.turn, '你要多少件？');
  const old = await f.ingress('两件', { ...pendingCatchup, occurredAt: BASE - 1000 });
  assert.notEqual(f.prepare([old.entry]).turn.topicRoute.slotId, original.turn.topicRoute.slotId);
});

test('short answers and generic continuations never revive stale, paused or unrelated suspended slots', async t => {
  const f = fixture(t);
  const route = (content, extra = {}) => f.memory.routeTopic(f.ctx, { platformId: `DIRECT${++serial}`, content, ...extra });
  const old = route('我想买蓝色衬衫');
  const current = route('我想买裤子');
  f.memory.topicRouter().recordReply(f.ctx, current, [{ messageId: `Q${++serial}`, text: '你想要什么颜色？' }]);
  t.mock.timers.tick(300000);
  assert.notEqual(route('蓝色').slotId, old.slotId, 'an answer must not lexically revive a suspended color topic');
  const open = route('打开电视');
  route('我想吃午饭');
  route('先不聊这个');
  assert.notEqual(route('打开啊').slotId, open.slotId, 'a generic verb is not an explicit request to resume');
  const shirt = route('我想挑一件衬衫');
  f.memory.topicRouter().recordReply(f.ctx, shirt, [{ messageId: `Q${++serial}`, text: '你想要什么颜色？' }]);
  route('先不聊这个');
  assert.notEqual(route('蓝色').slotId, shirt.slotId);
});

test('question targets and empty wakes never cross bot, conversation or group actor boundaries', async t => {
  const f = fixture(t);
  const original = f.prepare([(await f.ingress('我想挑一件衬衫')).entry]);
  await f.reply(original.turn, '你想要什么颜色？');
  for (const fields of [{ ...identity, botId: '901' }, { ...identity, peerId: '102', actorId: '102' },
    { ...identity, kind: 'group', peerId: 'G' }]) {
    const ctx = f.memory.context(fields);
    assert.equal(f.memory.topicRouter().recoverFocus(ctx), null);
    const route = f.memory.routeTopic(ctx, { platformId: `FOREIGN${++serial}`, content: '蓝色' });
    assert.notEqual(route.slotId, original.turn.topicRoute.slotId);
    assert.doesNotMatch(JSON.stringify(f.memory.topicRouter().context(ctx, route)), /衬衫|你想要什么颜色/);
  }
  const alice = f.memory.context({ ...identity, kind: 'group', peerId: 'G2' });
  const bob = f.memory.context({ ...alice, actorId: '102' });
  const request = f.memory.routeTopic(alice, { platformId: 'ALICE', content: '我想挑一件衬衫' });
  const bobReference = f.memory.routeTopic(bob, { platformId: 'BOB', content: '这个', replyTo: 'ALICE' });
  f.memory.topicRouter().recordReply(alice, request, [{ messageId: 'ALICE-Q', text: '你想要什么颜色？' }]);
  const bobAnswer = f.memory.routeTopic(bob, { platformId: 'BOB-ANSWER', content: '蓝色' });
  assert.notEqual(bobAnswer.slotId, bobReference.slotId, 'a question addressed to Alice cannot implicitly bind Bob');
});

test('an empty wake restores recent verified focus as history and tracks consumed reply lineage', async t => {
  const f = fixture(t);
  const original = f.prepare([(await f.ingress('我想挑一件衬衫')).entry]);
  await f.reply(original.turn, '你想要什么颜色？');
  const before = JSON.stringify(routes(f));
  const wake = f.prepare([]);
  assert.equal(wake.turn.topicRoute.slotId, original.turn.topicRoute.slotId);
  assert.equal(wake.turn.topicRoute.sourceId, null);
  assert.deepEqual(wake.context.triggerEntries, [], 'do not replay old user text as a current trigger');
  const history = wake.context.store.recent(chatKey);
  assert.deepEqual(history.map(entry => entry.text), ['我想挑一件衬衫', '你想要什么颜色？']);
  assert.equal(JSON.stringify(routes(f)), before, 'reading focus must not refresh or reactivate it');
  const result = await f.reply(wake.turn, '我还在等你的颜色选择。');
  const replyId = f.memory.store.db.prepare('SELECT event_id FROM raw_events WHERE platform_id=?').get(result.sent[0].messageId).event_id;
  const parents = f.memory.store.db.prepare("SELECT parent_id FROM memory_lineage WHERE child_type='event' AND child_id=? AND parent_type='event'")
    .all(replyId).map(row => row.parent_id).sort();
  assert.deepEqual(parents, history.map(entry => entry.id).sort());
});

test('empty-focus recovery enforces current policy, tombstones, frozen scope and epoch on every history read', async t => {
  const f = fixture(t);
  const original = f.prepare([(await f.ingress('我想挑一件衬衫')).entry]);
  await f.reply(original.turn, '你想要什么颜色？');
  const wake = f.prepare([]);
  f.memory.store.setNoStore(f.ctx, '衬衫');
  assert.throws(() => wake.context.store.recent(chatKey), /STALE_EPOCH/);
  assert.doesNotMatch(text(f.prepare([]).context), /我想挑一件衬衫/);
  f.memory.store.setNoStore(f.ctx, '衬衫', false);
  f.memory.store.setNoStore(f.ctx);
  assert.equal(text(f.prepare([]).context), '[][]');
  f.memory.store.setNoStore(f.ctx, '*', false);
  const fresh = f.prepare([]);
  f.memory.store.db.prepare('UPDATE scopes SET frozen=1 WHERE scope_id=?').run(f.ctx.scopeId);
  assert.throws(() => fresh.context.store.recent(chatKey), /SCOPE_FROZEN/);
  assert.throws(() => f.prepare([]), /SCOPE_FROZEN/);
  f.memory.store.db.prepare('UPDATE scopes SET frozen=0 WHERE scope_id=?').run(f.ctx.scopeId);
  f.memory.store.db.prepare("INSERT INTO tombstones(scope_id,target_type,target_id,epoch,created_at) VALUES (?,'event',?,?,?)")
    .run(f.ctx.scopeId, original.turn.topicRoute.sourceId, f.memory.store.ticket(f.ctx).epoch, Date.now());
  assert.doesNotMatch(text(f.prepare([]).context), /我想挑一件衬衫/);
});

test('empty wakes retain verified conversation history without restoring expired or paused focus or tasks', async t => {
  const f = fixture(t);
  const original = f.prepare([(await f.ingress('我想挑一件衬衫')).entry]);
  const archiveWake = f.prepare([{ mid: 'ARCHIVE', senderId: '101', text: 'UNVERIFIED_ARCHIVE' }]);
  assert.equal(archiveWake.turn.topicRoute.reason, 'history');
  assert.equal(archiveWake.turn.topicRoute.slotId, null);
  assert.deepEqual(archiveWake.context.triggerEntries, []);
  assert.match(text(archiveWake.context), /我想挑一件衬衫/);
  assert.doesNotMatch(text(archiveWake.context), /UNVERIFIED_ARCHIVE/);
  t.mock.timers.tick(300000);
  const assertHistoryOnly = () => {
    const before = JSON.stringify(routes(f));
    const wake = f.prepare([]);
    assert.equal(wake.turn.topicRoute.reason, 'history');
    assert.equal(wake.turn.topicRoute.slotId, null);
    assert.equal(wake.turn.topicRoute.sourceId, null);
    assert.deepEqual(wake.context.triggerEntries, []);
    assert.match(text(wake.context), /我想挑一件衬衫/);
    assert.deepEqual(f.memory.topicRouter().context(f.ctx, wake.turn.topicRoute), []);
    assert.deepEqual(wake.context.topicStore.recent(chatKey), []);
    assert.equal(JSON.stringify(routes(f)), before);
  };
  assertHistoryOnly();
  const current = f.prepare([(await f.ingress('我想买衬衫')).entry]);
  f.memory.topicRouter().interrupt(f.ctx, { taskKey: 'synthetic-task', route: current.turn.topicRoute });
  assertHistoryOnly();
  await f.ingress('先不聊这个');
  assertHistoryOnly();
  assert.ok(original.turn.topicRoute.slotId);
});

test('catch-up records ordinary verified evidence idempotently, preserving ingress text and scoped quote routing', async t => {
  const f = fixture(t);
  const prior = f.prepare([(await f.ingress('我想挑一件衬衫')).entry]);
  await f.reply(prior.turn, '你想要什么颜色？');
  await f.ingress('我想聊午饭');
  const caught = await f.ingress('蓝色', { platformId: 'CATCHUP', ...pendingCatchup, replyTo: f.sent[0].messageId });
  assert.equal(caught.result, null);
  const next = f.prepare([{ ...caught.entry, text: 'UNVERIFIED_ARCHIVE_BODY', reply: { text: 'UNVERIFIED_QUOTE_BODY' } }]);
  assert.equal(next.turn.topicRoute.slotId, prior.turn.topicRoute.slotId);
  assert.match(text(next.context), /我想挑一件衬衫/);
  assert.doesNotMatch(text(next.context), /UNVERIFIED_/);
  assert.match(text(next.context), /我想聊午饭/);
  await f.memory.handleIngress(caught.input);
  assert.equal(f.memory.store.db.prepare("SELECT count(*) AS n FROM raw_events WHERE platform_id='CATCHUP'").get().n, 1);
  assert.equal(f.sent.length, 1, 'catch-up does not acknowledge ordinary evidence');
});

test('legacy executeCommands:false defaults to archive-only and cannot replace a recent focus', async t => {
  const f = fixture(t);
  const current = f.prepare([(await f.ingress('我想挑一件衬衫')).entry]);
  const before = JSON.stringify(routes(f));
  const legacy = await f.ingress('旧聊天不应导入', { executeCommands: false });
  assert.equal(legacy.result, null, 'ordinary archive-only messages may continue into the host archive');
  assert.equal(JSON.stringify(routes(f)), before);
  assert.equal(f.memory.store.db.prepare('SELECT 1 FROM raw_events WHERE platform_id=?').get(legacy.input.platformId), undefined);
  const archived = f.prepare([legacy.entry]);
  assert.deepEqual(archived.context.triggerEntries, []);
  assert.match(text(archived.context), /我想挑一件衬衫/);
  assert.doesNotMatch(text(archived.context), /旧聊天不应导入/);
  assert.equal(f.prepare([]).turn.topicRoute.slotId, current.turn.topicRoute.slotId);
  assert.equal(f.sent.length, 0);
});

test('catch-up never executes privacy, reminder, fiction, mail commands or sends error acknowledgements', async t => {
  const f = fixture(t);
  const ordinary = f.reminders.add({ chatKey, at: BASE + 60000, text: 'ordinary' });
  for (const content of ['以后不要记任何内容', '恢复保存新内容', '这条不要记隐私', '彻底忘掉记忆 missing',
    '固定记忆 missing', '1分钟后提醒我喝水', `取消提醒 ${ordinary.id}`, '取消提醒 unknown', '同意共同虚构：故事', '记住事实 爱好=画画']) {
    const result = await f.ingress(content, pendingCatchup);
    assert.deepEqual(result.result, { handled: true }, content);
  }
  assert.deepEqual((await f.ingress('1分钟后提醒我喝水', { kind: 'group', peerId: 'G', ...pendingCatchup })).result, { handled: true });
  assert.deepEqual((await f.ingress('整理我的邮件并私聊我', { kind: 'group', peerId: 'G', ...pendingCatchup })).result, { handled: true });
  assert.equal(f.reminders.items.length, 1);
  assert.equal(f.reminders.items[0].status, 'pending');
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM raw_events').get().n, 0);
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM ingress_receipts').get().n, 0);
  assert.deepEqual(f.memory.store.noStorePolicy(f.ctx), []);
  t.mock.method(f.memory, 'routeTopic', () => { throw new Error('Synthetic storage failure'); });
  assert.deepEqual((await f.ingress('ordinary catch-up failure', pendingCatchup)).result, { handled: true });
  assert.equal(f.sent.length, 0);
});

test('catch-up obeys no-store, freezing, deletion and disablement, and does not activate work triggers', async t => {
  const f = fixture(t);
  const observe = t.mock.method(f.memory.work, 'observeTopic', () => { throw new Error('Catch-up must not activate work'); });
  assert.equal((await f.ingress('verified catch-up', pendingCatchup)).result, null);
  assert.equal(f.memory.lastError, '');
  assert.equal(observe.mock.callCount(), 0);
  f.memory.store.setNoStore(f.ctx);
  await f.ingress('no-store catch-up', pendingCatchup);
  f.memory.store.setNoStore(f.ctx, '*', false);
  f.memory.store.db.prepare('UPDATE scopes SET frozen=1 WHERE scope_id=?').run(f.ctx.scopeId);
  await f.ingress('frozen catch-up', pendingCatchup);
  f.memory.store.db.prepare('UPDATE scopes SET frozen=0 WHERE scope_id=?').run(f.ctx.scopeId);
  const original = f.memory.store.db.prepare("SELECT * FROM raw_events WHERE content='verified catch-up'").get();
  const memory = f.memory.store.reviseMemory(f.ctx, { sourceId: original.event_id, content: 'verified catch-up' });
  f.memory.store.commitForget(f.ctx, f.memory.store.planForget(f.ctx, memory.memory_id));
  await f.ingress('verified catch-up', { platformId: original.platform_id, ...pendingCatchup });
  f.cfg.memoryV2.enabled = false;
  await f.ingress('disabled catch-up', pendingCatchup);
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM raw_events').get().n, 0);
  assert.equal(f.sent.length, 0);
});

function generationFixture(t, f) {
  const chat = new ChatStore(0, { dataDir: path.join(root, `chat-${++serial}`) });
  const sessions = new SessionRegistry();
  const runner = new Orchestrator({ store: chat, sessions, memoryV2: f.memory, sender: f.sender, stickers: {},
    onebot: { selfId: identity.botId, selfNickname: 'synthetic-bot' } });
  t.after(async () => { await runner.abortAll(); await sessions.drain(); chat.close(); });
  const requests = [];
  let reply = '你想要什么颜色？';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://continuity.invalid/v1/chat/completions');
    const body = JSON.parse(options.body); requests.push(body);
    const finish = body.messages.some(message => message.role === 'tool' && message.name === 'send_message');
    return Response.json({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{
      id: `call-${++serial}`, type: 'function', function: finish ? { name: 'finish', arguments: '{}' }
        : { name: 'send_message', arguments: JSON.stringify({ messages: [reply] }) }
    }] } }], usage: { prompt_tokens: 80, completion_tokens: 10, total_tokens: 90 } });
  });
  const wake = async (content, options) => {
    if (content != null) {
      const { entry } = await f.ingress(content, options);
      chat.appendIncoming(chatKey, entry);
    }
    const start = requests.length;
    await runner.wake(chatKey, { manual: true });
    assert.ok(requests.length > start);
    assert.equal(sessions.get(sessions.index.at(0).id).error, null);
    return JSON.stringify(requests[start].messages);
  };
  return { wake, requests, chat, setReply(text) { reply = text; } };
}

test('actual generation payload retains Unicode question context, empty-wake focus and verified catch-up text', async t => {
  const f = fixture(t);
  const { wake, setReply } = generationFixture(t, f);
  await wake('我想挑一件衬衫');
  setReply('蓝色衬衫很适合。');
  const answerPayload = await wake('蓝色');
  assert.match(answerPayload, /我想挑一件衬衫/);
  assert.match(answerPayload, /你想要什么颜色？/);
  const emptyPayload = await wake(null);
  assert.match(emptyPayload, /我想挑一件衬衫/);
  assert.match(emptyPayload, /蓝色衬衫很适合/);
  const catchupPayload = await wake('我想了解火星探测', pendingCatchup);
  assert.match(catchupPayload, /我想了解火星探测/);
  assert.match(catchupPayload, /我想挑一件衬衫/);
});

test('actual first generation request carries the previous exchange for bounded recent-history inquiries', async t => {
  const f = fixture(t);
  const { wake, setReply } = generationFixture(t, f);
  setReply('公园散步听起来很放松。');
  for (const content of ['历史记录一条都没有吗', '我刚才说了什么', '你还记得我刚说的吗', '那你觉得呢', '上下文在哪', '上轮内容还在吗']) {
    await wake('今天去公园散步了');
    const payload = await wake(content);
    assert.match(payload, /今天去公园散步了/, content);
    assert.match(payload, /公园散步听起来很放松/, content);
    assert.ok(!JSON.parse(payload).some(message => message.role === 'tool' && message.name === 'get_recent_messages'));
  }
  const fresh = await wake('午饭吃饺子');
  assert.match(fresh, /今天去公园散步了/);
  assert.match(fresh, /午饭吃饺子/);
});

test('actual recent-reference payload can use the user source after a private reply without importing its body', async t => {
  const f = fixture(t);
  const { wake } = generationFixture(t, f);
  const original = f.prepare([(await f.ingress('我今天刚买了一本书')).entry]);
  original.turn.markSensitive();
  await f.reply(original.turn, 'PRIVATE_REPLY_MUST_NOT_BECOME_HISTORY');
  const payload = await wake('你还记得我刚说什么吗');
  assert.match(payload, /我今天刚买了一本书/);
  assert.doesNotMatch(payload, /PRIVATE_REPLY_MUST_NOT_BECOME_HISTORY/);
  assert.equal(f.memory.store.db.prepare("SELECT count(*) AS n FROM raw_events WHERE kind='assistant' AND content LIKE 'PRIVATE_REPLY%'").get().n, 0);
});

test('explicit recent references do not resume expired, paused or policy-blocked focus, or match historical research', async t => {
  const f = fixture(t);
  const original = f.prepare([(await f.ingress('我今天刚买了一本书')).entry]);
  t.mock.timers.tick(300000);
  const stale = f.prepare([(await f.ingress('我刚才说了什么')).entry]);
  assert.notEqual(stale.turn.topicRoute.slotId, original.turn.topicRoute.slotId);
  const current = f.prepare([(await f.ingress('今天去公园散步了')).entry]);
  await f.ingress('先不聊这个');
  const paused = f.prepare([(await f.ingress('历史记录一条都没有吗')).entry]);
  assert.notEqual(paused.turn.topicRoute.slotId, current.turn.topicRoute.slotId);
  const recent = f.prepare([(await f.ingress('今天买了一本书')).entry]);
  f.memory.store.setNoStore(f.ctx, '买了一本书');
  assert.doesNotMatch(text(f.prepare([(await f.ingress('你还记得我刚说的吗')).entry]).context), /今天买了一本书/);
  const other = f.memory.context({ ...identity, botId: '901' });
  const foreign = f.memory.routeTopic(other, { platformId: `OTHER${++serial}`, content: '我刚才说了什么' });
  assert.notEqual(foreign.slotId, recent.turn.topicRoute.slotId);
  const book = f.prepare([(await f.ingress('我在读小说')).entry]);
  const research = f.prepare([(await f.ingress('历史记录中唐朝的疆域有多大')).entry]);
  assert.notEqual(research.turn.topicRoute.slotId, book.turn.topicRoute.slotId);
  const bob = f.memory.context({ ...identity, kind: 'group', peerId: 'G', actorId: '102' });
  const alice = f.memory.context({ ...identity, kind: 'group', peerId: 'G' });
  const bobOriginal = f.memory.routeTopic(bob, { platformId: 'BOB-OLD', content: '公园散步' });
  t.mock.timers.tick(300000);
  const aliceRecent = f.memory.routeTopic(alice, { platformId: 'ALICE-RECENT', content: '公园散步真开心' });
  assert.equal(aliceRecent.slotId, bobOriginal.slotId, 'another actor may legitimately keep the public slot active');
  const bobReference = f.memory.routeTopic(bob, { platformId: 'BOB-REF', content: '那你觉得呢' });
  assert.notEqual(bobReference.slotId, aliceRecent.slotId, 'another actor refreshing the slot cannot renew Bob\'s source age');
});
