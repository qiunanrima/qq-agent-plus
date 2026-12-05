// Case 25 host acceptance: real createApp/OneBot/authenticated loopback HTTP,
// persistent work queue, tick and SendQueue. Mail/events/QQ are synthetic only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-v2-case25-host-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const { DEFAULT_CONFIG, getConfig, updateConfig } = await import('../src/core/config.js');
const { createApp } = await import('../src/console/app.js');
const BASE = Date.parse('2026-12-05T00:00:00Z');
const TOKEN = 'synthetic-case25-console';
const U1 = { botId: '88888', kind: 'private', peerId: '10001', actorId: '10001' };
const code = expected => error => error.code === expected;
let serial = 100;
after(() => {
  for (const suffix of ['', '.memory-v2-deletions', '.memory-v2-deletions-work', '.memory-v2-deletions-evolution']) {
    fs.rmSync(root + suffix, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});
beforeEach(t => t.mock.timers.enable({ apis: ['Date'], now: BASE }));

async function fixture(t, { eventAdapter = true, workTools = {} } = {}) {
  fs.mkdirSync(root, { recursive: true });
  const localFetch = globalThis.fetch;
  const events = new Map(), reads = [], sends = [], resolutions = [], permissions = [], models = [];
  const live = { allowed: true, eventAllowed: true, rejectFinalRule: false, read: null, resolver: null };
  const portServer = http.createServer();
  await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve));
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  const config = structuredClone(DEFAULT_CONFIG);
  Object.assign(config.server, { host: '127.0.0.1', port, token: TOKEN });
  Object.assign(config.admin, { ownerUin: U1.actorId });
  Object.assign(config.runtime, { mode: 'active', paused: false });
  config.allow.private = ['10001', '10002']; config.allow.groups = ['1'];
  config.memoryV2 = { enabled: true, work: { enabled: true }, maintenance: { intervalMs: 300000 } };
  config.pacing.enabled = false; config.humanize.enabled = false; config.proactive.enabled = false;
  config.sticker.enabled = false; config.plugins.enabled = false; config.groupGame.enabled = false;
  config.conversation.replyGuardEnabled = false; config.conversation.mode = 'lifecycle';
  config.send.typingIndicator = false; config.autoUpdate.enabled = false;
  updateConfig(config);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('CASE25_EXTERNAL_NETWORK_FORBIDDEN'); });
  for (const method of ['log', 'warn', 'error', 'debug']) t.mock.method(console, method, () => {});
  let app, origin;
  const boot = async () => {
    app = createApp({ log: () => {}, memoryV2Adapters: {
      authorize: input => {
        permissions.push(input);
        return live.allowed && input.context.actorId === U1.actorId
          && (!input.ownerId || input.ownerId === U1.actorId)
          && !(live.rejectFinalRule && input.parameters?.excludeAds === true)
          && (!input.action.startsWith('event.') || live.eventAllowed);
      },
      readMail: async input => {
        reads.push(input);
        if (live.read) return live.read(input);
        return [{ id: 'personal', summary: 'SYNTHETIC_PERSONAL_MAIL' },
          { id: 'advert', category: 'advertisement', summary: 'SYNTHETIC_AD_MAIL' }];
      },
      work: { tools: workTools, ...(eventAdapter ? { resolveEvent: input => {
        resolutions.push(input);
        return live.resolver ? live.resolver(input) : events.get(input.eventId);
      } } : {}), complete: request => { models.push(request); throw new Error('CASE25_MODEL_FORBIDDEN'); } }
    } });
    app.onebot.selfInfo = { user_id: 88888, nickname: 'Synthetic bot' };
    app.onebot.connect = async () => {};
    app.onebot.call = async action => {
      if (['get_group_list', 'get_friend_list'].includes(action)) return [];
      if (['get_group_info', 'get_group_member_info'].includes(action)) return {};
      throw new Error('CASE25_REAL_QQ_FORBIDDEN');
    };
    app.onebot.sendText = async (kind, id, text) => {
      sends.push({ kind, id, text }); return { message_id: ++serial };
    };
    app.orchestrator.onIncoming = () => {};
    origin = `http://127.0.0.1:${await app.start()}`;
    clearInterval(app.orchestrator.retryTimer); app.orchestrator.stopReminderLoop();
  };
  t.after(async () => {
    await app?.stop();
    for (const suffix of ['', '.memory-v2-deletions', '.memory-v2-deletions-work', '.memory-v2-deletions-evolution']) {
      fs.rmSync(root + suffix, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
    assert.equal(models.length, 0);
  });
  await boot();
  const ctx = (identity = U1) => app.memoryV2.context(identity);
  const request = async (action, input, { identity = U1, auth = true, confirm = true } = {}) => {
    const context = ctx(identity);
    const response = await localFetch(origin + '/api/memory-v2/work/operate', {
      method: 'POST', headers: { connection: 'close', 'content-type': 'application/json', ...(auth ? { 'x-console-token': TOKEN } : {}) },
      body: JSON.stringify({ scopeId: context.scopeId, actorId: context.actorId, action, input, confirm })
    });
    return { status: response.status, body: await response.json() };
  };
  const source = async (content = 'Synthetic case 25 request', identity = U1) => {
    const mid = ++serial;
    await app.onebot.onEvent({ post_type: 'message', message_type: identity.kind, user_id: Number(identity.actorId),
      ...(identity.kind === 'group' ? { group_id: Number(identity.peerId) } : {}),
      sender: { user_id: Number(identity.actorId), nickname: 'Synthetic owner' }, message_id: mid,
      time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text: content } }] });
    const row = app.memoryV2.store.db.prepare('SELECT * FROM raw_events WHERE scope_id=? AND platform_id=?').get(ctx(identity).scopeId, String(mid));
    assert.ok(row); return row;
  };
  const turn = (identity = U1) => app.memoryV2.beginTurn(identity, {
    isCurrentIdentity: context => context.botId === String(app.onebot.selfId)
  });
  const summary = async identity => {
    const current = turn(identity);
    return app.memoryV2.toolDefs(current).find(tool => tool.name === 'summarize_mail').execute({}, {})
      .then(result => JSON.parse(result.content));
  };
  const prospective = async (type = 'event', extra = {}, identity = U1) => {
    const row = await source(undefined, identity);
    return request('prospective.create', { sourceId: row.event_id,
      triggerType: type, triggerSpec: type === 'event' ? { source: 'synthetic-mail', eventType: 'received', field: 'category', value: 'personal' }
        : { tool: 'mail.read' }, intent: 'Synthetic event delivered',
      action: type === 'event' ? { mode: 'hint' } : { mode: 'rule', rule: { excludeAds: true } },
      ...extra }, { identity });
  };
  const trusted = (eventId, patch = {}) => {
    const event = { id: eventId, verified: true, botId: U1.botId, ownerId: U1.actorId, scopeId: ctx().scopeId,
      source: 'synthetic-mail', eventType: 'received', fields: { category: 'personal' }, ...patch };
    events.set(eventId, event); return event;
  };
  const tick = async () => { app.memoryV2.work.tick(U1.botId); await app.memoryV2.work.drain(); };
  const fires = () => app.memoryV2.store.db.prepare('SELECT * FROM work_fires ORDER BY rowid').all();
  return { get app() { return app; }, live, reads, sends, events, resolutions, permissions,
    ctx, request, source, turn, summary, prospective, trusted, tick, fires,
    async reboot() { await app.stop(); await boot(); },
    configure(patch) { const next = structuredClone(getConfig()); patch(next); updateConfig(next); app.memoryV2.sync(); } };
}

test('case 25 host: ordinary summarize_mail and executor share prospective validation, filtering and receipt settlement', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const created = await f.prospective('tool'); assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(f.fires().length, 0);
  const plain = await f.summary();
  assert.deepEqual(plain.items.map(item => item.id), ['personal']);
  let fires = f.fires(); assert.equal(fires.length, 1); assert.equal(fires[0].status, 'completed'); assert.ok(fires[0].receipt);
  const row = await f.source();
  const task = (await f.request('task.dispatch', { sourceId: row.event_id, title: 'Synthetic rule executor',
    steps: [{ key: 'read', tool: 'mail.read', args: {} }] })).body.result;
  const run = f.app.memoryV2.store.db.prepare('SELECT * FROM work_runs WHERE task_id=?').get(task.task_id);
  const done = await f.request('task.run', { runId: run.run_id });
  assert.equal(done.body.result.summary, '1 messages read');
  fires = f.fires(); assert.equal(fires.length, 2); assert.ok(fires.every(fire => fire.status === 'completed' && fire.receipt));
  assert.equal(f.reads.length, 2); assert.ok(f.reads.every(read => read.ownerId === U1.actorId && read.readOnly === true));
  await f.reboot();
  assert.deepEqual((await f.summary()).items.map(item => item.id), ['personal']);
  assert.equal(f.fires().length, 3);
  const pmId = created.body.result.pm_id;
  f.app.memoryV2.store.db.prepare('UPDATE work_prospectives SET action_spec=? WHERE pm_id=?').run('{"excludeAds":"forged"}', pmId);
  await assert.rejects(f.summary(), code('INVALID_INPUT'));
  assert.equal(f.reads.length, 3);
});

for (const failure of ['read failure', 'invalid result']) {
  test(`case 25 host: once mail rule survives ordinary ${failure} and settles only once`, { timeout: 30000 }, async t => {
    const f = await fixture(t);
    assert.equal((await f.prospective('tool', { firePolicy: 'once' })).status, 200);
    f.live.read = async () => {
      if (failure === 'read failure') throw new Error('SYNTHETIC_READ_FAILURE');
      return [{ summary: 'Synthetic invalid result without ID' }];
    };
    await assert.rejects(f.summary(), failure === 'read failure' ? /SYNTHETIC_READ_FAILURE/u : code('INVALID_TOOL_RESULT'));
    assert.equal(f.fires().filter(fire => fire.status === 'completed').length, 0);
    f.live.read = null;
    assert.deepEqual((await f.summary()).items.map(item => item.id), ['personal']);
    assert.equal(f.fires().filter(fire => fire.status === 'failed').length, 1);
    assert.equal(f.fires().filter(fire => fire.status === 'completed' && fire.receipt).length, 1);
    assert.deepEqual((await f.summary()).items.map(item => item.id), ['personal', 'advert']);
    assert.equal(f.fires().filter(fire => fire.status === 'completed').length, 1);
    assert.equal(f.reads.length, 3);
  });
}

test('case 25 host: restart releases orphan ordinary mail rules and preserves executor and unknown-write fires', { timeout: 30000 }, async t => {
  let writes = 0;
  const f = await fixture(t, { workTools: { 'synthetic.write': {
    risk: 'L1', version: '1', deterministic: true,
    validate: args => args, validateRule: rule => rule, applyRules: args => args,
    resolve: ({ ownerId }) => ({ ownerId, resource: 'synthetic:write', action: 'synthetic.write', private: true, revision: '1' }),
    execute: async () => { writes++; throw new Error('SYNTHETIC_WRITE_UNKNOWN'); }
  } } });
  assert.equal((await f.prospective('tool', { firePolicy: 'once' })).status, 200);
  f.app.memoryV2.work.mailSummaryRules(f.turn(), { excludeAds: false });
  const orphanId = f.fires()[0].fire_id;
  assert.equal((await f.prospective('tool', { firePolicy: 'once' })).status, 200);
  const source = await f.source();
  const step = { key: 'read', tool: 'mail.read', args: {} };
  const task = (await f.request('task.dispatch', { sourceId: source.event_id, title: 'Synthetic executor pending rule', steps: [step] })).body.result;
  const db = f.app.memoryV2.store.db;
  const run = db.prepare('SELECT * FROM work_runs WHERE task_id=?').get(task.task_id);
  const claimed = f.app.memoryV2.work.claim(f.ctx(), run.run_id, 'synthetic-worker');
  f.app.memoryV2.work.prepareStep(f.ctx(), claimed, step);
  const executorFireId = f.fires().find(fire => fire.fire_id !== orphanId).fire_id;
  assert.equal((await f.prospective('tool', { firePolicy: 'once', triggerSpec: { tool: 'synthetic.write' },
    action: { mode: 'rule', rule: { synthetic: true } } })).status, 200);
  const writeSource = await f.source();
  const writeTask = (await f.request('task.dispatch', { sourceId: writeSource.event_id, title: 'Synthetic unknown write',
    steps: [{ key: 'write', tool: 'synthetic.write', args: {} }] })).body.result;
  const writeRun = db.prepare('SELECT * FROM work_runs WHERE task_id=?').get(writeTask.task_id);
  assert.equal((await f.request('task.run', { runId: writeRun.run_id })).body.result.status, 'needs_reconcile');
  const unknownFireId = f.fires().find(fire => ![orphanId, executorFireId].includes(fire.fire_id)).fire_id;
  assert.equal(writes, 1);
  await f.reboot();
  const status = fireId => f.fires().find(fire => fire.fire_id === fireId).status;
  assert.equal(status(orphanId), 'failed');
  assert.equal(status(executorFireId), 'pending');
  assert.equal(status(unknownFireId), 'pending');
  assert.deepEqual((await f.summary()).items.map(item => item.id), ['personal']);
  assert.equal(f.fires().filter(fire => fire.status === 'completed').length, 1);
  assert.equal((await f.request('task.run', { runId: writeRun.run_id })).body.result.status, 'needs_reconcile');
  assert.equal(writes, 1);
  assert.equal(status(unknownFireId), 'pending');
});

test('case 25 host: live ordinary mail reservations survive concurrent summaries and release only their own failure', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  await f.prospective('tool', { firePolicy: 'once' });
  let rejectRead;
  f.live.read = () => new Promise((_resolve, reject) => { rejectRead = reject; });
  const first = f.summary();
  const failed = assert.rejects(first, /SYNTHETIC_CONCURRENT_FAILURE/u);
  assert.equal(f.fires().length, 1);
  f.live.read = null;
  assert.deepEqual((await f.summary()).items.map(item => item.id), ['personal', 'advert']);
  assert.equal(f.fires()[0].status, 'pending');
  rejectRead(new Error('SYNTHETIC_CONCURRENT_FAILURE'));
  await failed;
  assert.deepEqual((await f.summary()).items.map(item => item.id), ['personal']);
  assert.equal(f.fires().filter(fire => fire.status === 'failed').length, 1);
  assert.equal(f.fires().filter(fire => fire.status === 'completed').length, 1);
});

test('case 25 host: mail rules stay scoped and cannot bypass live authorization, epochs, disablement or valid receipts', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  await f.prospective('tool');
  f.live.allowed = false;
  await assert.rejects(f.summary(), code('DENIED')); assert.equal(f.reads.length, 0); assert.equal(f.fires().length, 0);
  f.live.allowed = true;
  f.live.rejectFinalRule = true;
  await assert.rejects(f.summary(), code('DENIED')); assert.equal(f.reads.length, 0); assert.equal(f.fires().length, 0);
  f.live.rejectFinalRule = false;
  await assert.rejects(f.summary({ ...U1, peerId: '10002', actorId: '10002' }), code('DENIED'));
  assert.equal(f.reads.length, 0);
  // An actor cannot select another person's private scope for a rule/read.
  const other = { ...U1, peerId: '10002' };
  await assert.rejects(f.summary(other), code('DENIED'));
  for (const fence of ['permission', 'sourceEpoch', 'workEpoch', 'disable', 'invalidReceipt']) {
    f.live.read = async () => {
      if (fence === 'permission') f.live.allowed = false;
      if (fence === 'sourceEpoch') f.app.memoryV2.store.db.prepare('UPDATE scopes SET cache_epoch=cache_epoch+1 WHERE scope_id=?').run(f.ctx().scopeId);
      if (fence === 'workEpoch') f.app.memoryV2.store.db.prepare('UPDATE work_scopes SET epoch=epoch+1 WHERE scope_id=?').run(f.ctx().scopeId);
      if (fence === 'disable') f.configure(config => { config.memoryV2.work.enabled = false; });
      return fence === 'invalidReceipt' ? [{ summary: 'Missing receipt ID' }] : [{ id: 'valid', summary: 'Synthetic data' }];
    };
    const completed = f.fires().filter(fire => fire.status === 'completed').length;
    await assert.rejects(f.summary(), fence);
    assert.equal(f.fires().filter(fire => fire.status === 'completed').length, completed, fence);
    f.live.allowed = true;
    if (fence === 'disable') f.configure(config => { config.memoryV2.work.enabled = true; });
  }
});

test('case 25 host: group, resource-mismatched, paused and expired tool rules do not affect a private summary', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const group = { ...U1, kind: 'group', peerId: '1' };
  assert.equal((await f.prospective('tool', {}, group)).status, 200);
  assert.equal((await f.prospective('tool', { triggerSpec: { tool: 'mail.read', resource: 'mail:10002' } })).status, 200);
  const paused = (await f.prospective('tool')).body.result;
  assert.equal((await f.request('prospective.status', { pmId: paused.pm_id, expectedRevision: paused.revision, status: 'paused' })).status, 200);
  assert.equal((await f.prospective('tool', { expiresAt: BASE + 100 })).status, 200);
  t.mock.timers.tick(101);
  assert.deepEqual((await f.summary()).items.map(item => item.id), ['personal', 'advert']);
  assert.equal(f.fires().length, 0);
  assert.equal((await f.prospective('tool')).status, 200);
  assert.deepEqual((await f.summary()).items.map(item => item.id), ['personal']);
  assert.equal(f.fires().length, 1); assert.equal(f.fires()[0].status, 'completed');
});

test('case 25 host: authenticated ID-only event observation survives restart and tick settles each occurrence once', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const subscription = await f.prospective('event', { firePolicy: 'each' }); assert.equal(subscription.status, 200, JSON.stringify(subscription.body));
  f.trusted('E1');
  assert.equal((await f.request('event.observe', { eventId: 'E1' }, { auth: false })).status, 401);
  assert.equal((await f.request('event.observe', { eventId: 'E1' }, { confirm: false })).body.code, 'CONFIRMATION_REQUIRED');
  assert.equal((await f.request('event.observe', { eventId: 'E1', event: { verified: true } })).body.code, 'INVALID_INPUT');
  assert.equal(f.resolutions.length, 0);
  let observed = await f.request('event.observe', { eventId: 'E1' }); assert.equal(observed.status, 200, JSON.stringify(observed.body));
  const first = observed.body.result.fires[0]; assert.ok(first.runId); assert.equal(f.sends.length, 0);
  const duplicate = await f.request('event.observe', { eventId: 'E1' });
  assert.equal(duplicate.body.result.fires[0].fireId, first.fireId); assert.equal(f.fires().length, 1);
  await f.reboot(); await f.tick();
  assert.equal(f.sends.length, 1); assert.equal(f.fires()[0].status, 'completed'); assert.ok(f.fires()[0].receipt);
  assert.deepEqual(f.sends[0], { kind: 'private', id: U1.actorId, text: 'Synthetic event delivered' });
  await f.request('event.observe', { eventId: 'E1' }); await f.tick(); assert.equal(f.sends.length, 1);
  f.trusted('E2'); observed = await f.request('event.observe', { eventId: 'E2' }); assert.equal(observed.status, 200);
  await f.tick(); assert.equal(f.sends.length, 2); assert.equal(f.fires().length, 2);
  assert.ok(f.fires().every(fire => fire.status === 'completed'));
  assert.ok(f.permissions.some(input => input.action === 'event.read' && input.phase === 'delivery'));
  assert.ok(f.resolutions.every(input => Object.keys(input).sort().join(',') === 'context,eventId'));
});

test('case 25 host: event adapters and trusted identity fail closed; revoked, expired and disabled subscriptions cannot dispatch', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  await f.prospective('event', { firePolicy: 'each' });
  for (const patch of [{ verified: false }, { ownerId: '10002' }, { botId: 'different-bot' },
    { scopeId: 'different-scope' }, { id: 'different-id' }, { expiresAt: BASE }]) {
    f.trusted('BAD', patch);
    const result = await f.request('event.observe', { eventId: 'BAD' }); assert.notEqual(result.status, 200);
  }
  assert.notEqual((await f.request('event.observe', { eventId: 'MISSING' })).status, 200);
  f.trusted('OTHER', { fields: { category: 'advertisement' } });
  assert.deepEqual((await f.request('event.observe', { eventId: 'OTHER' })).body.result.fires, []);
  assert.equal(f.fires().length, 0);
  f.trusted('REVOKED'); await f.request('event.observe', { eventId: 'REVOKED' });
  f.live.eventAllowed = false; await f.tick(); assert.equal(f.sends.length, 0);
  assert.equal((await f.request('event.observe', { eventId: 'REVOKED' })).body.code, 'DENIED');
  f.live.eventAllowed = true; await f.tick(); assert.equal(f.sends.length, 1);
  f.trusted('EXPIRES', { expiresAt: BASE + 100 }); await f.request('event.observe', { eventId: 'EXPIRES' });
  t.mock.timers.tick(101); await f.tick(); assert.equal(f.sends.length, 1);
  f.trusted('DISABLED'); await f.request('event.observe', { eventId: 'DISABLED' });
  f.configure(config => { config.memoryV2.work.triggersEnabled = false; });
  await f.tick(); assert.equal(f.sends.length, 1);
  assert.equal((await f.request('event.observe', { eventId: 'DISABLED' })).body.code, 'MODULE_DISABLED');
  f.configure(config => { config.memoryV2.work.triggersEnabled = true; });
  await f.tick(); assert.equal(f.sends.length, 2);
  f.trusted('WORK_OFF'); await f.request('event.observe', { eventId: 'WORK_OFF' });
  f.configure(config => { config.memoryV2.work.enabled = false; });
  await f.tick(); assert.equal(f.sends.length, 2);
  assert.equal((await f.request('event.observe', { eventId: 'WORK_OFF' })).body.code, 'DISABLED');
});

test('case 25 host: missing event adapter explicitly rejects subscription creation and observation', { timeout: 30000 }, async t => {
  const f = await fixture(t, { eventAdapter: false });
  const response = await f.prospective();
  assert.equal(response.body.code, 'EVENT_ADAPTER_UNAVAILABLE');
  assert.equal((await f.request('event.observe', { eventId: 'E1' })).body.code, 'EVENT_ADAPTER_UNAVAILABLE');
  assert.equal(f.app.memoryV2.store.db.prepare('SELECT count(*) AS n FROM work_prospectives').get().n, 0);
  assert.equal(f.fires().length, 0); await f.tick(); assert.equal(f.sends.length, 0);
});

test('case 25 host: subscription expiry and changed trusted event block a queued event after restart', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.prospective('event', { expiresAt: BASE + 100, firePolicy: 'each' })).status, 200);
  f.trusted('E1'); assert.equal((await f.request('event.observe', { eventId: 'E1' })).status, 200);
  t.mock.timers.tick(101); await f.reboot(); await f.tick();
  assert.equal(f.sends.length, 0); assert.equal(f.fires()[0].status, 'pending');
  assert.deepEqual((await f.request('event.observe', { eventId: 'E1' })).body.result.fires, []);
  f.trusted('E2');
  assert.equal((await f.prospective('event', { firePolicy: 'each' })).status, 200);
  assert.equal((await f.request('event.observe', { eventId: 'E2' })).status, 200);
  f.trusted('E2', { fields: { category: 'advertisement' } });
  await f.tick(); assert.equal(f.sends.length, 0);
  assert.ok(f.fires().every(fire => fire.status === 'pending'));
});
