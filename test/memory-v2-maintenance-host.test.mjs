// Real app/OneBot ingress/router/LLM adapter/SQLite/admin routes; all remote
// transports are synthetic. Every unexpected fetch/QQ action fails closed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-memory-maintenance-host-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const { DEFAULT_CONFIG, updateConfig } = await import('../src/core/config.js');
const { createApp } = await import('../src/console/app.js');
const token = 'synthetic-maintenance-admin';
const usage = { prompt_tokens: 80, completion_tokens: 12, total_tokens: 92,
  prompt_tokens_details: { cached_tokens: 50 } };
const reply = message => ({ model: 'synthetic-reported-host', choices: [{ message }], usage });
const tool = (name, args) => reply({ content: null, tool_calls: [{ id: `synthetic-${name}`,
  type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const proposal = sources => ({ sourceIds: [sources[0].id], kind: 'semantic',
  factKey: 'synthetic.preference', conditionKey: '', content: 'SYNTHETIC_EXTRACTED_PREFERENCE' });

test('composed host consumes maintenance jobs, accounts six workloads and fences budget/deletion/disabled results', async t => {
  const localFetch = globalThis.fetch;
  const logs = []; const requests = []; const sent = [];
  let serial = 100; let app; let origin = '';
  let extraction = sources => [proposal(sources)];
  let mainRound = 0;
  const portServer = http.createServer();
  await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve));
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  const cfg = structuredClone(DEFAULT_CONFIG);
  Object.assign(cfg.server, { host: '127.0.0.1', port, token });
  cfg.runtime.mode = 'active'; cfg.runtime.paused = false;
  cfg.allow.private = ['10001']; cfg.allow.groups = ['1'];
  Object.assign(cfg.api, { baseUrl: 'https://synthetic-model.invalid/v1', apiKey: '', model: 'synthetic-requested-host', priceRemoteUrl: 'none' });
  cfg.memoryV2 = { enabled: false, graduated: false, maintenance: { idleMs: 0, retryBaseMs: 1 } };
  cfg.subagent = { ...cfg.subagent, enabled: true };
  cfg.pacing.enabled = false; cfg.humanize.enabled = false; cfg.proactive.enabled = false;
  cfg.sticker.enabled = false; cfg.plugins.enabled = false; cfg.groupGame.enabled = false;
  cfg.conversation.replyGuardEnabled = false; cfg.conversation.mode = 'lifecycle';
  cfg.send.typingIndicator = false;
  cfg.autoUpdate = { ...cfg.autoUpdate, enabled: false };
  updateConfig(cfg);
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    assert.ok(String(url).startsWith('https://synthetic-model.invalid/'), 'Unexpected network forbidden');
    const body = JSON.parse(options.body); requests.push(body);
    const system = body.messages[0]?.content || '';
    if (/^You propose /u.test(system)) {
      assert.equal(body.store, false); assert.equal(body.prompt_cache_key, undefined);
      const sources = JSON.parse(body.messages[1].content).sources;
      const candidates = system.includes('incremental memories') ? await extraction(sources) : [];
      return Response.json(reply({ content: JSON.stringify({ candidates }) }));
    }
    if (system.includes('你是受限资料检索子代理')) return Response.json(reply({ content: 'Synthetic executor conclusion' }));
    mainRound++;
    if (mainRound === 1) return Response.json(tool('discover_tools', { group: 'tasks' }));
    if (mainRound === 2) {
      assert.match(body.messages.at(-1).content, /delegate_research/);
      return Response.json(tool('discover_tools', { tool: 'delegate_research', args: { task: 'Return a synthetic conclusion without tools' } }));
    }
    if (mainRound === 3) return Response.json(tool('recall_memory', { query: 'SYNTHETIC_EXTRACTED_PREFERENCE' }));
    if (mainRound === 4) return Response.json(tool('discover_tools', { group: 'office' }));
    if (mainRound === 5) {
      assert.match(body.messages.at(-1).content, /summarize_mail/);
      return Response.json(tool('discover_tools', { tool: 'summarize_mail', args: {} }));
    }
    return Response.json(tool('finish', { summary: 'Synthetic host finished' }));
  });
  for (const method of ['log', 'warn', 'error', 'debug']) t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
  const request = async (method, route, body, auth = true) => {
    const result = await localFetch(origin + route, { method, headers: { connection: 'close',
      'content-type': 'application/json', ...(auth ? { 'x-console-token': token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: result.status, body: await result.json() };
  };
  async function boot() {
    app = createApp({ log: (...args) => logs.push(args.join(' ')), memoryV2Adapters: {
      authorize: () => true, readMail: async () => [{ id: 'synthetic', summary: 'SYNTHETIC_PRIVATE_RESULT' }]
    } });
    app.onebot.selfInfo = { user_id: 88888, nickname: 'Synthetic bot' };
    app.onebot.connect = async () => {};
    app.onebot.call = async action => {
      if (['get_group_list', 'get_friend_list'].includes(action)) return [];
      if (['get_group_info', 'get_group_member_info'].includes(action)) return {};
      throw new Error('Unexpected QQ action forbidden');
    };
    app.onebot.sendText = async (kind, id, text) => {
      const messageId = ++serial; sent.push({ kind, id, text }); return { message_id: messageId };
    };
    app.orchestrator.onIncoming = () => {};
    origin = `http://127.0.0.1:${await app.start()}`;
    clearInterval(app.orchestrator.retryTimer); app.orchestrator.stopReminderLoop();
  }
  t.after(async () => {
    await app?.stop();
    for (const dir of [root, root + '.memory-v2-deletions', root + '.memory-v2-deletions-evolution']) {
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
  const ingress = async text => {
    const platformId = ++serial;
    await app.onebot.onEvent({ post_type: 'message', message_type: 'private', user_id: 10001,
      sender: { user_id: 10001, nickname: 'Synthetic actor' }, message_id: platformId,
      time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] });
    return app.memoryV2.store.db.prepare('SELECT * FROM raw_events WHERE platform_id=?').get(String(platformId));
  };
  await boot();
  assert.equal((await request('GET', '/api/memory-v2/status', undefined, false)).status, 401);
  assert.equal(fs.existsSync(path.join(root, 'memory-v2')), false);
  assert.equal((await request('GET', '/api/memory-v2/status')).body.active, false);
  assert.equal(fs.existsSync(path.join(root, 'memory-v2')), false);
  assert.equal((await request('POST', '/api/config', { memoryV2: { enabled: true } })).status, 200);
  await ingress('合成提取主题：偏好蓝色');
  await ingress('合成提取主题：仅用于本地验证');
  assert.equal((await app.memoryV2.runMaintenance()).processed, 1);
  assert.equal(app.memoryV2.store.stats().memories, 1);
  assert.equal((await app.memoryV2.runMaintenance()).processed, 1, 'incremental consolidation is consumed by the same host');
  const run = await app.orchestrator.wake('private:10001');
  assert.ok(run?.sessionId);
  assert.equal(mainRound, 6, 'tasks/office discovery, restricted executor, recall and direct adapters all executed');
  const initial = (await request('GET', '/api/memory-v2/status')).body;
  assert.equal(initial.resources.workloads.length, 6);
  assert.equal((await request('GET', '/api/status')).body.memoryV2.resources.workloads.length, 6);
  for (const tier of ['chat', 'executor', 'extract', 'consolidate']) {
    const bucket = initial.resources.workloads.find(workload => workload.tier === tier).buckets[0];
    assert.ok(bucket.calls > 0, tier); assert.equal(bucket.unsettled, 0, tier);
    assert.equal(bucket.provider, 'synthetic-model.invalid'); assert.equal(bucket.model, 'synthetic-reported-host');
    assert.equal(bucket.input, bucket.calls * 80); assert.equal(bucket.cached, bucket.calls * 50);
    assert.equal(bucket.output, bucket.calls * 12); assert.equal(bucket.reserved, 0);
  }
  for (const tier of ['recall', 'direct']) {
    const bucket = initial.resources.workloads.find(workload => workload.tier === tier).buckets[0];
    assert.equal(bucket.provider, 'local'); assert.ok(bucket.calls > 0); assert.equal(bucket.input + bucket.output, 0);
  }
  assert.doesNotMatch(JSON.stringify(initial), /SYNTHETIC_PRIVATE_RESULT|SYNTHETIC_EXTRACTED_PREFERENCE/);

  // Zero background quota pauses pending jobs, without consuming attempts or
  // blocking the existing deterministic reminder dispatcher.
  assert.equal((await request('POST', '/api/config', { memoryV2: { maintenance: { dailyCaps: { extract: 0, direct: 0 } } } })).status, 200);
  await ingress('合成预算主题：预算耗尽');
  const beforeBudget = requests.length;
  await app.memoryV2.runMaintenance();
  assert.equal(requests.length, beforeBudget);
  const pending = app.memoryV2.store.db.prepare("SELECT * FROM async_jobs WHERE status='pending' AND type='extract'").get();
  assert.ok(pending); assert.equal(pending.retries, 0);
  const ctx = app.memoryV2.context({ botId: '88888', kind: 'private', peerId: '10001', actorId: '10001' });
  const due = Date.now() + 60000;
  app.memoryV2.createReminder(ctx, { platformId: 'synthetic-reminder', content: 'Synthetic reminder' }, { at: due, content: 'SYNTHETIC_DETERMINISTIC_REMINDER' });
  const clock = t.mock.method(Date, 'now', () => due);
  app.orchestrator.fireDueReminders(); await app.memoryV2.drain(); clock.mock.restore();
  assert.equal(requests.length, beforeBudget); assert.equal(sent.at(-1)?.text, '提醒：SYNTHETIC_DETERMINISTIC_REMINDER');
  assert.equal(app.orchestrator.reminders.items[0].status, 'fired');

  // Finish the quota-paused job, then delete a source while its real host LLM
  // adapter is awaiting a synthetic provider response.
  extraction = () => [];
  assert.equal((await request('POST', '/api/config', { memoryV2: { maintenance: { dailyCaps: { extract: 50000 } } } })).status, 200);
  app.memoryV2.store.db.prepare('UPDATE memory_maintenance_jobs SET next_attempt_at=0').run();
  await app.memoryV2.runMaintenance();
  const source = await ingress('合成删除主题：待清理依据');
  const seed = app.memoryV2.store.reviseMemory(ctx, { sourceId: source.event_id, content: 'Synthetic deletion seed', factKey: 'delete.seed' });
  const started = Promise.withResolvers(); const delayed = Promise.withResolvers();
  extraction = async sources => { started.resolve(); await delayed.promise; return [proposal(sources)]; };
  const running = app.memoryV2.runMaintenance(); await started.promise;
  const selected = { scopeId: ctx.scopeId, actorId: ctx.actorId, memoryId: seed.memory_id, confirm: true };
  const plan = await request('POST', '/api/memory-v2/forget/plan', selected);
  assert.equal(plan.status, 200);
  assert.equal((await request('POST', '/api/memory-v2/forget/commit', { ...selected, epoch: plan.body.plan.epoch })).status, 200);
  delayed.resolve(); await running;
  assert.equal(app.memoryV2.store.db.prepare('SELECT * FROM raw_events WHERE event_id=?').get(source.event_id), undefined);
  assert.equal(app.memoryV2.store.db.prepare("SELECT count(*) AS n FROM async_jobs WHERE status='canceled' AND source_ids='[]'").get().n, 1);
  assert.equal(app.memoryV2.store.stats().memories, 1, 'the unrelated extracted fact survives; the deleted job cannot restore its source');
  const restartSource = await ingress('合成重启主题：保留待处理任务');
  app.memoryV2.topicRouter().flushIdle(ctx, 0);
  const restartJob = app.memoryV2.store.db.prepare("SELECT * FROM async_jobs WHERE type='extract' AND status='pending' AND source_ids LIKE ?")
    .get(`%${restartSource.event_id}%`);
  assert.ok(restartJob);
  const beforeDisabled = requests.length;
  assert.equal((await request('POST', '/api/config', { memoryV2: { enabled: false, graduated: true } })).status, 200);
  await app.memoryV2.runMaintenance();
  assert.equal(requests.length, beforeDisabled);
  const disabled = (await request('GET', '/api/memory-v2/status')).body;
  assert.equal(disabled.maintenance.scheduled, false); assert.equal(disabled.graduated, true);
  assert.equal(disabled.storage.memories, 1);
  await app.stop(); await boot();
  const restored = (await request('GET', '/api/memory-v2/status')).body;
  assert.equal(restored.active, false); assert.equal(restored.maintenance.scheduled, false);
  assert.equal(restored.resources.workloads.find(workload => workload.tier === 'extract').buckets[0].unsettled, 0);
  assert.equal(restored.storage.memories, 1);
  const durable = app.memoryV2.store.db.prepare('SELECT * FROM async_jobs WHERE job_id=?').get(restartJob.job_id);
  assert.equal(durable.status, 'pending'); assert.equal(durable.retries, 0);
  assert.equal(durable.source_ids, restartJob.source_ids); assert.equal(requests.length, beforeDisabled);
  extraction = () => [];
  assert.equal((await request('POST', '/api/config', { memoryV2: { enabled: true } })).status, 200);
  await app.memoryV2.runMaintenance();
  assert.equal(app.memoryV2.store.db.prepare('SELECT status FROM async_jobs WHERE job_id=?').get(restartJob.job_id).status, 'completed');
  assert.equal(app.memoryV2.store.stats().memories, 1);
  await ingress('合成授权主题：撤权后不抽取');
  const beforeRevocation = requests.length;
  assert.equal((await request('POST', '/api/config', { deny: { private: ['10001'] } })).status, 200);
  await app.memoryV2.runMaintenance();
  assert.equal(requests.length, beforeRevocation);
  const deniedJob = app.memoryV2.store.db.prepare("SELECT * FROM async_jobs WHERE type='extract' AND status='pending'").get();
  assert.ok(deniedJob); assert.equal(deniedJob.retries, 0);
  assert.equal((await request('POST', '/api/config', { deny: { private: [] } })).status, 200);
  app.memoryV2.store.db.prepare('UPDATE memory_maintenance_jobs SET next_attempt_at=0').run();
  const accountStarted = Promise.withResolvers(); const accountDelayed = Promise.withResolvers();
  extraction = async sources => { accountStarted.resolve(); await accountDelayed.promise; return [proposal(sources)]; };
  const accountRun = app.memoryV2.runMaintenance(); await accountStarted.promise;
  app.onebot.selfInfo = { user_id: 99999, nickname: 'Synthetic replacement account' };
  accountDelayed.resolve(); await accountRun;
  assert.equal(app.memoryV2.store.stats().memories, 1);
  assert.equal(app.memoryV2.store.db.prepare('SELECT status FROM async_jobs WHERE job_id=?').get(deniedJob.job_id).status, 'pending');
  assert.doesNotMatch(logs.join('\n'), /SYNTHETIC_PRIVATE_RESULT|SYNTHETIC_EXTRACTED_PREFERENCE/);
});
