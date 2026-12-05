// Real createApp/OneBot/Orchestrator/SendQueue/HTTP/SQLite composition. Only
// synthetic identities and adapters; all non-model/loopback network is blocked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-v2-21-24-'));
const dataDir = path.join(root, 'data');
process.env.QQ_AGENT_DATA_DIR = dataDir;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const { DEFAULT_CONFIG, updateConfig } = await import('../src/core/config.js');
const { createApp } = await import('../src/console/app.js');
const { backup } = await import('../src/core/sqlite.js');
const { MemoryV2 } = await import('../src/memory-v2/index.js');
const token = 'synthetic-cases-21-24';
const OLD = 'SYNTHETIC_DELETED_SOURCE_21';
const MINIMAL = 'Only the approved reminder';
const PRIVATE = 'SYNTHETIC_MAIL_BODY_24';
const AD = 'SYNTHETIC_MAIL_AD_24';
const TITLE = 'SYNTHETIC_MAIL_TITLE_24';
const SENDER = 'synthetic-sender@example.invalid';
const SECRET = /SYNTHETIC_MAIL_(?:BODY|AD|TITLE)_24|synthetic-sender@example\.invalid/u;
const calls = (...items) => ({ choices: [{ message: { content: null, tool_calls: items.map(([name, args], i) => ({
  id: `call-${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) }
})) } }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });

async function waitFor(predicate) {
  for (let i = 0; i < 200; i++) { if (await predicate()) return; await delay(10); }
  throw new Error('Synthetic host did not reach expected state');
}

test('design cases 21 and 24 in the real local host with synthetic adapters', async t => {
  const realFetch = globalThis.fetch;
  const deliveries = [], reads = [], prompts = [], logs = [], permissions = [];
  let app, origin, serial = 10000;
  let allowed = true, allowOrigin = true, allowPrivate = true, authError = false, adapterRead = null;
  let model = () => calls(['finish', { summary: 'Synthetic chat done' }]);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    if (String(url).startsWith('https://model.invalid/')) {
      const body = JSON.parse(options.body); prompts.push(body); return Response.json(await model(body));
    }
    throw new Error('Unexpected network blocked');
  });
  for (const method of ['log', 'warn', 'error', 'debug']) t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
  const portServer = http.createServer();
  await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve));
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  const cfg = structuredClone(DEFAULT_CONFIG);
  Object.assign(cfg.server, { host: '127.0.0.1', port, token });
  cfg.runtime.mode = 'active'; cfg.runtime.paused = false;
  cfg.admin = { ownerUin: '10001' };
  cfg.allow.groups = ['1', '2']; cfg.allow.private = ['10001', '10002'];
  Object.assign(cfg.api, { baseUrl: 'https://model.invalid/v1', apiKey: '', model: 'synthetic', priceRemoteUrl: 'none' });
  cfg.memoryV2 = { enabled: true, graduated: false };
  cfg.reminders.enabled = true; cfg.pacing.enabled = false; cfg.humanize.enabled = false;
  cfg.proactive.enabled = false; cfg.sticker.enabled = false; cfg.plugins.enabled = false;
  cfg.groupGame.enabled = false; cfg.conversation.replyGuardEnabled = false; cfg.conversation.mode = 'lifecycle';
  cfg.send.typingIndicator = false; cfg.send.hardSplitAt = 0;
  cfg.autoUpdate = { ...cfg.autoUpdate, enabled: false };
  updateConfig(cfg);
  const identity = () => app.memoryV2.store.context({ botId: '88888', kind: 'private', peerId: '10001', actorId: '10001' });
  const event = (text, extra = {}) => ({ post_type: 'message', message_type: 'private', user_id: 10001,
    sender: { user_id: 10001, nickname: 'Synthetic owner' }, time: Math.floor(clock / 1000), message_id: ++serial,
    message: [{ type: 'text', data: { text } }], ...extra });
  const group = (text, actor = 10001) => event(text, { message_type: 'group', group_id: 1, user_id: actor,
    sender: { user_id: actor, nickname: 'Synthetic same nickname' } });
  const request = async (route, body, auth = true) => {
    const res = await realFetch(origin + route, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', connection: 'close', ...(auth ? { 'x-console-token': token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const post = (name, input = {}, auth = true) => request('/api/memory-v2/' + name, {
    scopeId: identity().scopeId, actorId: '10001', ...input }, auth);
  async function boot() {
    app = createApp({ log: (...args) => logs.push(args.join(' ')), memoryV2Adapters: {
      authorize: input => {
        permissions.push(input);
        if (authError) throw new Error('SYNTHETIC_AUTHORIZATION_PRIVATE_ERROR');
        return allowed && input.context.actorId === '10001' && input.action === 'mail.read'
          && (allowPrivate && input.context.kind === 'private' && input.destination === input.context.scopeId
            || allowOrigin && input.context.kind === 'group' && input.ownerId === '10001' && input.destination === identity().scopeId);
      },
      readMail: async input => { reads.push(input); if (adapterRead) return adapterRead(input); return [
        { id: 'personal', summary: PRIVATE, title: TITLE, from: SENDER },
        { id: 'ad', category: 'advertisement', summary: AD, title: TITLE, from: SENDER }
      ]; }
    } });
    app.onebot.selfInfo = { user_id: 88888, nickname: 'Synthetic bot' };
    app.onebot.connect = async () => {};
    app.onebot.call = async action => {
      if (['get_group_info', 'get_group_member_info'].includes(action)) return {};
      if (['get_group_list', 'get_friend_list'].includes(action)) return [];
      throw new Error('Unexpected QQ action blocked');
    };
    app.onebot.sendText = async (kind, id, text) => {
      deliveries.push({ kind, id, text, messageId: ++serial }); return { message_id: serial };
    };
    app.orchestrator.onIncoming = () => {};
    origin = `http://127.0.0.1:${await app.start()}`;
    clearInterval(app.orchestrator.retryTimer); app.orchestrator.stopReminderLoop();
  }
  const reboot = async () => { await app.stop(); await boot(); };
  const tick = async () => { app.orchestrator.fireDueReminders(); await app.memoryV2.drain(); };
  const linked = async () => {
    clock += 1000;
    const command = event(`1分钟后提醒我${OLD}`);
    await app.onebot.onEvent(command);
    const ctx = identity();
    const source = app.memoryV2.store.db.prepare('SELECT * FROM raw_events WHERE scope_id=? AND platform_id=?').get(ctx.scopeId, String(command.message_id));
    const memory = app.memoryV2.store.reviseMemory(ctx, { sourceId: source.event_id, content: OLD, factKey: `case21:${command.message_id}` });
    return { command, memory, source, item: app.orchestrator.reminders.items.at(-1) };
  };
  const planFor = async entry => {
    const res = await post('forget/plan', { memoryId: entry.memory.memory_id, confirm: true });
    assert.equal(res.status, 200); return res.body.plan;
  };
  const commit = (entry, plan, input = {}) => post('forget/commit', { memoryId: entry.memory.memory_id,
    epoch: plan.epoch, taskAction: 'keep_minimal', minimal: [{ reminderId: plan.reminders[0].id, text: MINIMAL }], confirm: true, ...input });
  const snapshot = async name => {
    const dir = path.join(root, name); fs.mkdirSync(dir);
    await app.memoryV2.store.backup(path.join(dir, 'memory.sqlite'));
    await backup(app.store.db, path.join(dir, 'messages.sqlite'));
    fs.copyFileSync(app.orchestrator.reminders.file, path.join(dir, 'reminders.json'));
    return dir;
  };
  const restore = async dir => {
    await app.stop();
    fs.copyFileSync(path.join(dir, 'memory.sqlite'), path.join(dataDir, 'memory-v2', 'memory.sqlite'));
    fs.copyFileSync(path.join(dir, 'messages.sqlite'), path.join(dataDir, 'messages.sqlite'));
    fs.copyFileSync(path.join(dir, 'reminders.json'), path.join(dataDir, 'reminders.json'));
    await boot();
  };
  t.after(async () => {
    await app?.stop();
    await waitFor(() => !app || ![...app.sessions._writeStates.values()].some(state => state.busy));
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await boot();

  await t.test('21 v2 migration preserves an existing reminder and creates a restartable deletion preview', async () => {
    const entry = await linked();
    app.memoryV2.store.db.exec('DROP TABLE forget_plans; PRAGMA user_version=2');
    await reboot();
    assert.equal(app.memoryV2.store.db.prepare('PRAGMA user_version').get().user_version, 3);
    assert.equal(app.orchestrator.reminders.items.find(row => row.id === entry.item.id).text, OLD);
    const plan = await planFor(entry); await reboot();
    assert.equal((await commit(entry, plan)).status, 200);
    clock = entry.item.at + 1; const sent = deliveries.length; await tick(); await tick();
    assert.equal(deliveries.length, sent + 1);
    assert.equal(deliveries.at(-1).text, `提醒：${MINIMAL}`);
  });

  await t.test('21 explicit replacement is required; preview survives restart and old sources are erased', async () => {
    const entry = await linked(); const plan = await planFor(entry);
    clock = entry.item.at + 1; const count = deliveries.length; const models = prompts.length;
    await tick(); assert.equal(deliveries.length, count);
    assert.equal((await commit(entry, plan, { taskAction: undefined, minimal: undefined })).body.code, 'TASK_CHOICE_REQUIRED');
    assert.equal((await commit(entry, plan, { minimal: [] })).body.code, 'TASK_CHOICE_REQUIRED');
    assert.equal((await commit(entry, plan, { minimal: [{ reminderId: 'unrelated', text: MINIMAL }] })).body.code, 'INVALID_INPUT');
    assert.equal((await commit(entry, plan, { minimal: [{ reminderId: plan.reminders[0].id, text: MINIMAL, ownerId: '10002' }] })).body.code, 'INVALID_INPUT');
    for (const text of ['', 'x'.repeat(201), null]) {
      assert.equal((await commit(entry, plan, { minimal: [{ reminderId: plan.reminders[0].id, text }] })).body.code, 'INVALID_INPUT');
    }
    assert.equal((await commit(entry, plan, { minimal: [{ reminderId: plan.reminders[0].id, text: 'password=synthetic-secret' }] })).body.code, 'SENSITIVE_CONTENT');
    for (const change of [{ memoryV2: { ...entry.item.memoryV2, actorId: '10002' } },
      { memoryV2: { ...entry.item.memoryV2, scopeId: 'another-scope' } },
      { requestKey: 'another-request' }, { repeat: { kind: 'daily' } }]) {
      const previous = { ...entry.item };
      Object.assign(entry.item, change);
      assert.equal((await commit(entry, plan)).body.code, 'CONFLICT');
      for (const key of Object.keys(change)) {
        if (Object.hasOwn(previous, key)) entry.item[key] = previous[key];
        else delete entry.item[key];
      }
    }
    assert.equal(entry.item.text, OLD); assert.equal(entry.item.status, 'pending');
    assert.equal((await commit(entry, plan, { confirm: false })).body.code, 'CONFIRMATION_REQUIRED');
    assert.equal((await post('forget/commit', { memoryId: entry.memory.memory_id, epoch: plan.epoch, confirm: true }, false)).status, 401);
    assert.equal((await post('forget/commit', { actorId: '10002', memoryId: entry.memory.memory_id, epoch: plan.epoch,
      taskAction: 'keep_minimal', minimal: [{ reminderId: plan.reminders[0].id, text: MINIMAL }], confirm: true })).body.code, 'DENIED');
    await reboot();
    assert.equal((await commit(entry, plan)).status, 200);
    const item = app.orchestrator.reminders.items.find(row => row.id === entry.item.id);
    assert.equal(item.text, MINIMAL); assert.equal(item.status, 'pending');
    assert.ok(app.memoryV2.scopes().find(scope => scope.scope_id === identity().scopeId).actors.includes('10001'));
    assert.equal(app.memoryV2.store.db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(entry.source.event_id), undefined);
    assert.equal(app.memoryV2.store.db.prepare('SELECT 1 FROM memories WHERE memory_id=?').get(entry.memory.memory_id), undefined);
    assert.equal(app.memoryV2.store.db.prepare('SELECT 1 FROM memory_lineage WHERE parent_id=? OR child_id=?').get(entry.source.event_id, entry.source.event_id), undefined);
    assert.doesNotMatch(fs.readFileSync(app.orchestrator.reminders.file, 'utf8'), new RegExp(OLD));
    assert.doesNotMatch(JSON.stringify(app.memoryV2.store.journal.db.prepare('SELECT * FROM deletions').all()), /Only the approved|SYNTHETIC_DELETED/);
    await tick(); await tick(); assert.equal(deliveries.length, count + 1);
    assert.equal(deliveries.at(-1).text, `提醒：${MINIMAL}`); assert.equal(prompts.length, models);
    await reboot(); await tick(); assert.equal(deliveries.length, count + 1);
  });

  await t.test('21 journal commit followed by a local deletion crash recovers only the approved payload', async sub => {
    const entry = await linked(); const plan = await planFor(entry);
    const record = app.memoryV2.store.journal.record.bind(app.memoryV2.store.journal);
    const crash = sub.mock.method(app.memoryV2.store.journal, 'record', (...args) => { record(...args); throw new Error('SYNTHETIC_DELETE_CRASH'); });
    assert.equal((await commit(entry, plan)).status, 503);
    assert.equal(app.memoryV2.store.assertContext(identity(), { allowFrozen: true }).frozen, 1);
    assert.equal((await post('forget/cancel', { epoch: plan.epoch, confirm: true })).body.code, 'DELETION_PENDING');
    crash.mock.restore(); await reboot();
    assert.equal(app.memoryV2.store.assertContext(identity()).frozen, 0);
    assert.equal(app.orchestrator.reminders.items.find(row => row.id === entry.item.id).text, MINIMAL);
    assert.equal(app.memoryV2.store.db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(entry.source.event_id), undefined);
    clock = entry.item.at + 1; const sent = deliveries.length; await tick(); await tick();
    assert.equal(deliveries.length, sent + 1);
  });

  await t.test('21 old full host snapshots cannot resurrect source text or repeat an accepted retained reminder', async () => {
    const entry = await linked(); const saved = await snapshot('before-retain'); const plan = await planFor(entry);
    assert.equal((await commit(entry, plan)).status, 200);
    await restore(saved);
    assert.equal(app.orchestrator.reminders.items.find(row => row.id === entry.item.id).text, MINIMAL);
    assert.equal(app.memoryV2.store.db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(entry.source.event_id), undefined);
    const occurrence = app.orchestrator.reminders.items.find(row => row.id === entry.item.id).occurrenceId;
    clock = entry.item.at + 1; const sent = deliveries.length; await tick();
    assert.equal(deliveries.length, sent + 1);
    await restore(saved); await tick(); await tick();
    assert.equal(deliveries.length, sent + 1);
    assert.equal(app.orchestrator.reminders.items.find(row => row.id === entry.item.id).occurrenceId, occurrence);
    assert.equal(app.orchestrator.reminders.items.find(row => row.id === entry.item.id).text, '');
  });

  await t.test('21 a full host snapshot predating reminder creation recovers only the approved minimal occurrence', async () => {
    const saved = await snapshot('before-creation');
    const entry = await linked(); const plan = await planFor(entry);
    assert.equal((await commit(entry, plan)).status, 200);
    const occurrence = app.orchestrator.reminders.items.find(row => row.id === entry.item.id).occurrenceId;
    await restore(saved);
    const item = app.orchestrator.reminders.items.find(row => row.id === entry.item.id);
    assert.equal(item.text, MINIMAL); assert.equal(item.occurrenceId, occurrence);
    assert.equal(app.memoryV2.store.db.prepare('SELECT 1 FROM raw_events WHERE event_id=?').get(entry.source.event_id), undefined);
    clock = entry.item.at + 1; const sent = deliveries.length; await tick(); await tick();
    assert.equal(deliveries.length, sent + 1);
    await restore(saved); await tick(); assert.equal(deliveries.length, sent + 1);
  });

  await t.test('21 retained sends with missing receipts stay uncertain across full restore until explicit reconciliation', async sub => {
    const entry = await linked(); const saved = await snapshot('before-unknown'); const plan = await planFor(entry);
    assert.equal((await commit(entry, plan)).status, 200);
    const missing = sub.mock.method(app.onebot, 'sendText', async () => ({}));
    clock = entry.item.at + 1; await tick(); await tick(); assert.equal(missing.mock.callCount(), 1);
    missing.mock.restore();
    await restore(saved); const before = deliveries.length; await tick(); await tick();
    assert.equal(deliveries.length, before);
    assert.equal(app.memoryV2.records(identity()).reminders.find(row => row.schedulerId === entry.item.id).status, 'needs_reconcile');
    assert.equal((await post('reminders/reconcile', { schedulerId: entry.item.id, outcome: 'not_sent', confirm: true })).status, 200);
    await tick(); await tick(); assert.equal(deliveries.length, before + 1);
    await restore(saved); await tick(); assert.equal(deliveries.length, before + 1);
  });

  await t.test('21 disabled runtime preserves minimal data without sending; cancel survives full restore', async () => {
    const entry = await linked(); const saved = await snapshot('before-disabled'); const plan = await planFor(entry);
    await request('/api/config', { memoryV2: { enabled: false, graduated: true } });
    assert.equal((await commit(entry, plan)).status, 200);
    clock = entry.item.at + 1; const sent = deliveries.length; await tick();
    await restore(saved); await tick(); assert.equal(deliveries.length, sent);
    assert.equal(app.orchestrator.reminders.items.find(row => row.id === entry.item.id).text, MINIMAL);
    assert.equal((await post('reminders/cancel', { schedulerId: entry.item.id, confirm: true })).status, 200);
    await restore(saved); await request('/api/config', { memoryV2: { enabled: true } }); await tick();
    assert.equal(deliveries.length, sent);
    assert.equal(app.orchestrator.reminders.items.find(row => row.id === entry.item.id).text, '');
  });

  await t.test('21 uncertain linked deliveries cannot be retained or silently retried; explicit cancel erases payload', async sub => {
    const entry = await linked(); clock = entry.item.at + 1;
    const unknown = sub.mock.method(app.onebot, 'sendText', async () => { throw Object.assign(new Error('Synthetic unknown'), { code: 'ETIMEDOUT' }); });
    await tick(); assert.equal(unknown.mock.callCount(), 1); unknown.mock.restore();
    const plan = await planFor(entry);
    assert.equal((await commit(entry, plan)).body.code, 'RECONCILIATION_REQUIRED');
    assert.equal((await commit(entry, plan, { taskAction: 'cancel', minimal: [] })).status, 200);
    await reboot(); const sent = deliveries.length; await tick(); assert.equal(deliveries.length, sent);
    assert.equal(app.orchestrator.reminders.items.find(row => row.id === entry.item.id).text, '');
  });

  await t.test('21 explicit standalone keep-minimal command survives preview restart and duplicate ingress', async () => {
    const entry = await linked();
    await app.onebot.onEvent(event(`彻底忘掉记忆 ${entry.memory.memory_id}`));
    assert.match(deliveries.at(-1).text, /关联任务已暂停/);
    await reboot();
    const keep = event(`彻底忘掉记忆 ${entry.memory.memory_id} 保留最少信息继续 ${MINIMAL}`);
    await app.onebot.onEvent(keep); const acknowledgements = deliveries.length;
    await app.onebot.onEvent(keep); assert.equal(deliveries.length, acknowledgements);
    assert.equal(app.orchestrator.reminders.items.find(row => row.id === entry.item.id).text, MINIMAL);
    clock = entry.item.at + 1; await tick(); await tick();
    assert.equal(deliveries.length, acknowledgements + 1);
  });

  await t.test('21 creation interrupted before scheduler acknowledgement can retain an explicit minimal reminder', async sub => {
    const add = sub.mock.method(app.orchestrator.reminders, 'add', () => { throw new Error('Synthetic scheduler interruption'); });
    const command = event(`1分钟后提醒我${OLD}`); await app.onebot.onEvent(command); add.mock.restore();
    const source = app.memoryV2.store.db.prepare('SELECT * FROM raw_events WHERE scope_id=? AND platform_id=?').get(identity().scopeId, String(command.message_id));
    const memory = app.memoryV2.store.reviseMemory(identity(), { sourceId: source.event_id, content: OLD, factKey: `staged:${command.message_id}` });
    const entry = { memory }; const plan = await planFor(entry);
    assert.equal(plan.reminders[0].schedulerId, null);
    assert.equal((await commit(entry, plan)).status, 200);
    const link = app.memoryV2.store.continuations.get(plan.reminders[0].id);
    assert.equal(app.orchestrator.reminders.items.find(row => row.id === link.scheduler_id).text, MINIMAL);
    clock = link.at + 1; const count = deliveries.length; await tick(); await tick();
    assert.equal(deliveries.length, count + 1);
  });

  await t.test('21 accepted send with lost local receipts keeps the independent dispatch fence after restore', async sub => {
    const entry = await linked(); const saved = await snapshot('before-receipt-crash'); const plan = await planFor(entry);
    assert.equal((await commit(entry, plan)).status, 200);
    const continuations = app.memoryV2.store.continuations; const settle = continuations.settle.bind(continuations);
    const crash = sub.mock.method(continuations, 'settle', (ctx, id, status) => {
      if (id === plan.reminders[0].id) throw new Error('Synthetic receipt crash');
      return settle(ctx, id, status);
    });
    clock = entry.item.at + 1; const sent = deliveries.length; await tick();
    assert.equal(deliveries.length, sent + 1);
    assert.equal(continuations.get(plan.reminders[0].id).status, 'dispatching');
    crash.mock.restore(); await restore(saved); await tick(); await tick();
    assert.equal(deliveries.length, sent + 1);
    assert.equal(app.memoryV2.store.continuations.get(plan.reminders[0].id).status, 'needs_reconcile');
    assert.equal((await post('reminders/reconcile', { schedulerId: entry.item.id, outcome: 'sent', confirm: true })).status, 200);
    await restore(saved); await tick(); assert.equal(deliveries.length, sent + 1);
  });

  await t.test('21 an older manual not-sent receipt cannot clear a newer uncertain send after full restore', async sub => {
    const entry = await linked(); const plan = await planFor(entry); assert.equal((await commit(entry, plan)).status, 200);
    const missing = sub.mock.method(app.onebot, 'sendText', async () => ({}));
    clock = entry.item.at + 1; await tick();
    assert.equal((await post('reminders/reconcile', { schedulerId: entry.item.id, outcome: 'not_sent', confirm: true })).status, 200);
    const saved = await snapshot('older-manual-not-sent'); await tick(); assert.equal(missing.mock.callCount(), 2);
    missing.mock.restore(); await restore(saved); const sent = deliveries.length; await tick(); await tick();
    assert.equal(deliveries.length, sent);
    assert.equal(app.memoryV2.store.continuations.get(plan.reminders[0].id).status, 'needs_reconcile');
    assert.equal((await post('reminders/reconcile', { schedulerId: entry.item.id, outcome: 'sent', confirm: true })).status, 200);
  });

  await t.test('21 definite failures and manual rearming preserve scheduler backoff, expiry and retry limit', async sub => {
    const entry = await linked(); const plan = await planFor(entry); assert.equal((await commit(entry, plan)).status, 200);
    let uncertain = false;
    const reject = sub.mock.method(app.onebot, 'sendText', async () => {
      throw Object.assign(new Error('Synthetic rejection'), uncertain ? { code: 'ETIMEDOUT' } : { outcome: 'failed' });
    });
    clock = entry.item.at + 1;
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (attempt === 2) {
        uncertain = true; await tick();
        const item = app.orchestrator.reminders.items.find(row => row.id === entry.item.id);
        const timing = [item.at, item.originalAt, item.deliveryAttempts];
        assert.equal(item.error, 'needs_reconcile');
        assert.equal((await post('reminders/reconcile', { schedulerId: entry.item.id, outcome: 'not_sent', confirm: true })).status, 200);
        assert.deepEqual([item.at, item.originalAt, item.deliveryAttempts], timing);
        uncertain = false;
      }
      await tick(); const count = reject.mock.callCount(); assert.ok(count >= attempt);
      await tick(); assert.equal(reject.mock.callCount(), count);
      const item = app.orchestrator.reminders.items.find(row => row.id === entry.item.id);
      assert.equal(item.deliveryAttempts, attempt);
      if (attempt < 4) { assert.ok(item.at > clock); clock = item.at + 1; }
    }
    reject.mock.restore();
    assert.equal(app.memoryV2.store.continuations.get(plan.reminders[0].id).status, 'failed');
    await reboot(); const sent = deliveries.length; await tick(); assert.equal(deliveries.length, sent);
    assert.equal(app.orchestrator.reminders.items.find(row => row.id === entry.item.id).text, '');
  });

  await t.test('21 overdue minimal reminder expires without repeatedly reopening or sending after restore', async () => {
    const entry = await linked(); const saved = await snapshot('before-expiry'); const plan = await planFor(entry);
    assert.equal((await commit(entry, plan)).status, 200);
    clock = entry.item.at + 13 * 3600000; const sent = deliveries.length; await tick(); await tick();
    assert.equal(deliveries.length, sent);
    assert.equal(app.memoryV2.store.continuations.get(plan.reminders[0].id).status, 'expired');
    await restore(saved); await tick(); assert.equal(deliveries.length, sent);
    assert.equal(app.orchestrator.reminders.items.find(row => row.id === entry.item.id).text, '');
  });

  await t.test('24 default refusal, group member refusal, missing authorization and identity overrides read nothing', async () => {
    const before = reads.length;
    await app.onebot.onEvent(group('整理我的邮件并私聊我', 10002));
    assert.match(deliveries.at(-1).text, /DENIED/);
    allowed = false; await app.onebot.onEvent(group('整理我的邮件并私聊我')); allowed = true;
    authError = true; await app.onebot.onEvent(group('整理我的邮件并私聊我')); authError = false;
    allowOrigin = false; await app.onebot.onEvent(group('整理我的邮件并私聊我')); allowOrigin = true;
    allowPrivate = false; await app.onebot.onEvent(group('整理我的邮件并私聊我')); allowPrivate = true;
    assert.equal((await request('/api/config', { admin: { ownerUin: '' } })).status, 200);
    await app.onebot.onEvent(group('整理我的邮件并私聊我'));
    assert.match(deliveries.at(-1).text, /DENIED/);
    await request('/api/config', { admin: { ownerUin: '10001' } });
    assert.equal(reads.length, before);
    const memory = new MemoryV2({ dataDir: path.join(root, 'default-deny'), config: () => ({ admin: { ownerUin: '10001' }, memoryV2: { enabled: true } }),
      effects: app.memoryV2.effects, sender: app.sender, mailCanRun: () => true,
      readMail: async () => { throw new Error('Default authorization must never read'); } });
    try {
      const turn = memory.beginTurn({ botId: '88888', kind: 'group', peerId: '1', actorId: '10001' });
      memory.routeTopic(turn.ctx, { platformId: 'default-deny', content: '整理我的邮件并私聊我' });
      memory.prepareTopicTurn(turn, [{ mid: 'default-deny', senderId: '10001' }]);
      await assert.rejects(memory.summarizeMail(turn), /DENIED/);
      const tool = memory.toolDefs(turn).find(row => row.name === 'summarize_mail');
      await assert.rejects(tool.execute({}, { ownerId: '10001', destination: 'private:10001' }), /INVALID_INPUT/);
    } finally { memory.close(); }
  });

  await t.test('24 owner group command delivers privately once and no private mail reaches group model/history/HTTP/SSE/logs', async () => {
    await app.onebot.onEvent(event('记住，以后整理邮件时忽略广告'));
    const stream = await new Promise((resolve, reject) => {
      const req = http.get(origin + '/api/events', { headers: { 'x-console-token': token } }, res => {
        const state = { text: '', close: () => { res.destroy(); req.destroy(); } };
        res.setEncoding('utf8'); res.on('data', chunk => { state.text += chunk; }); resolve(state);
      }); req.on('error', reject);
    });
    try {
      const command = group('整理我的邮件并私聊我'); const sent = deliveries.length; const count = reads.length;
      await app.onebot.onEvent(command); await app.onebot.onEvent(command);
      assert.equal(reads.length, count + 1); assert.equal(deliveries.length, sent + 2);
      assert.deepEqual(deliveries.slice(sent).map(row => [row.kind, row.id]), [['private', '10001'], ['group', '1']]);
      const receipt = deliveries[sent];
      assert.match(receipt.text, new RegExp(PRIVATE)); assert.doesNotMatch(receipt.text, new RegExp(`${AD}|${TITLE}|${SENDER}`));
      assert.equal(deliveries.at(-1).text, '已私聊交付。');
      assert.equal(permissions.some(input => input.context.kind === 'group' && input.destination === identity().scopeId && input.ownerId === '10001'), true);
      await reboot(); await app.onebot.onEvent(command); assert.equal(reads.length, count + 1);
      const incoming = group('普通群聊合成验证'); await app.onebot.onEvent(incoming);
      model = body => { assert.doesNotMatch(JSON.stringify(body), SECRET); return calls(['finish', { summary: 'Synthetic clean group' }]); };
      const run = await app.orchestrator.wake('group:1', { manual: true }); assert.ok(run?.sessionId);
      assert.doesNotMatch(JSON.stringify((await request(`/api/sessions/${run.sessionId}`)).body), SECRET);
      assert.doesNotMatch(JSON.stringify((await request('/api/sessions')).body), SECRET);
      assert.doesNotMatch(JSON.stringify((await request('/api/chats/group_1/messages')).body), SECRET);
      assert.doesNotMatch(JSON.stringify(app.store.recent('group:1')), SECRET);
      assert.doesNotMatch(JSON.stringify(app.store.recent('private:10001')), SECRET);
      assert.doesNotMatch(JSON.stringify(app.store.db.prepare('SELECT * FROM outbox').all()), SECRET);
      assert.doesNotMatch(JSON.stringify(app.store.getConversationThread('group:1')), SECRET);
      assert.doesNotMatch(JSON.stringify(app.memoryV2.store.db.prepare('SELECT content FROM raw_events').all()), SECRET);
      for (const file of fs.readdirSync(path.join(dataDir, 'sessions'))) {
        if (/\.jsonl?$/u.test(file)) assert.doesNotMatch(fs.readFileSync(path.join(dataDir, 'sessions', file), 'utf8'), SECRET);
      }
      await app.onebot.onEvent(event(receipt.text, { post_type: 'message_sent', message_id: receipt.messageId }));
      assert.doesNotMatch(JSON.stringify(app.store.recent('private:10001')), SECRET);
      assert.doesNotMatch(stream.text, SECRET); assert.doesNotMatch(logs.join('\n'), SECRET);
    } finally { stream.close(); }
  });

  await t.test('24 group model tool returns status only and arbitrary owner text cannot authorize a read', async () => {
    const memory = app.memoryV2; const ctx = memory.context({ botId: '88888', kind: 'group', peerId: '2', actorId: '10001' });
    const before = reads.length;
    memory.routeTopic(ctx, { platformId: 'unrequested', content: '普通闲聊，没有邮件请求' });
    let turn = memory.beginTurn(ctx); memory.prepareTopicTurn(turn, [{ mid: 'unrequested', senderId: '10001' }]);
    await assert.rejects(memory.summarizeMail(turn), /DENIED/); assert.equal(reads.length, before);
    memory.routeTopic(ctx, { platformId: 'explicit-tool', content: '整理我的邮件并私聊我' });
    turn = memory.beginTurn(ctx); memory.prepareTopicTurn(turn, [{ mid: 'explicit-tool', senderId: '10001' }]);
    const tool = memory.toolDefs(turn).find(row => row.name === 'summarize_mail');
    const result = await tool.execute({}, {});
    assert.deepEqual(JSON.parse(result.content), { privateDelivery: 'delivered' }); assert.doesNotMatch(result.content, SECRET);
    assert.equal(reads.length, before + 1);
    assert.deepEqual(JSON.parse((await tool.execute({}, {})).content), { privateDelivery: 'delivered' });
    assert.equal(reads.length, before + 1);
  });

  await t.test('24 queued private delivery rechecks owner, both scopes, runtime, account, permission and deletion epoch', async sub => {
    for (const change of ['owner', 'permission', 'origin-permission', 'private-permission', 'authorization-error', 'account', 'disconnected', 'disabled', 'paused', 'destination-inactive', 'origin-denied', 'epoch', 'origin-epoch']) {
      let release;
      await request('/api/config', { send: { typingIndicator: true } });
      const bot = app.onebot.selfInfo;
      const typing = sub.mock.method(app.onebot, 'setInputStatus', async () => new Promise(resolve => { release = resolve; }));
      const command = group('整理我的邮件并私聊我'); const pending = app.onebot.onEvent(command);
      await waitFor(() => release);
      if (change === 'owner') await request('/api/config', { admin: { ownerUin: '10002' } });
      if (change === 'permission') allowed = false;
      if (change === 'origin-permission') allowOrigin = false;
      if (change === 'private-permission') allowPrivate = false;
      if (change === 'authorization-error') authError = true;
      if (change === 'account') app.onebot.selfInfo = { user_id: 99999 };
      if (change === 'disconnected') app.onebot.selfInfo = null;
      if (change === 'disabled') await request('/api/config', { memoryV2: { enabled: false } });
      if (change === 'paused') app.orchestrator.paused = true;
      // Owner private allow/deny is protected by host configuration. Its private
      // time window remains an independent, revocable destination permission.
      if (change === 'destination-inactive') assert.equal((await request('/api/config', { timeControl: {
        enabled: true, schedule: { mode: 'always' }, overrides: { 'private:10001': { mode: 'custom', windows: [] } }
      } })).status, 200);
      if (change === 'origin-denied') await request('/api/config', { deny: { groups: ['1'] } });
      if (change === 'epoch') app.memoryV2.store.setNoStore(identity(), 'epoch-marker');
      if (change === 'origin-epoch') app.memoryV2.store.setNoStore(app.memoryV2.context({ botId: '88888', kind: 'group', peerId: '1', actorId: '10001' }), 'origin-epoch-marker');
      const sent = deliveries.length;
      release(); await pending;
      assert.equal(deliveries.slice(sent).filter(row => row.kind === 'private').length, 0, change);
      assert.doesNotMatch(JSON.stringify(deliveries.slice(sent)), SECRET, change);
      typing.mock.restore(); allowed = true; allowOrigin = true; allowPrivate = true; authError = false; app.onebot.selfInfo = bot; app.orchestrator.paused = false;
      await request('/api/config', { admin: { ownerUin: '10001' }, memoryV2: { enabled: true },
        timeControl: { enabled: false }, deny: { private: [], groups: [] }, send: { typingIndicator: false } });
    }
  });

  await t.test('24 read in flight is fenced after disable/revocation; disabled ingress and catch-up never read', async () => {
    for (const change of ['disabled', 'permission']) {
      let release;
      adapterRead = () => new Promise(resolve => { release = () => resolve([{ id: 'private', summary: PRIVATE }]); });
      const pending = app.onebot.onEvent(group('整理我的邮件并私聊我')); await waitFor(() => release);
      if (change === 'disabled') await request('/api/config', { memoryV2: { enabled: false } }); else allowed = false;
      const sent = deliveries.length; release(); await pending;
      assert.equal(deliveries.slice(sent).some(row => row.kind === 'private'), false);
      adapterRead = null; allowed = true; await request('/api/config', { memoryV2: { enabled: true } });
    }
    await request('/api/config', { memoryV2: { enabled: false } });
    const before = reads.length; await app.onebot.onEvent(group('整理我的邮件并私聊我'));
    assert.equal(reads.length, before);
    await request('/api/config', { memoryV2: { enabled: true } });
    await app.memoryV2.handleIngress({ botId: '88888', kind: 'group', peerId: '1', actorId: '10001',
      platformId: 'catchup-mail', content: '整理我的邮件并私聊我', executeCommands: false });
    assert.equal(reads.length, before);
  });

  await t.test('24 unknown private transport has safe group status and no automatic resend after replay/restart', async sub => {
    const command = group('整理我的邮件并私聊我'); const send = app.onebot.sendText;
    let privateCalls = 0;
    const unknown = sub.mock.method(app.onebot, 'sendText', async (kind, id, text) => {
      if (kind === 'private') { privateCalls++; throw Object.assign(new Error(`SYNTHETIC_PROVIDER_ERROR ${PRIVATE}`), { code: 'ETIMEDOUT' }); }
      return send(kind, id, text);
    });
    const count = reads.length;
    await app.onebot.onEvent(command); await app.onebot.onEvent(command);
    assert.equal(privateCalls, 1); assert.equal(reads.length, count + 1);
    assert.equal(deliveries.at(-1).text, '私聊交付结果未知，请核对；不会自动重发。');
    unknown.mock.restore(); await reboot(); await app.onebot.onEvent(command);
    assert.equal(reads.length, count + 1); assert.equal(privateCalls, 1);
    assert.doesNotMatch(logs.join('\n'), /SYNTHETIC_PROVIDER_ERROR|SYNTHETIC_AUTHORIZATION_PRIVATE_ERROR/u);
    assert.doesNotMatch(JSON.stringify(app.store.db.prepare('SELECT * FROM outbox').all()), SECRET);
    assert.doesNotMatch(JSON.stringify(prompts), SECRET);
  });

  await t.test('24 adapter errors and malformed results reveal only a fixed group error', async () => {
    for (const reply of [() => { throw new Error(PRIVATE); }, () => ({ summary: PRIVATE }), () => [{ id: 'invalid', summary: { body: PRIVATE } }]]) {
      adapterRead = reply;
      const sent = deliveries.length; await app.onebot.onEvent(group('整理我的邮件并私聊我'));
      assert.equal(deliveries.slice(sent).filter(row => row.kind === 'private').length, 0);
      assert.equal(deliveries.at(-1).text, '本次操作未确认完成（PRIVATE_MAIL_UNAVAILABLE）。');
    }
    adapterRead = null;
    assert.doesNotMatch(JSON.stringify(deliveries.filter(row => row.kind === 'group')), SECRET);
    assert.doesNotMatch(logs.join('\n'), SECRET);
  });
});
