import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-time-control-'));
process.env.QQ_AGENT_DATA_DIR = root;
const { DEFAULT_CONFIG, getConfig, setRuntimeConfig, updateConfig } = await import('../src/core/config.js');
const { createApp } = await import('../src/console/app.js');
const { chatCompletion, chatCompletionWithRetry } = await import('../src/llm/llm.js');
const { canRun } = await import('../src/core/access.js');
const { withTimeScope, watchTimeWindow } = await import('../src/core/time-gate.js');
const { testModelChat } = await import('../src/core/providers.js');
const { detectModelVision } = await import('../src/llm/vision-scan.js');
const { deepSeekSearch, customSearch } = await import('../src/llm/web-search.js');
after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

function fixture(t, mode = 'legacy') {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime.mode = 'active';
  cfg.allow.groups = ['1'];
  cfg.allow.private = ['2'];
  cfg.api.model = 'mock';
  cfg.api.baseUrl = 'https://model.invalid';
  cfg.sticker.enabled = false;
  // 这组用例数的是"时间门控放行了几次模型调用"：关掉「该回没发」的补救，
  // 否则私聊里只回正文的桩会多出一次纠正调用（该行为由 test/reply-guard.test.mjs 覆盖）
  cfg.conversation.replyGuardEnabled = false;
  cfg.conversation.mode = mode;
  cfg.wakeDelayMs = 100;
  cfg.wakeDelayMinMs = 100;
  cfg.wakeDelayMaxMs = 100;
  cfg.timeControl = {
    enabled: true, schedule: { mode: 'custom', windows: [] }, overrides: {}
  };
  setRuntimeConfig(cfg);
  const app = createApp({ log: () => {} });
  app.onebot.selfInfo = { user_id: 888, nickname: 'bot' };
  app.onebot.getGroupMemberInfo = async () => ({ nickname: 'member' });
  app.onebot.getGroupInfo = async () => ({ group_name: 'test' });
  let calls = 0;
  const bodies = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    calls += 1;
    bodies.push(options?.body);
    return Response.json({
      choices: [{ message: { content: 'Done' } }],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 }
    });
  };
  t.after(async () => { await app.stop(); globalThis.fetch = original; });
  const receive = (mid, privateChat = false) => app.onebot.onEvent({
    post_type: 'message', message_type: privateChat ? 'private' : 'group',
    ...(privateChat ? {} : { group_id: 1 }), user_id: privateChat ? 2 : 42,
    message_id: mid, sender: { user_id: privateChat ? 2 : 42, nickname: 'member' },
    time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text: `message ${mid}` } }]
  });
  return { cfg, app, receive, calls: () => calls, bodies };
}

test('app.stop waits for pending session writes before completing shutdown', async (t) => {
  setRuntimeConfig(structuredClone(DEFAULT_CONFIG));
  const app = createApp({ log: () => {} });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let stopping;
  let settled = false;
  t.after(() => stopping ?? app.stop());
  app.sessions.drain = async () => { entered.resolve(); await release.promise; };
  stopping = app.stop().then(() => { settled = true; });
  try {
    const first = await Promise.race([
      entered.promise.then(() => 'draining'),
      stopping.then(() => 'stopped')
    ]);
    assert.equal(first, 'draining', 'shutdown must reach and await the session writer');
    assert.equal(settled, false);
  } finally {
    release.resolve();
    await stopping;
  }
  assert.equal(settled, true);
});

test('private poke uses the sender for attribution and drops outgoing echoes', async (t) => {
  const { app } = fixture(t);
  const notify = (fields) => app.onebot.onEvent({
    post_type: 'notice', notice_type: 'notify', sub_type: 'poke', self_id: 888, user_id: 2, ...fields
  });
  const rows = () => app.store.recent('private:2', { limit: 500 });
  const before = rows().length;
  await notify({ sender_id: 888, target_id: 2 });
  assert.equal(rows().length, before);
  for (const fields of [{ sender_id: 2, target_id: 888 }, { target_id: 888 }]) {
    await notify(fields);
    const latest = rows().at(-1);
    assert.equal(latest.senderId, '2');
    assert.equal(latest.targetUserId, '888');
    assert.match(latest.text, /拍了拍你$/);
  }
  await notify({ sender_id: 2, target_id: 2 });
  assert.match(rows().at(-1).text, /拍了拍自己$/);
});

for (const mode of ['legacy', 'threaded', 'lifecycle']) {
  test(`${mode}: inactive messages and pokes are archived without AI or catch-up`, async (t) => {
    const { cfg, app, receive, calls } = fixture(t, mode);
    const before = app.sessions.listSummaries(100000).length;
    await receive(`${mode}-group`);
    await receive(`${mode}-private`, true);
    await app.onebot.onEvent({
      post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
      group_id: 1, user_id: 42, target_id: 888
    });
    assert.equal(app.store.findByMid('group:1', `${mode}-group`).state, 'acked');
    assert.equal(app.store.findByMid('private:2', `${mode}-private`).state, 'acked');
    assert.equal(app.store.unreadCount('group:1'), 0);
    assert.equal(app.orchestrator.forceWake('group:1'), false);
    await app.orchestrator.wake('group:1', { proactive: true });
    assert.deepEqual(await app.memoryV2.runMaintenance(), { processed: 0 });
    await assert.rejects(app.dailyMoments.runNow({ publish: false }), { code: 'TIME_CONTROL_INACTIVE' });
    await assert.rejects(app.sender.sendTextBatch('group:1', ['must not send']), /非活跃/);
    assert.equal(app.sessions.listSummaries(100000).length, before);
    assert.equal(calls(), 0);

    setRuntimeConfig({ ...cfg, timeControl: { ...cfg.timeControl, enabled: false } });
    await app.orchestrator.wake('group:1');
    assert.equal(calls(), 0, 'archived inactive messages must not trigger a catch-up');
    await receive(`${mode}-active`);
    await app.orchestrator.wake('group:1');
    assert.equal(calls(), 1);
    assert.ok(app.store.recent('group:1', { readOnly: true }).some((m) => m.mid === `${mode}-group`));
  });
}

test('per-chat override enables only its own AI requests, including tool scopes', async (t) => {
  const { cfg, app, receive, calls } = fixture(t);
  cfg.timeControl.overrides['private:2'] = { mode: 'always', windows: [] };
  setRuntimeConfig(cfg);
  await receive('override-group');
  await receive('override-private', true);
  assert.equal(canRun('group:1'), false);
  assert.equal(canRun('private:2'), true);
  await app.orchestrator.wake('private:2');
  assert.equal(calls(), 1);
  await assert.rejects(chatCompletion({ messages: [] }), { code: 'TIME_CONTROL_INACTIVE' });
  await withTimeScope('private:2', () => chatCompletion({ messages: [] }));
  assert.equal(calls(), 2);
});

test('inputs received while inactive remain record-only across an ingestion queue boundary', async (t) => {
  const { cfg, app, receive, calls } = fixture(t);
  const queued = receive('queued-while-inactive');
  setRuntimeConfig({ ...cfg, timeControl: { ...cfg.timeControl, enabled: false } });
  await queued;
  await app.orchestrator.wake('group:1');
  assert.equal(app.store.findByMid('group:1', 'queued-while-inactive').state, 'acked');
  assert.equal(calls(), 0);
});

test('master-off sends the same model payload as an absent time-control config', async (t) => {
  const { cfg, bodies } = fixture(t);
  const options = { messages: [{ role: 'user', content: 'same request' }], temperature: 0.2 };
  const legacy = { ...cfg };
  delete legacy.timeControl;
  setRuntimeConfig(legacy);
  await chatCompletion(options);
  setRuntimeConfig({ ...cfg, timeControl: {
    ...cfg.timeControl, enabled: false,
    overrides: { 'group:1': { mode: 'custom', windows: [] } }
  } });
  await withTimeScope('group:1', () => chatCompletion(options));
  assert.equal(bodies[0], bodies[1]);
});

test('global non-active hours block model tests, vision probes and token-based search', async (t) => {
  const { calls } = fixture(t);
  await assert.rejects(testModelChat({ baseUrl: 'https://model.invalid', model: 'mock' }), { code: 'TIME_CONTROL_INACTIVE' });
  await assert.rejects(detectModelVision({ baseUrl: 'https://model.invalid', model: 'mock' }), { code: 'TIME_CONTROL_INACTIVE' });
  await assert.rejects(deepSeekSearch('must not search'), { code: 'TIME_CONTROL_INACTIVE' });
  await assert.rejects(customSearch('must not search'), { code: 'TIME_CONTROL_INACTIVE' });
  await assert.rejects(chatCompletionWithRetry({ messages: [] }), { code: 'TIME_CONTROL_INACTIVE' });
  assert.equal(calls(), 0);
});

test('daily summary excludes inactive source conversations even when globally active', async (t) => {
  const { cfg, app, calls } = fixture(t);
  cfg.timeControl.schedule = { mode: 'always', windows: [] };
  cfg.timeControl.overrides['group:1'] = { mode: 'custom', windows: [] };
  // 这条验的是"群聊来源在非活跃时段被排除后，当天直接跳过、不调模型"；
  // 默认来源已改成 self（Self 本来就不收集群聊），所以要显式指定 group。
  cfg.dailyMoments.source = 'group';
  setRuntimeConfig(cfg);
  const result = await app.dailyMoments.runNow({ publish: false });
  assert.equal(result.record.groupCount, 0);
  assert.equal(calls(), 0);
});

test('daily scheduler defers an inactive due time without creating a model session', async (t) => {
  const { cfg, app, calls } = fixture(t);
  const now = Date.parse('2026-09-14T01:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  cfg.timeControl.schedule = { mode: 'deepseek-offpeak', windows: [] };
  cfg.dailyMoments.enabled = true;
  cfg.dailyMoments.hour = 9;
  cfg.dailyMoments.minute = 0;
  setRuntimeConfig(cfg);
  const before = app.dailyMoments.status().records.length;
  app.dailyMoments.start();
  t.mock.timers.tick(15000);
  await Promise.resolve();
  assert.equal(app.dailyMoments.status().records.length, before);
  assert.equal(app.dailyMoments.status().nextRunAt, Date.parse('2026-09-14T04:00:00Z') + 1);
  assert.equal(calls(), 0);
  app.dailyMoments.stop();
});

test('enabling time control cancels an in-flight request and prevents retry', async (t) => {
  const { cfg, app } = fixture(t);
  setRuntimeConfig({ ...cfg, timeControl: { ...cfg.timeControl, enabled: false } });
  app.store.appendIncoming('group:1', { mid: 'in-flight', text: 'test', senderId: '42' });
  let ready;
  const started = new Promise((resolve) => { ready = resolve; });
  let calls = 0;
  globalThis.fetch = async (_url, { signal }) => {
    calls++;
    ready();
    return new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    );
  };
  const running = app.orchestrator.wake('group:1');
  await started;
  setRuntimeConfig(cfg);
  await running;
  assert.equal(calls, 1);
  assert.equal(app.store.findByMid('group:1', 'in-flight').state, 'acked');
  assert.equal(app.store.getChatMeta('group:1').held, 0);
  assert.equal(app.orchestrator.runningChats.size, 0);
});

test('non-active boundary retires waiting input but preserves uncertain delivery', async (t) => {
  const { cfg, app, receive, calls } = fixture(t);
  setRuntimeConfig({ ...cfg, timeControl: { ...cfg.timeControl, enabled: false } });
  await receive('waiting');
  assert.equal(app.orchestrator.pendingWake.size, 1);
  const lease = app.store.claimUnread('group:1');
  const intent = app.store.beginSend('group:1', lease.id, { text: 'unknown' });
  app.store.finishSend(intent, { error: 'connection lost' });
  app.store.failLease(lease.id, 'uncertain');
  await receive('pending-before-close');
  setRuntimeConfig(cfg);
  assert.equal(app.orchestrator.pendingWake.size, 0);
  assert.equal(app.store.findByMid('group:1', 'pending-before-close').state, 'acked');
  assert.equal(app.store.findByMid('group:1', 'waiting').state, 'held');
  assert.equal(calls(), 0);
});

test('watcher fires exactly at closing boundary and disabled rules do not fire', (t) => {
  const now = Date.parse('2026-09-14T00:59:59Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.timeControl.enabled = true;
  setRuntimeConfig(cfg);
  const stopped = [];
  const release = watchTimeWindow((error) => stopped.push(error), 'group:1');
  t.after(release);
  t.mock.timers.tick(999);
  assert.equal(stopped.length, 0);
  t.mock.timers.tick(1);
  assert.equal(stopped[0]?.code, 'TIME_CONTROL_INACTIVE');
  setRuntimeConfig({ ...cfg, timeControl: { ...cfg.timeControl, enabled: false } });
  const releaseOff = watchTimeWindow(() => assert.fail('disabled watcher fired'), 'group:1');
  t.after(releaseOff);
  t.mock.timers.tick(3600000);
});

test('config validation and override removal preserve the master-off default', () => {
  setRuntimeConfig(structuredClone(DEFAULT_CONFIG));
  assert.equal(getConfig().timeControl.enabled, false);
  updateConfig({ timeControl: { overrides: { 'group:1': { mode: 'always' } } } });
  assert.equal(getConfig().timeControl.overrides['group:1'].mode, 'always');
  updateConfig({ timeControl: { overrides: { __replace__: {} } } });
  assert.deepEqual(getConfig().timeControl.overrides, {});
  assert.throws(() => updateConfig({ timeControl: { schedule: { mode: 'typo' } } }));
  assert.equal(getConfig().timeControl.schedule.mode, 'deepseek-offpeak');
});
