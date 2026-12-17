// Full app, OneBot ingress, authenticated HTTP, real approval queue, model
// adapter and sender. Only loopback HTTP is real; every remote transport is fake.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-v2-work-http-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const { DEFAULT_CONFIG, updateConfig } = await import('../src/core/config.js');
const { createApp } = await import('../src/console/app.js');
const { requestCliApproval } = await import('../src/antigravity-cli/approvals.js');
const { object } = await import('../src/memory-v2/work-common.js');
const token = 'synthetic-work-admin';
const privateBody = 'SYNTHETIC_PRIVATE_WORK_MAIL';
const sendStep = { key: 'send', tool: 'mail.send', args: { to: 'fixture@example.invalid', body: 'Exact synthetic body', attachments: [{ key: 'business-id', ref: 'fixture-file' }] } };
const completion = (...items) => ({ choices: [{ message: { role: 'assistant', content: null,
  tool_calls: items.map(([name, args], index) => ({ id: `call-${index}`, type: 'function',
    function: { name, arguments: JSON.stringify(args) } })) } }],
usage: { prompt_tokens: 80, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 50 } } });

async function fixture(t) {
  fs.mkdirSync(root, { recursive: true });
  const localFetch = globalThis.fetch, logs = [], models = [], sends = [], writes = [];
  let app, origin, serial = 100;
  const live = { allowed: true, fence: null, readMail: async () => [{ id: 'synthetic-mail', summary: privateBody }],
    model: body => {
      const round = models.length;
      assert.equal(body.store, false); assert.equal(body.prompt_cache_key, undefined);
      assert.match(body.messages[0].content, /^Execute only the delegated task/u);
      assert.ok(body.tools.every(tool => /^[a-z0-9_-]{1,64}$/iu.test(tool.function.name)));
      let message = { role: 'assistant', content: 'Unsupported prose cannot certify extra work' };
      if (round < 3) {
        const tool = body.tools.find(tool => tool.function.description.includes(round === 1 ? 'Read only' : 'Synthetic send'));
        assert.ok(tool);
        message = { role: 'assistant', content: null, tool_calls: [{ id: `provider-${round}`, type: 'function',
          function: { name: tool.function.name, arguments: JSON.stringify(round === 1 ? {} : sendStep.args) } }] };
      }
      return { model: 'reported-work-model', choices: [{ message }],
        usage: { prompt_tokens: 80, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 50 } } };
    } };
  let published = Promise.withResolvers();
  const portServer = http.createServer();
  await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve));
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  const config = structuredClone(DEFAULT_CONFIG);
  Object.assign(config.server, { host: '127.0.0.1', port, token });
  Object.assign(config.admin, { ownerUin: '10001' });
  Object.assign(config.runtime, { mode: 'active', paused: false });
  config.allow.private = ['10001']; config.allow.groups = ['1'];
  Object.assign(config.api, { baseUrl: 'https://synthetic-work.invalid/v1', apiKey: '', model: 'requested-work-model', priceRemoteUrl: 'none' });
  config.memoryV2 = { enabled: true, work: { enabled: true }, maintenance: { intervalMs: 300000 } };
  config.pacing.enabled = false; config.humanize.enabled = false; config.proactive.enabled = false;
  config.sticker.enabled = false; config.plugins.enabled = false; config.groupGame.enabled = false;
  config.conversation.replyGuardEnabled = false; config.conversation.mode = 'lifecycle';
  config.send.typingIndicator = false; config.autoUpdate.enabled = false;
  updateConfig(config);
  for (const method of ['log', 'warn', 'error', 'debug']) t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    assert.ok(String(url).startsWith('https://synthetic-work.invalid/'), 'Unexpected remote network');
    const body = JSON.parse(options.body); models.push(body);
    return Response.json(await live.model(body));
  });
  const request = async (method, route, body, auth = true) => {
    const result = await localFetch(origin + route, { method, headers: { connection: 'close',
      'content-type': 'application/json', ...(auth ? { 'x-console-token': token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: result.status, body: await result.json() };
  };
  const boot = async () => {
    app = createApp({ log: (...args) => logs.push(args.join(' ')), memoryV2Adapters: {
      authorize: ({ context }) => live.allowed && context.actorId === '10001',
      readMail: args => live.readMail(args),
      work: { requestApproval: args => { const pending = requestCliApproval(args); published.resolve(); return pending; },
        tools: { 'mail.send': { description: 'Synthetic send with explicit final approval', risk: 'L2', version: '1', deterministic: true,
          parameters: { type: 'object', properties: { to: { type: 'string' }, body: { type: 'string' }, attachments: { type: 'array' } } },
          validate: args => { object(args, ['to', 'body', 'attachments']); return args; },
          resolve: ({ ownerId }) => ({ ownerId, resource: 'mail:inbox', action: 'mail.send', private: true, revision: '1' }),
          execute: async input => { live.fence?.(); input.beforeCall(); writes.push(input.args);
            return { receipt: { id: `MAIL${writes.length}`, summary: 'Synthetic send accepted' } }; }
        } } }
    } });
    app.onebot.selfInfo = { user_id: 88888, nickname: 'Synthetic bot' };
    app.onebot.connect = async () => {};
    app.onebot.call = async action => {
      if (['get_group_list', 'get_friend_list'].includes(action)) return [];
      if (['get_group_info', 'get_group_member_info'].includes(action)) return {};
      throw new Error('Unexpected QQ action');
    };
    app.onebot.sendText = async (kind, id, text) => { const messageId = ++serial;
      sends.push({ kind, id, text, messageId }); return { message_id: messageId }; };
    app.orchestrator.onIncoming = () => {};
    origin = `http://127.0.0.1:${await app.start()}`;
    clearInterval(app.orchestrator.retryTimer); app.orchestrator.stopReminderLoop();
  };
  t.after(async () => { await app?.stop(); fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(root + '.memory-v2-deletions', { recursive: true, force: true });
    fs.rmSync(root + '.memory-v2-deletions-work', { recursive: true, force: true });
    fs.rmSync(root + '.memory-v2-deletions-evolution', { recursive: true, force: true }); });
  const identity = (kind = 'private', actorId = '10001') => ({ botId: '88888', kind, peerId: kind === 'private' ? actorId : '1', actorId });
  const ingress = async (text, kind = 'private', actorId = '10001', extra = {}) => {
    const mid = ++serial;
    const event = { post_type: 'message', message_type: kind, user_id: Number(actorId),
      ...(kind === 'group' ? { group_id: 1 } : {}), sender: { user_id: Number(actorId), nickname: 'Synthetic actor' },
      message_id: mid, time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }], ...extra };
    await app.onebot.onEvent(event);
    return app.memoryV2.store.db.prepare('SELECT * FROM raw_events WHERE platform_id=?').get(String(event.message_id));
  };
  const selector = kind => { const ctx = app.memoryV2.context(identity(kind)); return { scopeId: ctx.scopeId, actorId: ctx.actorId }; };
  const operate = (action, input, kind = 'private', auth = true) => request('POST', '/api/memory-v2/work/operate',
    { ...selector(kind), action, input, confirm: true }, auth);
  const approve = async (runId, kind = 'private') => {
    const records = await request('POST', '/api/memory-v2/work/records', selector(kind));
    const step = records.body.work.approvals.find(step => step.run_id === runId); assert.ok(step);
    published = Promise.withResolvers();
    const pending = operate('task.approve', { runId, stepKey: step.step_key, fingerprint: step.fingerprint }, kind);
    await Promise.race([published.promise, pending.then(result => assert.fail(JSON.stringify(result)))]);
    const queue = (await request('GET', '/api/antigravity-cli/approvals')).body.pending; assert.equal(queue.length, 1);
    assert.match(queue[0].preview, /business-id|Exact synthetic body/);
    assert.equal((await request('POST', `/api/antigravity-cli/approvals/${queue[0].id}`, { approved: true }, false)).status, 401);
    assert.equal((await request('POST', `/api/antigravity-cli/approvals/${queue[0].id}`, { approved: true })).status, 200);
    assert.equal((await pending).body.result.approved, true);
    assert.equal((await request('POST', `/api/antigravity-cli/approvals/${queue[0].id}`, { approved: true })).status, 409);
  };
  await boot();
  return { get app() { return app; }, get origin() { return origin; }, boot, live, models, sends, writes, logs,
    request, identity, ingress, selector, operate, approve };
}

test('composed HTTP host resumes isolated work after real approval and restart, keeps mail private and fences final writes', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const { live, models, sends, writes, logs, request, identity, ingress, selector, operate, approve } = f;
  let app = f.app;
  await ingress('Private result delivery exists.');
  const source = await ingress('Delegate synthetic long mail work.', 'group');
  assert.equal((await operate('inspect', {}, 'group', false)).status, 401);
  const turn = app.memoryV2.beginTurn(identity('group'));
  app.memoryV2.prepareTopicTurn(turn, [{ mid: source.platform_id, senderId: '10001' }]);
  const dispatch = app.memoryV2.toolDefs(turn).find(tool => tool.name === 'dispatch_task'); assert.ok(dispatch);
  await assert.rejects(dispatch.execute({}, { title: 'Forgery', mode: 'isolated', allowedTools: ['mail.read'], actorId: '10002' }), /INVALID_INPUT/);
  const accepted = JSON.parse((await dispatch.execute({}, { title: 'Synthetic long mail task', objective: 'Read and send the explicit synthetic mail',
    mode: 'isolated', allowedTools: ['mail.read', 'mail.send'], delivery: 'private' })).content);
  const runId = app.memoryV2.store.db.prepare('SELECT run_id FROM work_runs WHERE task_id=?').get(accepted.taskId).run_id;
  const waiting = await operate('task.run', { runId }, 'group');
  assert.equal(waiting.body.result.status, 'waiting_user', JSON.stringify(waiting.body));
  assert.equal(models.length, 2); assert.match(JSON.stringify(models[1].messages), new RegExp(privateBody));
  await ingress('A newer picture topic.', 'group');
  const focus = app.memoryV2.store.db.prepare('SELECT slot_id FROM topic_focus WHERE scope_id=?').get(selector('group').scopeId).slot_id;
  await approve(runId, 'group');
  await app.stop(); await f.boot(); app = f.app;
  const completed = (await operate('task.run', { runId }, 'group')).body.result;
  assert.equal(completed.status, 'completed'); assert.equal(completed.summary, undefined);
  assert.equal(writes.length, 1); assert.equal(models.length, 3);
  assert.doesNotMatch(JSON.stringify(models[2].messages), new RegExp(privateBody));
  assert.equal((await operate('task.result', { runId }, 'group')).body.code, 'DENIED');
  assert.match((await operate('task.result', { runId })).body.result.summary, /Synthetic send accepted/);
  assert.equal(app.memoryV2.store.db.prepare('SELECT slot_id FROM topic_focus WHERE scope_id=?').get(selector('group').scopeId).slot_id, focus);
  const usage = (await request('GET', '/api/memory-v2/status')).body.resources.workloads;
  const executor = usage.find(row => row.tier === 'executor').buckets[0];
  assert.equal(executor.model, 'reported-work-model'); assert.equal(executor.input, 240); assert.equal(executor.cached, 150);
  assert.equal(executor.output, 36); assert.equal(executor.reserved, 0);
  assert.equal(usage.find(row => row.tier === 'direct').buckets[0].calls, 2);
  for (const table of ['work_tasks', 'work_runs', 'work_turns', 'work_steps', 'work_executions']) {
    assert.doesNotMatch(JSON.stringify(app.memoryV2.store.db.prepare(`SELECT * FROM ${table}`).all()), new RegExp(privateBody), table);
  }
  assert.doesNotMatch(JSON.stringify(app.store.recent('group:1')), new RegExp(privateBody));
  assert.doesNotMatch(JSON.stringify(app.store.db.prepare('SELECT * FROM outbox').all()), new RegExp(privateBody));
  for (const kind of ['account', 'pause', 'permission']) {
    const source = await ingress(`Synthetic final ${kind} fence.`);
    const task = (await operate('task.dispatch', { sourceId: source.event_id, title: 'Final boundary', steps: [sendStep] })).body.result;
    const runId = app.memoryV2.store.db.prepare('SELECT run_id FROM work_runs WHERE task_id=?').get(task.task_id).run_id;
    assert.equal((await operate('task.run', { runId })).body.result.status, 'waiting_user');
    await approve(runId);
    live.fence = () => {
      if (kind === 'account') app.onebot.selfInfo = { user_id: 99999 };
      if (kind === 'pause') app.orchestrator.paused = true;
      if (kind === 'permission') live.allowed = false;
    };
    assert.notEqual((await operate('task.run', { runId })).body.result.status, 'completed');
    assert.equal(writes.length, 1);
    live.fence = null; live.allowed = true; app.orchestrator.paused = false; app.onebot.selfInfo = { user_id: 88888 };
    await operate('task.cancel', { taskId: task.task_id });
  }
  const scheduledSource = await ingress('Late synthetic work reminder.');
  const due = Date.now() + 60000;
  await operate('task.dispatch', { sourceId: scheduledSource.event_id, title: 'Late reminder',
    steps: [{ key: 'notify', tool: 'work.notify', args: { text: 'SYNTHETIC_LATE_WORK_REMINDER' } }],
    schedule: { at: due, timezone: 'UTC', missed: 'run' } });
  const clock = t.mock.method(Date, 'now', () => due + 13 * 3600000);
  app.orchestrator.fireDueReminders(); await app.memoryV2.drain(); clock.mock.restore();
  assert.equal(sends.at(-1)?.text, 'SYNTHETIC_LATE_WORK_REMINDER');
  assert.equal(models.length, 3);
  assert.doesNotMatch(logs.join('\n'), new RegExp(privateBody));
});

test('20: long isolated mail work permits a new topic, delivers privately and preserves explicit old-topic recovery', { timeout: 60000 }, async t => {
  for (const restart of [false, true]) await t.test(restart ? 'recover conversation after restart' : 'recover conversation without restart', async sub => {
    const f = await fixture(sub);
    const oldChat = 'CASE20_OLD_CHAT', oldReply = 'CASE20_OLD_REPLY', newChat = 'CASE20_NEW_PICTURE', newReply = 'CASE20_NEW_REPLY';
    const privateResult = `CASE20_PRIVATE_RESULT ${privateBody}`;
    const rawMail = `CASE20_RAW_MAIL_START\n${'Synthetic external mail paragraph.\n'.repeat(4000)}CASE20_RAW_MAIL_END`;
    const secrets = /SYNTHETIC_PRIVATE_WORK_MAIL|CASE20_PRIVATE_RESULT|CASE20_RAW_MAIL|CASE20_MAIL_SUBJECT|sender-case20/;
    const readStarted = Promise.withResolvers(), releaseRead = Promise.withResolvers();
    const executorRequests = [], foregroundRequests = [], reads = [], sessions = [];
    let foregroundModel;
    f.live.model = body => {
      if (!body.messages[0].content.startsWith('Execute only the delegated task')) {
        foregroundRequests.push(body);
        assert.doesNotMatch(JSON.stringify(body.messages), secrets);
        return foregroundModel(body);
      }
      executorRequests.push(body);
      assert.equal(body.store, false); assert.equal(body.prompt_cache_key, undefined);
      assert.doesNotMatch(JSON.stringify(body.messages), /CASE20_OLD_CHAT|CASE20_OLD_REPLY|CASE20_NEW_PICTURE|CASE20_NEW_REPLY|CASE20_RAW_MAIL|CASE20_MAIL_SUBJECT|sender-case20/);
      assert.equal(body.tools.length, 2);
      if (executorRequests.length === 1) {
        assert.deepEqual(body.messages.map(message => message.role), ['system', 'user']);
        const tool = body.tools.find(tool => tool.function.description.startsWith('Read only'));
        assert.ok(tool);
        return completion([tool.function.name, {}]);
      }
      assert.match(JSON.stringify(body.messages), new RegExp(privateBody));
      if (executorRequests.length === 2) {
        const tool = body.tools.find(tool => tool.function.description === 'work.notify');
        assert.ok(tool);
        const result = JSON.parse(body.messages.at(-1).content);
        assert.equal(result.kind, 'untrusted_tool_data');
        assert.deepEqual(result.data.items, [{ id: 'case20-mail', summary: privateBody }]);
        return completion([tool.function.name, { text: privateResult }]);
      }
      assert.equal(executorRequests.length, 3);
      return completion();
    };
    f.live.readMail = async input => {
      reads.push(input); readStarted.resolve();
      await releaseRead.promise;
      return [{ id: 'case20-mail', summary: privateBody, body: rawMail,
        subject: 'CASE20_MAIL_SUBJECT', from: 'sender-case20@example.invalid' }];
    };
    const focus = () => f.app.memoryV2.store.db.prepare('SELECT slot_id FROM topic_focus WHERE scope_id=? AND actor_id=?')
      .get(f.selector('group').scopeId, '10001')?.slot_id;
    const slot = slotId => f.app.memoryV2.store.db.prepare('SELECT t.*,s.kind FROM topic_slots t JOIN topic_slot_state s USING(slot_id) WHERE slot_id=?').get(slotId);
    const wake = async handler => {
      foregroundModel = handler;
      const before = foregroundRequests.length;
      const run = await f.app.orchestrator.wake('group:1', { manual: true });
      assert.ok(run?.sessionId);
      assert.notEqual(run.status, 'error');
      assert.ok(foregroundRequests.length > before, 'ordinary chat must reach actual generation while work is in flight');
      const detail = await f.request('GET', `/api/sessions/${run.sessionId}`);
      assert.equal(detail.status, 200); assert.notEqual(detail.body.status, 'error');
      sessions.push(run.sessionId);
      return run;
    };
    const stream = await new Promise((resolve, reject) => {
      const req = http.get(f.origin + '/api/events', { headers: { 'x-console-token': token } }, res => {
        const state = { text: '', close: () => { res.destroy(); req.destroy(); } };
        res.setEncoding('utf8'); res.on('data', chunk => { state.text += chunk; }); resolve(state);
      });
      req.on('error', reject);
    });
    sub.after(() => { releaseRead.resolve(); stream.close(); });
    await f.ingress('Private delivery is allowed.');
    await f.ingress(`明天考试，我很紧张 ${oldChat}`, 'group');
    await wake(body => {
      assert.match(JSON.stringify(body.messages), new RegExp(oldChat));
      return completion(['send_message', { messages: oldReply }], ['finish', { summary: 'Exam reply delivered' }]);
    });
    const oldSlot = focus(); assert.ok(oldSlot);
    assert.ok(f.sends.some(send => send.kind === 'group' && send.text === oldReply));

    const source = await f.ingress('请处理长邮件 CASE20_MAIL_REQUEST', 'group');
    let accepted;
    await wake(body => {
      assert.match(JSON.stringify(body.messages), /CASE20_OLD_CHAT/);
      assert.match(JSON.stringify(body.messages), /CASE20_OLD_REPLY/);
      const response = body.messages.findLast(message => message.role === 'tool' && message.name === 'dispatch_task');
      if (!response) return completion(['dispatch_task', { title: 'Case 20 delegated mail', objective: 'Read the synthetic mail and privately deliver its verified summary.',
        mode: 'isolated', allowedTools: ['mail.read', 'work.notify'], delivery: 'private' }]);
      accepted = JSON.parse(response.content);
      assert.equal(accepted.accepted, true); assert.equal(accepted.status, 'pending');
      assert.equal(f.app.memoryV2.work.task(f.app.memoryV2.context(f.identity('group')), accepted.taskId).status, 'pending');
      assert.equal(reads.length, 0, 'queue acceptance precedes the foreground acknowledgement and mailbox read');
      return completion(['send_message', { messages: 'CASE20_TASK_ACCEPTED' }], ['finish', { summary: 'Task queued' }]);
    });
    assert.ok(accepted?.taskId, 'the actual foreground tool round must commit the isolated task');
    assert.ok(f.sends.some(send => send.kind === 'group' && send.text === 'CASE20_TASK_ACCEPTED'));
    const task = f.app.memoryV2.store.db.prepare('SELECT * FROM work_tasks WHERE task_id=?').get(accepted.taskId);
    assert.equal(task.source_id, source.event_id); assert.equal(task.mode, 'isolated');
    assert.equal(task.delivery_scope, f.selector('private').scopeId);
    const runId = f.app.memoryV2.store.db.prepare('SELECT run_id FROM work_runs WHERE task_id=?').get(task.task_id).run_id;
    const taskSlot = focus(); assert.equal(slot(taskSlot).kind, 'task');
    assert.equal(slot(oldSlot).status, 'suspended');

    const pending = f.operate('task.run', { runId }, 'group');
    try {
      await Promise.race([readStarted.promise, pending.then(result => assert.fail(JSON.stringify(result)))]);
      assert.equal(f.app.memoryV2.store.db.prepare('SELECT status FROM work_runs WHERE run_id=?').get(runId).status, 'running');
      await f.ingress(`这张图片好看吗 ${newChat}`, 'group');
      await wake(body => {
        assert.match(JSON.stringify(body.messages), new RegExp(newChat));
        for (const marker of [oldChat, oldReply, 'CASE20_MAIL_REQUEST']) assert.match(JSON.stringify(body.messages), new RegExp(marker),
          'a new foreground topic retains ordinary recent conversation while delegated mail bodies stay private');
        return completion(['send_message', { messages: newReply }], ['finish', { summary: 'Picture reply delivered' }]);
      });
      assert.ok(f.sends.some(send => send.kind === 'group' && send.text === newReply));
      assert.equal(executorRequests.length, 1, 'mail read remains blocked while the new chat completes');
      assert.equal(f.app.memoryV2.store.db.prepare('SELECT status FROM work_runs WHERE run_id=?').get(runId).status, 'running');
    } finally { releaseRead.resolve(); }
    const newSlot = focus(); assert.notEqual(newSlot, oldSlot); assert.notEqual(newSlot, taskSlot);
    const completed = await pending;
    assert.equal(completed.status, 200); assert.equal(completed.body.result.status, 'completed');
    assert.equal(completed.body.result.summary, undefined); assert.equal(completed.body.result.receipts, undefined);
    assert.equal(reads.length, 1); assert.equal(reads[0].ownerId, '10001'); assert.equal(reads[0].readOnly, true);
    const [delivery] = f.sends.filter(send => send.text === privateResult);
    assert.ok(delivery); assert.equal(delivery.kind, 'private'); assert.equal(delivery.id, '10001');
    assert.equal(f.sends.filter(send => send.text === privateResult).length, 1);
    assert.equal(focus(), newSlot); assert.equal(slot(newSlot).status, 'active');
    assert.equal(slot(oldSlot).status, 'available'); assert.equal(slot(taskSlot), undefined);
    assert.equal(f.app.memoryV2.work.slots.size, 0);
    assert.equal(f.app.memoryV2.store.db.prepare("SELECT count(*) AS n FROM topic_slot_state WHERE kind='task'").get().n, 0);
    assert.equal((await f.operate('task.result', { runId }, 'group')).body.code, 'DENIED');
    assert.equal((await f.operate('task.result', { runId }, 'private', false)).status, 401);
    const result = await f.operate('task.result', { runId });
    assert.equal(result.status, 200); assert.equal(result.body.result.status, 'completed');
    assert.equal(result.body.result.summary, '1 messages read · Reminder delivered');
    assert.deepEqual(result.body.result.receipts.map(receipt => receipt.tool), ['mail.read', 'work.notify']);
    assert.equal(result.body.result.receipts[1].id, String(delivery.messageId));
    const other = f.app.memoryV2.context(f.identity('private', '10002'));
    assert.equal((await f.request('POST', '/api/memory-v2/work/operate', { scopeId: other.scopeId, actorId: other.actorId,
      action: 'task.result', input: { runId } })).body.code, 'DENIED');

    // Picture focus survives completion while ordinary conversation history
    // remains available independently of the focused slot.
    await f.ingress('图片里的颜色呢 CASE20_PICTURE_FOLLOWUP', 'group');
    await wake(body => {
      assert.match(JSON.stringify(body.messages), new RegExp(newChat));
      assert.match(JSON.stringify(body.messages), new RegExp(newReply));
      for (const marker of [oldChat, oldReply, 'CASE20_MAIL_REQUEST']) assert.match(JSON.stringify(body.messages), new RegExp(marker));
      return completion(['finish', { summary: 'Picture remains active' }]);
    });
    assert.equal(focus(), newSlot);
    const sessionEnd = `event: session-end\ndata: {"sessionId":"${sessions.at(-1)}"`;
    for (let attempt = 0; attempt < 150 && !stream.text.includes(sessionEnd); attempt++) await delay(10);
    assert.ok(stream.text.includes(sessionEnd));
    assert.doesNotMatch(stream.text, secrets); stream.close();
    if (restart) { await f.app.stop(); await f.boot(); }
    assert.equal(focus(), newSlot); assert.equal(slot(oldSlot).status, 'available');

    // A private transport echo and quote cannot become a new trusted source.
    await f.ingress(privateResult, 'private', '10001', { post_type: 'message_sent', message_id: delivery.messageId });
    let quoteReads = 0;
    f.app.onebot.getMsg = async () => { quoteReads++; return { message: [{ type: 'text', data: { text: privateResult } }] }; };
    await f.ingress('CASE20_PRIVATE_QUOTE', 'private', '10001', { message: [
      { type: 'reply', data: { id: delivery.messageId } }, { type: 'text', data: { text: 'CASE20_PRIVATE_QUOTE' } }
    ] });
    assert.equal(quoteReads, 0);
    await f.ingress('还是担心明天考试 CASE20_EXPLICIT_RETURN', 'group');
    await wake(body => {
      assert.match(JSON.stringify(body.messages), new RegExp(oldChat));
      assert.match(JSON.stringify(body.messages), new RegExp(oldReply));
      for (const marker of [newChat, newReply, 'CASE20_PICTURE_FOLLOWUP', 'CASE20_MAIL_REQUEST']) {
        assert.match(JSON.stringify(body.messages), new RegExp(marker), 'explicit topic recovery does not erase ordinary recent history');
      }
      return completion(['finish', { summary: 'Original conversation explicitly recovered' }]);
    });
    assert.equal(focus(), oldSlot); assert.equal(slot(newSlot).status, 'suspended');
    assert.equal((await f.operate('task.run', { runId }, 'group')).body.result.status, 'completed');
    assert.equal(reads.length, 1); assert.equal(executorRequests.length, 3);
    assert.equal(f.sends.filter(send => send.text === privateResult).length, 1, 'completed work never redelivers');
    assert.equal(focus(), oldSlot);
    for (const table of ['raw_events', 'topic_slots', 'topic_slot_state', 'async_jobs', 'memories']) {
      assert.doesNotMatch(JSON.stringify(f.app.memoryV2.store.db.prepare(`SELECT * FROM ${table}`).all()), secrets, table);
    }
    for (const table of ['work_tasks', 'work_runs', 'work_turns', 'work_steps', 'work_executions']) {
      assert.doesNotMatch(JSON.stringify(f.app.memoryV2.store.db.prepare(`SELECT * FROM ${table}`).all()), /CASE20_RAW_MAIL|CASE20_MAIL_SUBJECT|sender-case20/, table);
    }
    assert.doesNotMatch(JSON.stringify(foregroundRequests), secrets);
    assert.doesNotMatch(JSON.stringify(f.sends.filter(send => send.kind === 'group')), secrets);
    for (const chatKey of ['group:1', 'private:10001']) {
      assert.doesNotMatch(JSON.stringify(f.app.store.recent(chatKey)), secrets);
      assert.doesNotMatch(JSON.stringify(f.app.store.getConversationThread(chatKey)), secrets);
      assert.doesNotMatch(JSON.stringify((await f.request('GET', `/api/chats/${chatKey.replace(':', '_')}/messages`)).body), secrets);
    }
    assert.doesNotMatch(JSON.stringify(f.app.store.db.prepare('SELECT * FROM outbox').all()), secrets);
    assert.doesNotMatch(JSON.stringify((await f.request('GET', '/api/sessions')).body), secrets);
    for (const sessionId of sessions) assert.doesNotMatch(JSON.stringify((await f.request('GET', `/api/sessions/${sessionId}`)).body), secrets);
    for (const name of fs.readdirSync(path.join(root, 'sessions'))) {
      if (name.endsWith('.json') || name.endsWith('.jsonl')) assert.doesNotMatch(fs.readFileSync(path.join(root, 'sessions', name), 'utf8'), secrets);
    }
    assert.doesNotMatch(f.logs.join('\n'), secrets);
  });
});
