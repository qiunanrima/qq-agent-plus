// Full app, OneBot ingress, authenticated HTTP, real approval queue, model
// adapter and sender. Only loopback HTTP is real; every remote transport is fake.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const temp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Temp', 'opencode');
fs.mkdirSync(temp, { recursive: true });
const root = fs.mkdtempSync(path.join(temp, 'memory-v2-work-http-'));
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

test('composed HTTP host resumes isolated work after real approval and restart, keeps mail private and fences final writes', { timeout: 30000 }, async t => {
  const localFetch = globalThis.fetch, logs = [], models = [], sends = [], writes = [];
  let app, origin, serial = 100, round = 0, allowed = true, fence = null;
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
    const body = JSON.parse(options.body); models.push(body); round++;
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
    return Response.json({ model: 'reported-work-model', choices: [{ message }],
      usage: { prompt_tokens: 80, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 50 } } });
  });
  const request = async (method, route, body, auth = true) => {
    const result = await localFetch(origin + route, { method, headers: { connection: 'close',
      'content-type': 'application/json', ...(auth ? { 'x-console-token': token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: result.status, body: await result.json() };
  };
  const boot = async () => {
    app = createApp({ log: (...args) => logs.push(args.join(' ')), memoryV2Adapters: {
      authorize: ({ context }) => allowed && context.actorId === '10001',
      readMail: async () => [{ id: 'synthetic-mail', summary: privateBody }],
      work: { requestApproval: args => { const pending = requestCliApproval(args); published.resolve(); return pending; },
        tools: { 'mail.send': { description: 'Synthetic send with explicit final approval', risk: 'L2', version: '1', deterministic: true,
          parameters: { type: 'object', properties: { to: { type: 'string' }, body: { type: 'string' }, attachments: { type: 'array' } } },
          validate: args => { object(args, ['to', 'body', 'attachments']); return args; },
          resolve: ({ ownerId }) => ({ ownerId, resource: 'mail:inbox', action: 'mail.send', private: true, revision: '1' }),
          execute: async input => { fence?.(); input.beforeCall(); writes.push(input.args);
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
    app.onebot.sendText = async (kind, id, text) => { sends.push({ kind, id, text }); return { message_id: ++serial }; };
    app.orchestrator.onIncoming = () => {};
    origin = `http://127.0.0.1:${await app.start()}`;
    clearInterval(app.orchestrator.retryTimer); app.orchestrator.stopReminderLoop();
  };
  t.after(async () => { await app?.stop(); fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(root + '.memory-v2-deletions', { recursive: true, force: true });
    fs.rmSync(root + '.memory-v2-deletions-work', { recursive: true, force: true });
    fs.rmSync(root + '.memory-v2-deletions-evolution', { recursive: true, force: true }); });
  const identity = (kind = 'private', actorId = '10001') => ({ botId: '88888', kind, peerId: kind === 'private' ? actorId : '1', actorId });
  const ingress = async (text, kind = 'private', actorId = '10001') => {
    const mid = ++serial;
    await app.onebot.onEvent({ post_type: 'message', message_type: kind, user_id: Number(actorId),
      ...(kind === 'group' ? { group_id: 1 } : {}), sender: { user_id: Number(actorId), nickname: 'Synthetic actor' },
      message_id: mid, time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] });
    return app.memoryV2.store.db.prepare('SELECT * FROM raw_events WHERE platform_id=?').get(String(mid));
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
  await app.stop(); await boot();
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
    fence = () => {
      if (kind === 'account') app.onebot.selfInfo = { user_id: 99999 };
      if (kind === 'pause') app.orchestrator.paused = true;
      if (kind === 'permission') allowed = false;
    };
    assert.notEqual((await operate('task.run', { runId })).body.result.status, 'completed');
    assert.equal(writes.length, 1);
    fence = null; allowed = true; app.orchestrator.paused = false; app.onebot.selfInfo = { user_id: 88888 };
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
