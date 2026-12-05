import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const temp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Temp', 'opencode');
fs.mkdirSync(temp, { recursive: true });
const root = fs.mkdtempSync(path.join(temp, 'memory-v2-work-host-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
const { MemoryV2 } = await import('../src/memory-v2/index.js');
const { normalizeMemoryV2Config } = await import('../src/memory-v2/config.js');
const { registerMemoryV2Routes } = await import('../src/memory-v2/routes.js');
const { createRouter } = await import('../src/console/router.js');
const { ReminderStore } = await import('../src/core/reminders.js');
const { ChatStore } = await import('../src/core/store.js');
const { EffectLedger } = await import('../src/core/effects.js');
const { listCliApprovals, decideCliApproval } = await import('../src/antigravity-cli/approvals.js');
const { object } = await import('../src/memory-v2/work-common.js');
const BASE = Date.parse('2026-12-05T00:00:00Z');
const U1 = { botId: 'B1', kind: 'private', peerId: 'U1', actorId: 'U1' };
const GROUP = { ...U1, kind: 'group', peerId: 'A' };
const code = wanted => error => error.code === wanted;
let serial = 0;
after(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network'); });
});

function fixture(t, options = {}) {
  const directory = path.join(root, `fixture-${++serial}`), dataDir = path.join(directory, 'data');
  const config = { admin: { ownerUin: 'U1' }, reminders: { enabled: true }, memoryV2: { enabled: true,
    work: { enabled: options.enabled !== false }, maintenance: { intervalMs: 300000 } } };
  const live = { allowed: true, account: 'B1', resourceRevision: '1', ...options };
  const chat = new ChatStore(0, { dataDir });
  const calls = [], deliveries = [], models = [], audits = [];
  let memory, router, n = 0;
  const sender = { async sendTextBatch(chatKey, parts, input = {}) {
    input.beforeSend?.(); deliveries.push({ chatKey, parts, privateContext: input.privateContext });
    return { sent: [{ messageId: `QQ${deliveries.length}` }], failed: [] };
  } };
  const tools = { 'mail.send': { risk: 'L2', version: '1', deterministic: true,
    validate: args => { object(args, ['to', 'body', 'attachments']); return args; },
    resolve: ({ ownerId }) => ({ ownerId, resource: 'mail:inbox', action: 'mail.send', private: true, revision: live.resourceRevision }),
    execute: async input => { input.beforeCall(); calls.push({ tool: 'mail.send', args: input.args });
      return { receipt: { id: `MAIL${calls.length}`, summary: 'Synthetic mail accepted' } }; } } };
  const json = (res, status, body) => { res.status = status; res.body = body; };
  const make = () => {
    memory = new MemoryV2({ dataDir, config: () => config, sender,
      reminders: new ReminderStore(path.join(directory, 'reminders.json')), effects: new EffectLedger(chat.db),
      authorize: ({ context, ownerId }) => live.allowed && context.actorId === 'U1' && (!ownerId || ownerId === 'U1'),
      readMail: async input => { calls.push({ tool: 'mail.read', ownerId: input.ownerId, readOnly: input.readOnly });
        return [{ id: 'personal', summary: 'PRIVATE_MAIL_BODY' }, { id: 'ad', category: 'advertisement', summary: 'PRIVATE_AD_BODY' }]; },
      workAdapters: { tools, canRun: ({ context }) => live.allowed && context.botId === live.account },
      workModel: async input => { models.push(input); return live.complete(input, models.length); },
      workDescriptor: () => ({ provider: 'fixture', model: 'fixture-model' }) });
    memory.sync();
    router = createRouter({ authorize: req => req.headers['x-console-token'] === 'synthetic-admin', json });
    registerMemoryV2Routes(router, { json, readBody: async req => req.body, memory,
      auditWrite: (action, target, extra) => audits.push({ action, target, ok: extra.ok }) });
  };
  make();
  t.after(async () => { memory.stop(); await memory.drain(); memory.close(); chat.close(); });
  const ctx = (identity = U1) => memory.context(identity);
  const ingress = async (content = 'A synthetic delegated task.', identity = U1, extra = {}) => {
    const event = { ...identity, content, platformId: `M${++n}`, occurredAt: Date.now(), ...extra };
    await memory.handleIngress(event);
    const context = ctx(identity);
    const source = memory.store.db.prepare('SELECT * FROM raw_events WHERE scope_id=? AND platform_id=?').get(context.scopeId, event.platformId);
    return { event, source };
  };
  const turn = (entry, identity = U1) => {
    const turn = memory.beginTurn(identity);
    memory.prepareTopicTurn(turn, [{ mid: entry.event.platformId, senderId: identity.actorId, text: entry.event.content }]);
    return turn;
  };
  const request = async (route, body, auth = true) => {
    const req = { url: route, method: 'POST', body, headers: auth ? { 'x-console-token': 'synthetic-admin' } : {} };
    const res = {};
    await router.handle(req, res);
    return res;
  };
  const operate = async (action, input, context = ctx(), extra = {}) => request('/api/memory-v2/work/operate', {
    scopeId: context.scopeId, actorId: context.actorId, action, input, confirm: true, ...extra
  });
  const runOf = taskId => memory.store.db.prepare('SELECT * FROM work_runs WHERE task_id=? ORDER BY rowid DESC').get(taskId);
  const dispatch = (entry, input = {}, identity = U1) => memory.work.dispatchTurn(turn(entry, identity), {
    title: 'Synthetic task', mode: 'direct', steps: [{ key: 'read', tool: 'mail.read', args: {} }], ...input
  });
  return { config, live, tools, calls, models, deliveries, audits, directory, dataDir, ctx, ingress, turn, request, operate, runOf, dispatch,
    get memory() { return memory; },
    async reboot() { memory.stop(); await memory.drain(); memory.close(); make(); } };
}

const mail = { key: 'send', tool: 'mail.send', args: { to: 'fixture@example.invalid', body: 'Synthetic final body', attachments: [{ key: 'business-id', ref: 'file-1' }] } };

test('work host defaults off, creates no work state until enabled, and preserves inspection when disabled', async t => {
  const f = fixture(t, { enabled: false });
  assert.equal(f.memory.work.exists(), false);
  assert.equal(fs.existsSync(f.memory.journalDir + '-work'), false);
  assert.equal(f.memory.toolDefs(f.memory.beginTurn(U1)).some(tool => tool.name === 'dispatch_task'), false);
  const entry = await f.ingress();
  f.config.memoryV2.work.enabled = true; f.memory.sync();
  const task = f.dispatch(entry);
  f.config.memoryV2.work.enabled = false; f.memory.sync();
  assert.equal(f.memory.work.list(f.ctx()).tasks[0].task_id, task.taskId);
  assert.equal(f.memory.status().work.active, false);
  assert.throws(() => f.dispatch(entry), code('DISABLED'));
  for (const work of [null, true, { enabled: 1 }, { maxRunMs: 999 }, { maxRunMs: 600001 }, { autoApprove: true }]) {
    assert.throws(() => normalizeMemoryV2Config({ work }, { strict: true }), code('INVALID_CONFIG'));
  }
});

test('restricted dispatch uses live ingress identity; private results and raw mail never enter group context', async t => {
  const f = fixture(t), entry = await f.ingress('Read my synthetic mailbox.', GROUP), context = f.ctx(GROUP);
  const turn = f.turn(entry, GROUP), dispatch = f.memory.toolDefs(turn).find(tool => tool.name === 'dispatch_task');
  for (const authority of [{ ownerId: 'U2' }, { sourceId: 'forged' }, { deliveryScope: f.ctx().scopeId }, { slotId: 'forged' }, { isAdmin: true }]) {
    await assert.rejects(dispatch.execute({}, { title: 'Read', mode: 'direct', steps: [{ key: 'read', tool: 'mail.read', args: {} }], ...authority }), code('INVALID_INPUT'));
  }
  assert.throws(() => f.dispatch(entry, {}, GROUP), code('PRIVATE_DELIVERY_REQUIRED'));
  const accepted = f.dispatch(entry, { delivery: 'private' }, GROUP), run = f.runOf(accepted.taskId);
  const response = await f.operate('task.run', { runId: run.run_id }, context);
  assert.equal(response.body.result.status, 'completed');
  assert.equal(response.body.result.summary, undefined); assert.equal(response.body.result.receipts, undefined);
  assert.throws(() => f.memory.work.result(context, run.run_id), code('DENIED'));
  assert.equal(f.memory.work.result(f.ctx(), run.run_id).summary, '2 messages read');
  assert.deepEqual(f.calls, [{ tool: 'mail.read', ownerId: 'U1', readOnly: true }]);
  const prompt = f.memory.prepareTopicTurn(f.memory.beginTurn(GROUP), [{ mid: entry.event.platformId, senderId: 'U1' }]);
  assert.doesNotMatch(JSON.stringify(prompt), /PRIVATE_MAIL_BODY|PRIVATE_AD_BODY/);
  const member = await f.ingress('Read owner mail.', { ...GROUP, actorId: 'U2' });
  assert.throws(() => f.dispatch(member, { delivery: 'private' }, { ...GROUP, actorId: 'U2' }), code('OWNER_UNVERIFIED'));
  assert.equal(f.calls.length, 1);
});

test('real single-use approval queue previews exact business keys and resumes one authorized send', async t => {
  const f = fixture(t), accepted = f.dispatch(await f.ingress(), { steps: [mail] }), runId = f.runOf(accepted.taskId).run_id;
  assert.equal((await f.memory.work.run(f.ctx(), runId)).status, 'waiting_user');
  const step = f.memory.work.list(f.ctx()).approvals[0];
  const input = { runId, stepKey: step.step_key, fingerprint: step.fingerprint };
  const pending = f.memory.work.approve(f.ctx(), input);
  const queue = listCliApprovals(); assert.equal(queue.length, 1);
  assert.match(queue[0].preview, /Synthetic final body/); assert.match(queue[0].preview, /business-id/);
  assert.deepEqual(Object.fromEntries(Object.entries(JSON.parse(queue[0].preview)).filter(([name]) => ['owner', 'caller', 'origin', 'destination'].includes(name))),
    { owner: 'U1', caller: 'U1', origin: 'private:U1', destination: 'private:U1' });
  assert.match(queue[0].preview, new RegExp(step.fingerprint, 'u'));
  await assert.rejects(f.memory.work.approve(f.ctx(), input), code('APPROVAL_PENDING'));
  assert.equal(decideCliApproval(queue[0].id, true), true);
  assert.equal((await pending).approved, true);
  assert.equal(decideCliApproval(queue[0].id, true), false);
  assert.equal((await f.operate('task.run', { runId })).body.result.status, 'completed');
  await f.reboot();
  assert.equal((await f.memory.work.run(f.ctx(), runId)).status, 'completed');
  assert.equal(f.calls.filter(call => call.tool === 'mail.send').length, 1);
  assert.equal(f.memory.store.db.prepare('SELECT status FROM work_approvals').get().status, 'consumed');
});

test('live approval rejects changed ownership, resource, parameters, tool, account, permission, cancellation and disablement', async t => {
  for (const fence of ['owner', 'revision', 'parameters', 'tool', 'account', 'permission', 'cancel', 'disable']) {
    const f = fixture(t), accepted = f.dispatch(await f.ingress(), { steps: [mail] }), runId = f.runOf(accepted.taskId).run_id;
    await f.memory.work.run(f.ctx(), runId);
    const step = f.memory.work.list(f.ctx()).approvals[0];
    const pending = f.memory.work.approve(f.ctx(), { runId, stepKey: step.step_key, fingerprint: step.fingerprint });
    const [entry] = listCliApprovals(); assert.ok(entry, fence);
    if (fence === 'owner') f.config.admin.ownerUin = 'U2';
    if (fence === 'revision') f.live.resourceRevision = '2';
    if (fence === 'parameters') f.tools['mail.send'].validate = args => ({ ...args, body: 'Changed final body' });
    if (fence === 'tool') f.tools['mail.send'].version = '2';
    if (fence === 'account') f.live.account = 'B2';
    if (fence === 'permission') f.live.allowed = false;
    if (fence === 'cancel') f.memory.work.cancelTask(f.ctx(), accepted.taskId);
    if (fence === 'disable') f.config.memoryV2.work.enabled = false;
    assert.equal(decideCliApproval(entry.id, true), false, fence);
    assert.equal((await pending).approved, false, fence);
    assert.equal(f.calls.length, 0, fence);
    assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM work_approvals').get().n, 0, fence);
  }
});

test('real approvals reject explicit denial and expiry, and expired persisted authority cannot dispatch', async t => {
  const f = fixture(t), accepted = f.dispatch(await f.ingress(), { steps: [mail] }), runId = f.runOf(accepted.taskId).run_id;
  await f.memory.work.run(f.ctx(), runId);
  const step = f.memory.work.list(f.ctx()).approvals[0], input = { runId, stepKey: step.step_key, fingerprint: step.fingerprint };
  const rejected = f.memory.work.approve(f.ctx(), input);
  assert.equal(decideCliApproval(listCliApprovals()[0].id, false), true);
  assert.equal((await rejected).approved, false); assert.equal(listCliApprovals().length, 0);
  const expired = f.memory.work.approve(f.ctx(), { ...input, timeoutMs: 1 });
  const queueId = listCliApprovals()[0].id;
  t.mock.timers.tick(1);
  assert.equal(decideCliApproval(queueId, true), false);
  assert.equal((await expired).approved, false);
  const approved = f.memory.work.approve(f.ctx(), input);
  assert.equal(decideCliApproval(listCliApprovals()[0].id, true), true);
  assert.equal((await approved).approved, true);
  t.mock.timers.tick(60000);
  assert.equal((await f.memory.work.run(f.ctx(), runId)).status, 'waiting_user');
  assert.equal(f.calls.length, 0);
});

test('authenticated work routes require explicit confirmation and reject injected authority or credentials', async t => {
  const f = fixture(t), source = (await f.ingress()).source, context = f.ctx();
  const input = { sourceId: source.event_id, title: 'Synthetic task', steps: [{ key: 'read', tool: 'mail.read', args: {} }] };
  const selector = { scopeId: context.scopeId, actorId: context.actorId };
  assert.equal((await f.request('/api/memory-v2/work/records', selector, false)).status, 401);
  assert.equal((await f.operate('task.dispatch', input, context, { confirm: false })).body.code, 'CONFIRMATION_REQUIRED');
  assert.equal((await f.operate('task.dispatch', input, context, { isAdmin: true })).body.code, 'INVALID_INPUT');
  const response = await f.operate('task.dispatch', input); assert.equal(response.status, 200);
  assert.equal((await f.operate('inspect', {}, context, { confirm: false })).status, 200);
  assert.equal((await f.operate('task.dispatch', { ...input, title: 'Bearer synthetic-credential' })).body.code, 'SENSITIVE_CONTENT');
  assert.equal((await f.operate('task.dispatch', { ...input, steps: [{ ...mail, args: { ...mail.args, authorization: 'synthetic' } }] })).body.code, 'INVALID_INPUT');
  assert.ok(f.audits.length); assert.doesNotMatch(JSON.stringify(f.audits), /Synthetic task|Synthetic final body|synthetic-credential/);
});

test('linked P1 deletion preview, cancel and commit survive restart with P3 disabled', async t => {
  for (const action of ['cancel', 'commit']) {
    const f = fixture(t), source = (await f.ingress('DELETE_LINKED_MARKER')).source, context = f.ctx();
    const seed = f.memory.store.reviseMemory(context, { sourceId: source.event_id, factKey: 'delete.seed', content: 'DELETE_LINKED_MARKER' });
    const task = f.memory.work.dispatchTask(context, { sourceId: source.event_id, title: 'DELETE_LINKED_MARKER', steps: [{ key: 'read', tool: 'mail.read', args: {} }] });
    const selected = { scopeId: context.scopeId, actorId: context.actorId, memoryId: seed.memory_id, confirm: true };
    const preview = await f.request('/api/memory-v2/forget/plan', selected);
    assert.equal(preview.status, 200); assert.equal(preview.body.plan.work.tasks[0].taskId, task.task_id);
    const epoch = preview.body.plan.epoch;
    await f.reboot();
    assert.equal(f.memory.work.list(f.ctx()).tasks[0].status, 'paused_by_forget');
    if (action === 'cancel') {
      assert.equal((await f.request('/api/memory-v2/forget/cancel', { ...selected, epoch })).status, 200);
      assert.equal((await f.memory.work.run(f.ctx(), f.runOf(task.task_id).run_id)).status, 'completed');
      assert.ok(f.memory.store.getMemory(f.ctx(), seed.memory_id));
    } else {
      assert.equal((await f.request('/api/memory-v2/forget/commit', { ...selected, epoch })).body.code, 'TASK_CHOICE_REQUIRED');
      assert.equal((await f.request('/api/memory-v2/forget/commit', { ...selected, epoch, taskAction: 'cancel' })).status, 200);
      assert.equal(f.memory.work.task(f.ctx(), task.task_id).status, 'canceled');
      assert.equal(f.memory.store.db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(source.event_id), undefined);
      assert.equal(f.calls.length, 0);
    }
    assert.equal(f.memory.store.assertContext(f.ctx()).frozen, 0);
    assert.equal(f.memory.work.assert(f.ctx()).frozen, 0);
  }
});

test('linked deletion retains only explicit reminder text through HTTP, restart and a former prospective', async t => {
  const f = fixture(t), source = (await f.ingress('OLD_LINKED_PRIVATE_DATA')).source, context = f.ctx();
  const seed = f.memory.store.reviseMemory(context, { sourceId: source.event_id, factKey: 'delete.seed', content: 'OLD_LINKED_PRIVATE_DATA' });
  const pm = f.memory.work.triggers.create(context, { sourceId: source.event_id, triggerType: 'topic', triggerSpec: { topic: 'paper' },
    intent: 'OLD_LINKED_PRIVATE_DATA', action: { mode: 'hint' } });
  const fire = f.memory.work.triggers.topic(context, { sourceId: (await f.ingress('paper')).source.event_id, topic: 'paper', entered: true })[0];
  const selected = { scopeId: context.scopeId, actorId: context.actorId, memoryId: seed.memory_id, confirm: true };
  const preview = await f.request('/api/memory-v2/forget/plan', selected); assert.equal(preview.status, 200);
  await f.reboot();
  const response = await f.request('/api/memory-v2/forget/commit', { ...selected, epoch: preview.body.plan.epoch,
    taskAction: 'keep_minimal', minimal: [{ taskId: pm.task_id, text: 'Only explicitly retained reminder' }] });
  assert.equal(response.status, 200);
  await f.reboot();
  assert.equal((await f.memory.work.run(f.ctx(), fire.run_id)).status, 'completed');
  assert.deepEqual(f.deliveries.at(-1).parts, ['Only explicitly retained reminder']); assert.equal(f.calls.length, 0);
  for (const table of ['work_tasks', 'work_steps', 'work_turns', 'work_runs', 'work_prospectives']) {
    assert.doesNotMatch(JSON.stringify(f.memory.store.db.prepare(`SELECT * FROM ${table}`).all()), /OLD_LINKED_PRIVATE_DATA/, table);
  }
});

test('completion releases only its opaque task handle and preserves the newer topic, including after restart', async t => {
  for (const restart of [false, true]) {
    const f = fixture(t), ordinary = await f.ingress('Exam tomorrow, still preparing.');
    const first = f.turn(ordinary).topicRoute.slotId;
    const accepted = f.dispatch(await f.ingress('Read the long synthetic mailbox.'));
    const newer = await f.ingress('What is shown in this new picture?');
    const current = f.turn(newer).topicRoute.slotId;
    if (restart) await f.reboot();
    const response = await f.memory.work.run(f.ctx(), f.runOf(accepted.taskId).run_id);
    assert.equal(response.status, 'completed');
    assert.equal(f.memory.store.db.prepare('SELECT slot_id FROM topic_focus WHERE scope_id=? AND actor_id=?').get(f.ctx().scopeId, 'U1').slot_id, current);
    assert.equal(f.memory.store.db.prepare("SELECT count(*) AS n FROM topic_slot_state WHERE kind='task'").get().n, 0);
    assert.equal(f.memory.store.db.prepare('SELECT status FROM topic_slots WHERE slot_id=?').get(first).status, 'available');
    assert.equal(f.memory.work.slots.size, 0);
  }
});

test('host topic observations ignore quotes and deduplicate actual ingress before verified hint settlement', async t => {
  const f = fixture(t), entry = await f.ingress('An older paper discussion.'), context = f.ctx();
  const pm = f.memory.work.triggers.create(context, { sourceId: entry.source.event_id, triggerType: 'topic', triggerSpec: { topic: 'paper' },
    intent: 'Back up the paper', action: { mode: 'hint' } });
  await f.ingress('paper quoted only', U1, { replyTo: entry.event.platformId });
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM work_fires').get().n, 0);
  const live = await f.ingress('Now continue the paper work.');
  await f.memory.handleIngress(live.event);
  const fires = f.memory.store.db.prepare('SELECT * FROM work_fires WHERE pm_id=?').all(pm.pm_id);
  assert.equal(fires.length, 1); assert.equal(f.memory.work.triggers.get(context, pm.pm_id).status, 'active');
  f.memory.recoverReminders('B1'); await f.memory.drain();
  assert.equal(f.memory.work.triggers.get(context, pm.pm_id).status, 'completed');
  assert.equal(f.deliveries.length, 1);
});
