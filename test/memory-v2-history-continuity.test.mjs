import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-memory-history-continuity-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

const [{ MemoryV2 }, { Orchestrator }, { ChatStore }, { SessionRegistry }, { DEFAULT_CONFIG, setRuntimeConfig }] = await Promise.all([
  import('../src/memory-v2/index.js'), import('../src/core/orchestrator.js'), import('../src/core/store.js'),
  import('../src/core/sessions.js'), import('../src/core/config.js')
]);
const identity = { botId: '900', kind: 'private', peerId: '101', actorId: '101' };
const chatKey = 'private:101';
let serial = 0;

function fixture(t, { replyText } = {}) {
  let now = Date.now();
  const dataDir = fs.mkdtempSync(path.join(root, 'case-'));
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime.mode = 'active'; cfg.runtime.paused = false; cfg.allow.private = ['101'];
  Object.assign(cfg.api, { baseUrl: 'https://history.invalid/v1', apiKey: 'synthetic', model: 'synthetic' });
  cfg.api.fallback.enabled = false;
  cfg.memoryV2 = { enabled: true, graduated: false, retrieval: { automaticEnabled: false, vectorsEnabled: false } };
  for (const key of ['sticker', 'pacing', 'humanize', 'proactive', 'plugins', 'groupGame']) cfg[key].enabled = false;
  cfg.conversation.mode = 'lifecycle'; cfg.conversation.replyGuardEnabled = false;
  cfg.send.typingIndicator = false;
  setRuntimeConfig(cfg);
  const delivered = [], requests = [];
  const sender = { async sendTextBatch(key, parts, options = {}) {
    options.beforeSend?.();
    const sent = parts.map(text => ({ text, at: Date.now(), messageId: `OUT-${++serial}` }));
    delivered.push(...sent);
    return { sent, failed: [] };
  } };
  const memory = new MemoryV2({ dataDir, config: () => cfg, sender, now: () => now }); memory.sync();
  const store = new ChatStore(0, { dataDir: path.join(dataDir, 'chat') });
  const sessions = new SessionRegistry();
  const runner = new Orchestrator({ store, sessions, memoryV2: memory, sender, stickers: {},
    onebot: { selfId: identity.botId, selfNickname: 'synthetic-bot' } });
  t.after(async () => {
    await runner.abortAll(); memory.stop(); await memory.drain(); await sessions.drain();
    memory.close(); store.close(); setRuntimeConfig(structuredClone(DEFAULT_CONFIG));
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://history.invalid/v1/chat/completions');
    const body = JSON.parse(options.body); requests.push(body);
    // Real tool execution and memory's sender wrapper record only the confirmed send.
    const finish = body.messages.some(message => message.role === 'tool' && message.name === 'send_message');
    return Response.json({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{
      id: `call-${++serial}`, type: 'function', function: finish
        ? { name: 'finish', arguments: '{}' }
        : { name: 'send_message', arguments: JSON.stringify({ messages: [replyText || `CONFIRMED_REPLY_${delivered.length}`] }) }
    }] } }], usage: { prompt_tokens: 80, completion_tokens: 10, total_tokens: 90 } });
  });
  const ingress = async (content, extra = {}) => {
    const mid = `IN-${++serial}`;
    await memory.handleIngress({ ...identity, platformId: mid, content, occurredAt: now, replyTo: extra.reply?.messageId });
    const entry = store.appendIncoming(chatKey, { mid, text: content, senderId: identity.actorId, senderName: 'Synthetic U1', ...extra });
    return entry;
  };
  const wake = async (content, extra) => {
    await ingress(content, extra);
    const start = requests.length;
    await runner.wake(chatKey, { manual: true });
    assert.ok(requests.length > start, 'Must inspect actual generation request, not a prompt helper');
    assert.equal(sessions.get(sessions.index.at(0).id).error, null);
    return JSON.stringify(requests[start].messages);
  };
  return { memory, store, runner, sessions, cfg, requests, ingress, wake, delivered, advance: ms => { now += ms; } };
}

test('actual generation distinguishes prompt history from lifecycle continuation and the current trigger', async t => {
  const f = fixture(t);
  const latest = () => f.sessions.get(f.sessions.index.at(0).id);
  const first = await f.wake('TOPIC_ALPHA original message');
  assert.equal(latest().promptHistoryCount, 0);
  assert.equal(latest().pastStateCount, 1);
  assert.match(first, /本轮未附带当前会话历史/);
  assert.doesNotMatch(first, /这是你第一次参与这个会话/);
  const next = await f.wake('TOPIC_ALPHA followup message');
  assert.match(next, /original message/);
  assert.match(next, /CONFIRMED_REPLY_0/);
  assert.equal(latest().promptHistoryCount, 2);
  assert.equal(latest().pastStateCount, 3);
  assert.deepEqual(latest().injectedMessages, []);
  assert.equal(latest().lifecycleContinuation, false);
});

test('a confirmed long reply does not erase the immediately preceding exchange from the next real request', async t => {
  const replyText = `LONG_CONFIRMED_REPLY ${'这是刚才针对那本书的详细回答。'.repeat(100)}`;
  const f = fixture(t, { replyText });
  await f.wake('TOPIC_BOOK 我刚买了这本书 BOOK_PREVIOUS_REQUEST');
  const payload = await f.wake('TOPIC_BOOK 接着聊');
  assert.match(payload, /BOOK_PREVIOUS_REQUEST/);
  assert.match(payload, /LONG_CONFIRMED_REPLY/);
  assert.equal(f.sessions.get(f.sessions.index.at(0).id).promptHistoryCount, 2);
});

test('actual payload keeps the current file topic and confirmed assistant reply across dependent short turns', async t => {
  const f = fixture(t);
  await f.wake('明天考试 EXAM_OLD_SLOT');
  await f.wake('请帮我查看压缩包 ZIP_CURRENT_SLOT');
  const slotsBefore = f.memory.store.db.prepare('SELECT count(*) AS n FROM topic_slots').get().n;
  for (const content of ['打开啊', '这个', '嗯嗯打开嘛', '解压啊', '不是']) {
    const payload = await f.wake(content);
    assert.match(payload, /ZIP_CURRENT_SLOT/, content);
    assert.match(payload, /CONFIRMED_REPLY_1/, content);
    assert.match(payload, /EXAM_OLD_SLOT/, 'ordinary recent chat survives a topic switch');
    assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM topic_slots').get().n, slotsBefore, content);
  }
});

test('verified triggers retain only media locators and quote ID; archive text and quote bodies stay excluded', async t => {
  const f = fixture(t);
  const ctx = f.memory.context(identity);
  const original = await f.ingress('打开这个 ZIP_MEDIA_TOPIC', {
    media: [{ kind: 'file', file: 'synthetic.zip', fileSegId: 'synthetic-id', url: 'https://attachment.invalid/synthetic',
      summary: 'UNVERIFIED_MEDIA_BODY', body: 'UNVERIFIED_MEDIA_BODY' }],
    reply: { messageId: 'QUOTE-ID', text: 'UNVERIFIED_QUOTE_BODY', senderId: 'secret-actor' }
  });
  const turn = f.memory.beginTurn(identity);
  const entry = { ...original, text: 'UNVERIFIED_ENRICHED_BODY' };
  const prompt = f.memory.prepareTopicTurn(turn, [entry]);
  assert.deepEqual(prompt.triggerEntries[0].media, [{ kind: 'file', file: 'synthetic.zip',
    fileSegId: 'synthetic-id', url: 'https://attachment.invalid/synthetic' }]);
  assert.deepEqual(prompt.triggerEntries[0].reply, { messageId: 'QUOTE-ID' });
  assert.doesNotMatch(JSON.stringify(prompt.triggerEntries), /UNVERIFIED_|secret-actor/);
  assert.match(JSON.stringify(prompt.triggerEntries), /ZIP_MEDIA_TOPIC/);
  const wrongActor = f.memory.topicRouter().promptContext(ctx, turn.topicRoute, [{ ...entry, senderId: 'someone-else' }]);
  assert.deepEqual(wrongActor.triggerEntries[0].media, []);
  assert.equal(wrongActor.triggerEntries[0].reply, null);
  await f.runner.wake(chatKey, { manual: true });
  const payload = JSON.stringify(f.requests[0].messages);
  assert.match(payload, /ZIP_MEDIA_TOPIC/);
  assert.doesNotMatch(payload, /UNVERIFIED_|secret-actor/);
});

test('explicit new topics retain recent conversation while excluding raw lifecycle and unverified archive bodies', async t => {
  const f = fixture(t);
  await f.wake('明天考试 EXAM_PRIOR');
  const stale = f.store.updateLifecycleThread(chatKey, { disposition: 'active', participantIds: ['101'] });
  f.store.appendThreadTurns(chatKey, stale.threadId, 'stale-run', [{ role: 'tool', tool_call_id: 'old', content: 'RAW_TOOL_TRANSCRIPT' }]);
  f.store.appendIncoming(chatKey, { mid: 'PRE-ENABLE', text: 'UNVERIFIED_ARCHIVE', senderId: identity.actorId });
  const payload = await f.wake('午饭吃饺子 LUNCH_NEW_TOPIC');
  assert.match(payload, /LUNCH_NEW_TOPIC/);
  assert.match(payload, /EXAM_PRIOR/);
  assert.match(payload, /CONFIRMED_REPLY_0/);
  assert.doesNotMatch(payload, /RAW_TOOL_TRANSCRIPT|UNVERIFIED_ARCHIVE/);
  assert.doesNotMatch(payload, /这是你第一次参与这个会话/);
  assert.equal(f.sessions.get(f.sessions.index.at(0).id).promptHistoryCount, 2);
});

test('the first request for the reported history question already includes the last conversation', async t => {
  const f = fixture(t);
  await f.wake('今天去公园散步了 RECENT_PARK_MESSAGE');
  const start = f.requests.length;
  const payload = await f.wake('历史记录一条都没有吗');
  assert.match(payload, /RECENT_PARK_MESSAGE/);
  assert.match(payload, /CONFIRMED_REPLY_0/);
  assert.equal(f.sessions.get(f.sessions.index.at(0).id).promptHistoryCount, 2);
  assert.equal(f.requests[start].messages.some(message => message.role === 'tool'), false,
    'History must arrive before any get_recent_messages call');
});

test('an explicitly configured zero-history tier still omits history from the real request', async t => {
  const f = fixture(t);
  await f.wake('PRIOR_EXPLICIT_ZERO_SOURCE');
  f.cfg.conversation.mode = 'legacy';
  f.cfg.store.atCount = 0; // Private message history uses the explicit atCount tier.
  setRuntimeConfig(f.cfg);
  await f.ingress('NEW_TOPIC_WITH_ZERO_HISTORY');
  const start = f.requests.length;
  await f.runner.wake(chatKey);
  assert.ok(f.requests.length > start);
  const payload = JSON.stringify(f.requests[start].messages);
  assert.match(payload, /NEW_TOPIC_WITH_ZERO_HISTORY/);
  assert.doesNotMatch(payload, /PRIOR_EXPLICIT_ZERO_SOURCE|CONFIRMED_REPLY_0/);
  const session = f.sessions.get(f.sessions.index.at(0).id);
  assert.equal(session.error, null);
  assert.equal(session.contextLimit, 0);
  assert.equal(session.promptHistoryCount, 0);
  assert.match(payload, /本轮未附带当前会话历史/);
  assert.match(JSON.stringify(f.memory.store.db.prepare('SELECT content FROM raw_events').all()), /PRIOR_EXPLICIT_ZERO_SOURCE/);
});

test('the real request respects its history character hard limit without deleting stored conversation', async t => {
  const f = fixture(t, { replyText: `RECENT_LONG_CONFIRMED ${'长回复'.repeat(200)}` });
  await f.wake('EARLIER_HISTORY_OUTSIDE_CHARACTER_BUDGET');
  f.cfg.store.contextLayering.maxHistoryChars = 220;
  setRuntimeConfig(f.cfg);
  const payload = await f.wake('ANOTHER_NEW_TOPIC');
  assert.match(payload, /ANOTHER_NEW_TOPIC/);
  assert.match(payload, /RECENT_LONG_CONFIRMED/);
  assert.doesNotMatch(payload, /EARLIER_HISTORY_OUTSIDE_CHARACTER_BUDGET/);
  assert.match(payload, /历史消息已截断/);
  const session = f.sessions.get(f.sessions.index.at(0).id);
  assert.equal(session.promptHistoryCount, 1);
  const renderedHistory = session.userPrompt.split('更早的记录可用 get_recent_messages：\n')[1]?.split('\n\n')[0];
  assert.ok(renderedHistory && renderedHistory.length <= 220, `history characters: ${renderedHistory?.length}`);
  const stored = JSON.stringify(f.memory.store.db.prepare('SELECT content FROM raw_events').all());
  assert.match(stored, /EARLIER_HISTORY_OUTSIDE_CHARACTER_BUDGET/);
  assert.match(stored, /RECENT_LONG_CONFIRMED/);
});

test('dependent short turns prefer current focus, while references, pauses and idle expiry keep their boundaries', async t => {
  const f = fixture(t);
  const ctx = f.memory.context(identity);
  const route = (content, extra = {}) => f.memory.routeTopic(ctx, { platformId: `DIRECT-${++serial}`,
    content, ...extra });
  const older = route('打开电视 OLD_OPEN_CUE');
  const current = route('压缩包 CURRENT_ZIP');
  assert.equal(route('打开啊').slotId, current.slotId, 'a weak verb overlap must not revive the television slot');
  const olderMid = f.memory.store.db.prepare('SELECT platform_id FROM raw_events WHERE event_id=?').get(older.sourceId).platform_id;
  assert.equal(route('这个', { replyTo: olderMid }).slotId, older.slotId, 'explicit reference wins over current focus');
  route('先不聊这个');
  assert.notEqual(route('嗯嗯打开嘛').slotId, older.slotId, 'explicit pause blocks implicit continuation');
  const active = route('压缩包');
  f.advance(300001);
  assert.notEqual(route('这个').slotId, active.slotId, 'a stale focus must not guess the referent');
});
