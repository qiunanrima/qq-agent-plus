import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { MemoryV2Store } from '../src/memory-v2/store.js';
import { TopicRouter } from '../src/memory-v2/topics.js';
import { MemoryV2 } from '../src/memory-v2/index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-memory-v2-topics-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
after(() => fs.rmSync(root, { recursive: true, force: true }));
const BASE = Date.parse('2026-12-05T00:00:00Z');
const identity = { botId: 'B1', kind: 'private', peerId: 'U1', actorId: 'U1' };
let serial = 0;
beforeEach(t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network'); });
});

function fixture(t, options = {}) {
  const filename = options.durable ? path.join(root, `topics-${++serial}.sqlite`) : ':memory:';
  let store = new MemoryV2Store({ filename });
  let topics = new TopicRouter(store, options);
  let ctx = store.context(identity);
  t.after(() => store.close());
  const event = (content, extra = {}) => ({ platformId: `M${++serial}`, content, occurredAt: Date.now(), ...extra });
  return { event, get store() { return store; }, get topics() { return topics; }, get ctx() { return ctx; },
    route: (content, extra = {}) => topics.routeTurn(ctx, event(content, extra)),
    reboot() { store.close(); store = new MemoryV2Store({ filename }); topics = new TopicRouter(store, options); ctx = store.context(identity); } };
}
const rows = f => f.store.db.prepare('SELECT * FROM topic_slots').all();
const state = (f, slotId) => f.store.db.prepare('SELECT * FROM topic_slot_state WHERE slot_id=?').get(slotId);
const modelText = (f, route) => JSON.stringify(f.topics.promptContext(f.ctx, route).triggerEntries)
  + JSON.stringify(f.topics.context(f.ctx, route));

test('01/02: switching to an image excludes the exam, explicit cues restore the same slot', t => {
  const f = fixture(t);
  const exam = f.route('明天考试，我很紧张 EXAM_PRIVATE');
  const image = f.route('这张图片好看吗 IMAGE_ONLY');
  assert.notEqual(image.slotId, exam.slotId);
  assert.doesNotMatch(modelText(f, image), /EXAM_PRIVATE/);
  const back = f.route('还是担心明天考试');
  assert.equal(back.slotId, exam.slotId);
  assert.match(modelText(f, back), /EXAM_PRIVATE/);
  assert.doesNotMatch(modelText(f, back), /IMAGE_ONLY/);
  assert.equal(rows(f).length, 2);
  assert.equal(rows(f).find(slot => slot.slot_id === image.slotId).status, 'suspended');
});

test('ambiguous open loops ask for clarification; a unique anxiety cue can resume one slot', t => {
  const f = fixture(t);
  const exam = f.route('明天考试，我很紧张');
  f.route('看看这张图片');
  assert.equal(f.route('还是紧张').slotId, exam.slotId);
  f.route('图片里是面试，我也紧张');
  const ambiguous = f.route('还是紧张');
  assert.equal(ambiguous.reason, 'ambiguous');
  assert.equal(ambiguous.slotId, null);
  assert.equal(ambiguous.candidates.length, 2);
  assert.deepEqual(f.topics.context(f.ctx, ambiguous), []);
  assert.match(f.topics.promptContext(f.ctx, ambiguous).clarification, /澄清/);
});

test('explicit pause resists semantic revival, while direct references and explicit resume work', t => {
  const f = fixture(t);
  const first = f.event('明天考试 EXAM_PAUSED');
  const exam = f.topics.routeTurn(f.ctx, first);
  f.route('先不聊这个');
  assert.equal(rows(f).find(slot => slot.slot_id === exam.slotId).explicit_pause, 1);
  const generic = f.route('还是担心明天考试');
  assert.notEqual(generic.slotId, exam.slotId);
  assert.doesNotMatch(modelText(f, generic), /EXAM_PAUSED/);
  const reference = f.route('嗯', { replyTo: first.platformId });
  assert.equal(reference.slotId, exam.slotId);
  assert.equal(reference.reason, 'reference');
  f.route('算了忘了吧');
  const resumed = f.route('继续聊明天考试 EXAM_PAUSED');
  assert.equal(resumed.slotId, exam.slotId);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM tombstones').get().n, 0);
});

test('duplicate events do not reactivate an old slot or increase heat, including after restart', t => {
  const f = fixture(t, { durable: true });
  const request = f.event('明天考试 EXAM_DUPLICATE');
  const exam = f.topics.routeTurn(f.ctx, request);
  const image = f.route('看看图片 IMAGE_CURRENT');
  const heat = state(f, exam.slotId).heat;
  f.reboot();
  const duplicate = f.topics.routeTurn(f.ctx, request);
  assert.equal(duplicate.reason, 'duplicate');
  assert.equal(state(f, exam.slotId).heat, heat);
  assert.deepEqual(f.topics.context(f.ctx, duplicate), []);
  assert.equal(f.store.db.prepare('SELECT slot_id FROM topic_focus').get().slot_id, image.slotId);
  assert.equal(rows(f).length, 2);
});

test('private/group capacity is bounded and eviction first durably queues every unprocessed source', t => {
  const f = fixture(t, { batchSize: 100 });
  for (const content of ['考试', '图片', '午饭', '天气', '电影']) f.route(content);
  assert.equal(rows(f).length, 3);
  const jobs = f.store.db.prepare('SELECT * FROM async_jobs').all();
  assert.equal(jobs.length, 2);
  for (const job of jobs) {
    assert.equal(job.status, 'pending');
    assert.deepEqual(JSON.parse(job.payload), { topicSlotId: JSON.parse(job.payload).topicSlotId });
    for (const sourceId of JSON.parse(job.source_ids)) {
      assert.ok(f.store.db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(sourceId));
      assert.ok(f.store.db.prepare("SELECT 1 FROM memory_lineage WHERE child_type='job' AND child_id=? AND parent_id=?").get(job.job_id, sourceId));
    }
  }
  const group = f.store.context({ ...identity, kind: 'group', peerId: 'A' });
  for (let i = 0; i < 9; i++) f.topics.routeTurn(group, f.event(`synthetic_unique_${i}`));
  assert.equal(rows(f).filter(slot => slot.scope_id === group.scopeId).length, 6);
});

test('enqueue failure rolls back eviction and cursors; successful enqueue is not an extraction watermark', t => {
  const f = fixture(t, { privateSlots: 1, batchSize: 100 });
  const exam = f.route('考试 SOURCE_BEFORE_FAILURE');
  const incoming = f.event('图片 SOURCE_FAILED');
  const enqueue = f.store.enqueue;
  t.mock.method(f.store, 'enqueue', () => { throw new Error('SYNTHETIC_QUEUE_FAILURE'); });
  assert.throws(() => f.topics.routeTurn(f.ctx, incoming), /SYNTHETIC_QUEUE_FAILURE/);
  assert.equal(rows(f).length, 1);
  assert.equal(rows(f)[0].slot_id, exam.slotId);
  assert.equal(rows(f)[0].status, 'active');
  assert.equal(state(f, exam.slotId).queued_through, 0);
  assert.equal(state(f, exam.slotId).watermark, 0);
  assert.equal(f.store.db.prepare('SELECT 1 FROM raw_events WHERE platform_id=?').get(incoming.platformId), undefined);
  f.store.enqueue = enqueue;
  const [jobId] = f.topics.flush(f.ctx, exam.slotId);
  assert.ok(state(f, exam.slotId).queued_through > 0);
  assert.equal(state(f, exam.slotId).watermark, 0);
  assert.deepEqual(f.topics.flush(f.ctx, exam.slotId), []);
  f.store.db.prepare("UPDATE async_jobs SET status='review' WHERE job_id=?").run(jobId);
  f.topics.flush(f.ctx, exam.slotId);
  assert.equal(state(f, exam.slotId).watermark, 0);
  f.store.db.prepare("UPDATE async_jobs SET status='completed' WHERE job_id=?").run(jobId);
  f.topics.flush(f.ctx, exam.slotId);
  assert.equal(state(f, exam.slotId).watermark, state(f, exam.slotId).queued_through);
  f.topics.routeTurn(f.ctx, incoming);
  assert.equal(rows(f).length, 1);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM async_jobs').get().n, 1);
});

test('long active topics keep bounded recent IDs, enqueue disjoint increments, and trim complete context blocks', t => {
  const f = fixture(t, { recentLimit: 8, batchSize: 4, blockSize: 2, tokenBudget: 240 });
  let route;
  for (let i = 0; i < 19; i++) route = f.route(`考试 ${'合成资料'.repeat(10)} message_${i}`);
  assert.equal(rows(f).length, 1);
  assert.equal(JSON.parse(rows(f)[0].recent_ids).length, 8);
  const jobs = f.store.db.prepare('SELECT * FROM async_jobs').all();
  assert.equal(jobs.length, 4);
  const ids = jobs.flatMap(job => JSON.parse(job.source_ids));
  assert.equal(ids.length, 16);
  assert.equal(new Set(ids).size, 16);
  const context = f.topics.context(f.ctx, route);
  assert.equal(context.length, 2);
  assert.match(context.at(-1).text, /message_18/);
  assert.doesNotMatch(JSON.stringify(context), /message_1[0-6]\b/);
  t.mock.timers.tick(300001);
  assert.equal(f.topics.flushIdle(f.ctx).length, 1);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM async_jobs').get().n, 5);
});

test('group participants share authorized references; scopes and bot accounts never share candidates or sources', t => {
  const f = fixture(t);
  const groupA = f.store.context({ ...identity, kind: 'group', peerId: 'A' });
  const groupU2 = f.store.context({ ...groupA, actorId: 'U2' });
  const original = f.event('考试 GROUP_A_MARKER');
  const a = f.topics.routeTurn(groupA, original);
  const b = f.topics.routeTurn(groupU2, f.event('嗯', { replyTo: original.platformId }));
  assert.equal(b.slotId, a.slotId);
  assert.match(JSON.stringify(f.topics.context(groupU2, b)), /GROUP_A_MARKER/);
  assert.deepEqual(JSON.parse(state(f, a.slotId).participants), ['U1', 'U2']);
  f.topics.flush(groupU2, a.slotId);
  assert.deepEqual(f.store.db.prepare('SELECT actor_id FROM async_jobs ORDER BY actor_id').all().map(row => row.actor_id), ['U1', 'U2']);
  for (const other of [identity, { ...identity, botId: 'B2', kind: 'group', peerId: 'A' },
    { ...identity, kind: 'group', peerId: 'B' }, { ...identity, peerId: 'U2', actorId: 'U2' }]) {
    const ctx = f.store.context(other);
    const route = f.topics.routeTurn(ctx, f.event('考试', { replyTo: original.platformId }));
    assert.notEqual(route.slotId, a.slotId);
    assert.doesNotMatch(JSON.stringify(f.topics.context(ctx, route)), /GROUP_A_MARKER/);
    assert.deepEqual(route.candidates, []);
    assert.throws(() => f.topics.context(ctx, b), /DENIED/);
  }
  assert.throws(() => f.topics.routeTurn({ ...groupA }, original), /DENIED/);
  assert.throws(() => f.topics.context(groupA, { ...a }), /DENIED/);
});

test('temporary and no-store messages never enter topics, events, lineage, or the extraction queue', t => {
  const f = fixture(t);
  f.route('考试 SAFE');
  const before = JSON.stringify(f.store.db.prepare('SELECT * FROM topic_slots').all());
  const temporary = f.route('TEMPORARY_UNIQUE', { temporary: true });
  assert.equal(temporary.slotId, null);
  assert.equal(temporary.sourceId, null);
  f.store.setNoStore(f.ctx, 'banned_unique');
  assert.equal(f.route('BANNED_UNIQUE').sourceId, null);
  assert.equal(JSON.stringify(f.store.db.prepare('SELECT * FROM topic_slots').all()), before);
  for (const table of ['raw_events', 'topic_slots', 'topic_slot_state', 'topic_event_routes', 'memory_lineage', 'async_jobs']) {
    assert.doesNotMatch(JSON.stringify(f.store.db.prepare(`SELECT * FROM ${table}`).all()), /TEMPORARY_UNIQUE|BANNED_UNIQUE/);
  }
});

test('source deletion fences live routes, cancels extraction and removes topic derivatives across restart', t => {
  const f = fixture(t, { durable: true, batchSize: 2 });
  const request = f.event('考试 DELETE_TOPIC_MARKER');
  const exam = f.topics.routeTurn(f.ctx, request);
  f.route('考试 再复习一下');
  const prompt = f.topics.promptContext(f.ctx, exam);
  const memory = f.store.reviseMemory(f.ctx, { sourceId: exam.sourceId, content: 'DELETE_TOPIC_MARKER', factKey: 'exam' });
  const plan = f.store.planForget(f.ctx, memory.memory_id);
  assert.throws(() => f.topics.context(f.ctx, exam), /SCOPE_FROZEN/);
  assert.ok(plan.targets.some(target => target.type === 'topic' && target.id === exam.slotId));
  f.store.commitForget(f.ctx, plan);
  assert.throws(() => f.topics.context(f.ctx, exam), /STALE_EPOCH/);
  assert.throws(() => prompt.store.recent('private:U1'), /STALE_EPOCH/);
  assert.equal(rows(f).length, 0);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM topic_slot_state').get().n, 0);
  assert.equal(f.store.db.prepare('SELECT status FROM async_jobs').get().status, 'canceled');
  f.reboot();
  assert.equal(rows(f).length, 0);
  assert.throws(() => f.topics.routeTurn(f.ctx, request), /DELETED_SOURCE/);
  assert.doesNotMatch(modelText(f, f.route('考试')), /DELETE_TOPIC_MARKER/);
});

test('20: completing a task only releases its own slot; a new topic keeps focus and old chat requires user resumption', t => {
  const f = fixture(t);
  const exam = f.route('明天考试 EXAM_INTERRUPTED');
  const task = f.topics.interrupt(f.ctx, { taskKey: 'mail-read-1', route: exam });
  assert.equal(rows(f).find(slot => slot.slot_id === exam.slotId).status, 'suspended');
  const image = f.route('看看这张图片 IMAGE_DURING_TASK');
  assert.equal(f.topics.completeTask(f.ctx, task), true);
  assert.equal(f.topics.completeTask(f.ctx, task), false);
  assert.equal(rows(f).find(slot => slot.slot_id === exam.slotId).status, 'available');
  assert.equal(f.store.db.prepare('SELECT slot_id FROM topic_focus').get().slot_id, image.slotId);
  assert.doesNotMatch(modelText(f, image), /EXAM_INTERRUPTED/);
  assert.equal(f.route('还是担心明天考试').slotId, exam.slotId);
  assert.throws(() => f.topics.completeTask(f.ctx, { ...task }), /DENIED/);
});

test('task completion with no new chat leaves the interrupted slot available and injects nothing proactively', t => {
  const f = fixture(t);
  const exam = f.route('考试 不主动追问');
  const task = f.topics.interrupt(f.ctx, { taskKey: 'mail-read-2', route: exam });
  f.topics.completeTask(f.ctx, task);
  assert.equal(rows(f)[0].status, 'available');
  assert.deepEqual(f.topics.context(f.ctx, exam), []);
  assert.equal(f.route('继续考试').slotId, exam.slotId);
});

test('a late task start cannot interrupt a newer topic and restart releases presentation slots without retrying work', t => {
  const f = fixture(t, { durable: true });
  const exam = f.route('考试 LATE_TASK_ORIGIN');
  const image = f.route('图片 CURRENT_WHEN_TASK_STARTS');
  f.topics.interrupt(f.ctx, { taskKey: 'delayed-mail-task', route: exam });
  assert.equal(f.store.db.prepare('SELECT slot_id FROM topic_focus').get().slot_id, image.slotId);
  f.reboot();
  assert.equal(rows(f).length, 2);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM topic_slot_state WHERE kind='task'").get().n, 0);
  assert.equal(f.store.db.prepare('SELECT slot_id FROM topic_focus').get().slot_id, image.slotId);
  assert.equal(rows(f).find(slot => slot.slot_id === exam.slotId).status, 'available');
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM async_jobs').get().n, 0);
});

test('a task whose source is deleted cannot complete or reintroduce an interrupted topic', t => {
  const f = fixture(t);
  const exam = f.route('考试 DELETE_RUNNING_TASK');
  const task = f.topics.interrupt(f.ctx, { taskKey: 'delete-task', route: exam });
  const memory = f.store.reviseMemory(f.ctx, { sourceId: exam.sourceId, content: 'DELETE_RUNNING_TASK', factKey: 'task-source' });
  const plan = f.store.planForget(f.ctx, memory.memory_id);
  f.store.commitForget(f.ctx, plan);
  assert.throws(() => f.topics.completeTask(f.ctx, task), /STALE_EPOCH/);
  assert.equal(rows(f).length, 0);
});

function runtime(t) {
  const dataDir = path.join(root, `runtime-${++serial}`);
  const config = { memoryV2: { enabled: true } };
  const sent = [];
  const sender = { async sendTextBatch(chatKey, parts, options = {}) {
    options.beforeSend?.();
    const result = { sent: parts.map(text => ({ text, messageId: `S${++serial}` })), failed: [] };
    sent.push({ chatKey, ...result });
    return result;
  } };
  const memory = new MemoryV2({ dataDir, config: () => config, sender, authorize: () => true });
  memory.sync();
  t.after(() => memory.close());
  const entry = (text, extra = {}) => ({ id: ++serial, mid: `IN${serial}`, senderId: 'U1', ts: Date.now(), text, ...extra });
  const turn = entries => {
    // Seed the verified ingress adapter; request assembly must not import an
    // arbitrary chat archive entry as new user evidence.
    for (const entry of entries) memory.routeTopic(memory.context(identity), {
      platformId: entry.mid, content: entry.text, occurredAt: entry.ts
    });
    const turn = memory.beginTurn(identity);
    return { turn, prompt: memory.prepareTopicTurn(turn, entries) };
  };
  return { memory, config, sent, entry, turn };
}

test('runtime task adapter never stores external mail bodies and a late result cannot steal a new slot', async t => {
  const f = runtime(t);
  const exam = f.turn([f.entry('明天考试 EXAM_RUNTIME')]);
  const { turn } = f.turn([f.entry('帮我查邮件 MAIL_REQUEST')]);
  let release;
  f.memory.readMail = () => new Promise(resolve => { release = resolve; });
  const pending = f.memory.summarizeMail(turn);
  const { turn: image } = f.turn([f.entry('看看图片 IMAGE_RUNTIME')]);
  release([{ id: 'E1', summary: 'SYNTHETIC_VERIFIED_SUMMARY', body: 'SYNTHETIC_RAW_MAIL_BODY' }]);
  const result = await pending;
  assert.equal(result.items[0].summary, 'SYNTHETIC_VERIFIED_SUMMARY');
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_RAW_MAIL_BODY/);
  assert.equal(f.memory.store.db.prepare('SELECT slot_id FROM topic_focus').get().slot_id, image.topicRoute.slotId);
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM topic_slots').get().n, 2,
    'the task request must reuse its allocated slot and preserve exam + image');
  assert.equal(f.memory.store.db.prepare('SELECT status FROM topic_slots WHERE slot_id=?').get(exam.turn.topicRoute.slotId).status, 'available');
  await f.memory.wrapSender(turn).sendTextBatch('private:U1', ['SYNTHETIC_VERIFIED_SUMMARY']);
  for (const table of ['raw_events', 'topic_slots', 'topic_slot_state', 'async_jobs']) {
    assert.doesNotMatch(JSON.stringify(f.memory.store.db.prepare(`SELECT * FROM ${table}`).all()), /SYNTHETIC_RAW_MAIL_BODY|SYNTHETIC_VERIFIED_SUMMARY/);
  }
  assert.equal(f.sent[0].chatKey, 'private:U1');
  const resumed = f.turn([f.entry('还是担心明天考试')]);
  assert.equal(resumed.turn.topicRoute.slotId, exam.turn.topicRoute.slotId);
  assert.match(JSON.stringify(resumed.prompt.store.recent('private:U1')), /EXAM_RUNTIME/);
});

test('only confirmed ordinary replies enter their original slot, without activating it after another topic arrives', async t => {
  const f = runtime(t);
  const { turn } = f.turn([f.entry('考试 SOURCE_FOR_REPLY')]);
  const image = f.turn([f.entry('看看图片')]);
  await f.memory.wrapSender(turn).sendTextBatch('private:U1', ['CONFIRMED_REPLY', 'CONFIRMED_SECOND_REPLY']);
  assert.equal(f.memory.store.db.prepare('SELECT slot_id FROM topic_focus').get().slot_id, image.turn.topicRoute.slotId);
  const back = f.turn([f.entry('考试')]);
  assert.match(JSON.stringify(back.prompt.store.recent('private:U1')), /CONFIRMED_REPLY/);
  assert.match(JSON.stringify(back.prompt.store.recent('private:U1')), /CONFIRMED_SECOND_REPLY/);
});

test('switching the live bot account fences an existing turn before context reads or delivery', async t => {
  const f = runtime(t);
  let currentBotId = identity.botId;
  const turn = f.memory.beginTurn(identity, { isCurrentIdentity: ctx => ctx.botId === currentBotId });
  f.memory.prepareTopicTurn(turn, [f.entry('考试 ACCOUNT_SWITCH_IN_FLIGHT')]);
  currentBotId = 'B2';
  assert.throws(() => f.memory.prepareTopicTurn(turn, [f.entry('继续考试')]), /DENIED/);
  await assert.rejects(f.memory.wrapSender(turn).sendTextBatch('private:U1', ['ACCOUNT_SWITCH_IN_FLIGHT']), /DENIED/);
  assert.equal(f.sent.length, 0);
});

test('actual generation retains same-chat recent history across topics and excludes unverified archives and other scopes', async t => {
  const [{ Orchestrator }, { ChatStore }, { SessionRegistry }, { DEFAULT_CONFIG, setRuntimeConfig }] = await Promise.all([
    import('../src/core/orchestrator.js'), import('../src/core/store.js'), import('../src/core/sessions.js'), import('../src/core/config.js')
  ]);
  const f = runtime(t);
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime.mode = 'active'; cfg.allow.private = ['101']; cfg.allow.groups = ['201', '202']; cfg.api.model = 'synthetic';
  cfg.api.baseUrl = 'https://model.invalid'; cfg.sticker.enabled = false;
  cfg.memoryV2 = { enabled: true, graduated: false };
  cfg.conversation.mode = 'lifecycle'; cfg.conversation.replyGuardEnabled = false;
  setRuntimeConfig(cfg);
  const store = new ChatStore(0, { dataDir: path.join(root, `chat-${++serial}`) });
  const sessions = new SessionRegistry();
  t.mock.method(sessions, 'update', () => {}); // keep this input fixture free of asynchronous archive writes
  const runner = new Orchestrator({ store, sessions, memoryV2: f.memory, stickers: {}, sender: f.memory.sender,
    onebot: { selfId: '900', selfNickname: 'synthetic-bot', getGroupInfo: async () => ({ group_name: 'Synthetic group' }) } });
  t.after(async () => { await runner.abortAll(); store.close(); });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(String(url), /^https:\/\/model\.invalid\//u);
    requests.push(JSON.parse(options.body));
    return Response.json({ choices: [{ message: { tool_calls: [{ id: `finish-${requests.length}`, type: 'function',
      function: { name: 'finish', arguments: '{}' } }] } }], usage: { total_tokens: 10 } });
  });
  const send = async (mid, text, { chatKey = 'private:101', content = text, replyTo = null, hasImages = false, ...extra } = {}) => {
    const [kind, peerId] = chatKey.split(':');
    await f.memory.handleIngress({ botId: String(runner.onebot.selfId), kind, peerId, actorId: extra.senderId || '101',
      platformId: mid, content, occurredAt: Date.now(), replyTo, hasImages });
    store.appendIncoming(chatKey, { mid, text, senderId: '101', senderName: 'Synthetic U1', ...extra });
    const count = requests.length;
    const result = await runner.wake(chatKey, { manual: true });
    assert.notEqual(result?.status, 'error');
    assert.ok(requests.length > count, 'fixture must reach the actual generation API');
    return JSON.stringify(requests.at(-1).messages);
  };
  const first = await send('GEN1', '明天考试 EXAM_ACTUAL_INPUT');
  assert.match(first, /EXAM_ACTUAL_INPUT/);
  const stale = store.updateLifecycleThread('private:101', { disposition: 'active', participantIds: ['101'] });
  store.appendThreadTurns('private:101', stale.threadId, 'stale-run', [
    { role: 'user', content: 'STALE_PROVIDER_MARKER EXAM_ACTUAL_INPUT' },
    { role: 'tool', tool_call_id: 'old-mail', content: 'SYNTHETIC_RAW_MAIL_BODY' }
  ]);
  const second = await send('GEN2', '帮我看看 IMAGE_ACTUAL_INPUT', { hasImages: true });
  assert.match(second, /IMAGE_ACTUAL_INPUT/);
  assert.match(second, /EXAM_ACTUAL_INPUT/);
  assert.doesNotMatch(second, /STALE_PROVIDER_MARKER|SYNTHETIC_RAW_MAIL_BODY/);
  const third = await send('GEN3', '还是担心明天考试');
  assert.match(third, /EXAM_ACTUAL_INPUT/);
  assert.match(third, /IMAGE_ACTUAL_INPUT/);
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM topic_slots').get().n, 2);
  assert.equal(store.getConversationThread('private:101'), null);
  const quoted = await send('GEN4', 'ENRICHED_UNAUTHORIZED_MARKER 嗯', { content: '嗯', replyTo: 'GEN1',
    reply: { messageId: 'GEN1', senderId: '101', text: 'ENRICHED_UNAUTHORIZED_MARKER' } });
  assert.match(quoted, /EXAM_ACTUAL_INPUT/);
  assert.doesNotMatch(quoted, /ENRICHED_UNAUTHORIZED_MARKER/);
  const group = await send('GROUP1', '考试 GROUP_A_ACTUAL', { chatKey: 'group:201' });
  assert.match(group, /GROUP_A_ACTUAL/);
  assert.doesNotMatch(group, /EXAM_ACTUAL_INPUT|IMAGE_ACTUAL_INPUT/);
  const otherGroup = await send('GROUP2', '考试 GROUP_B_ACTUAL', { chatKey: 'group:202' });
  assert.doesNotMatch(otherGroup, /GROUP_A_ACTUAL|EXAM_ACTUAL_INPUT/);
  runner.onebot.selfId = '901';
  const account = await send('ACCOUNT2', '考试 BOT_TWO_ACTUAL');
  assert.match(account, /BOT_TWO_ACTUAL/);
  assert.doesNotMatch(account, /EXAM_ACTUAL_INPUT|IMAGE_ACTUAL_INPUT|GROUP_A_ACTUAL/);
});
