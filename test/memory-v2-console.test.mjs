// Composed host + authenticated HTTP/SSE. All identities, mail, models and QQ
// transports are synthetic; only the loopback console uses a real socket.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-memory-v2-console-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const { DEFAULT_CONFIG, updateConfig } = await import('../src/core/config.js');
const { createApp } = await import('../src/console/app.js');
const token = 'synthetic-memory-console-token';
const MAIL = 'SYNTHETIC_PRIVATE_MAIL_91';
const AD = 'SYNTHETIC_AD_92';
const calls = (...items) => ({ choices: [{ message: { content: null, tool_calls: items.map(([name, args], index) => ({
  id: `call-${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) }
})) } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await predicate()) return;
    await delay(10);
  }
  throw new Error('Synthetic host did not reach the expected state');
}

test('P1 composed host, authenticated console and privacy boundaries', async t => {
  const realFetch = globalThis.fetch;
  const logs = []; const deliveries = []; const reads = []; const prompts = [];
  let model = () => calls(['finish', { summary: 'Synthetic done' }]);
  let mailAllowed = true; let authorizationUnavailable = false;
  let app; let origin = ''; let serial = 100;
  const request = async (method, route, body, authenticated = true) => {
    const res = await realFetch(origin + route, { method,
      headers: { 'content-type': 'application/json', connection: 'close', ...(authenticated ? { 'x-console-token': token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    if (String(url).startsWith('https://model.invalid/')) {
      const body = JSON.parse(options.body); prompts.push(body);
      const result = await model(body);
      return result instanceof Response ? result : Response.json(result);
    }
    throw new Error('Unexpected network blocked by synthetic fixture');
  });
  for (const method of ['log', 'warn', 'error', 'debug']) t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
  const portServer = http.createServer();
  await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve));
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  const cfg = structuredClone(DEFAULT_CONFIG);
  Object.assign(cfg.server, { host: '127.0.0.1', port, token });
  cfg.runtime.mode = 'active';
  cfg.allow.groups = ['1', '2']; cfg.allow.private = ['10001', '10002'];
  Object.assign(cfg.api, { baseUrl: 'https://model.invalid/v1', apiKey: '', model: 'synthetic', priceRemoteUrl: 'none' });
  cfg.memoryV2 = { enabled: false, graduated: false };
  cfg.pacing.enabled = false; cfg.humanize.enabled = false;
  cfg.proactive.enabled = false; cfg.sticker.enabled = false;
  cfg.plugins.enabled = false; cfg.groupGame.enabled = false;
  cfg.conversation.replyGuardEnabled = false;
  cfg.conversation.mode = 'lifecycle';
  cfg.send.typingIndicator = false; cfg.send.hardSplitAt = 0;
  cfg.autoUpdate = { ...cfg.autoUpdate, enabled: false };
  updateConfig(cfg);
  const event = (text, extra = {}) => ({ post_type: 'message', message_type: 'private',
    user_id: 10001, sender: { user_id: 10001, nickname: 'Synthetic U1' },
    time: Math.floor(Date.now() / 1000), message_id: ++serial,
    message: [{ type: 'text', data: { text } }], ...extra });
  async function boot() {
    app = createApp({ log: (...args) => logs.push(args.join(' ')), memoryV2Adapters: {
      authorize: ({ context, action, destination }) => {
        if (authorizationUnavailable) throw new Error('SYNTHETIC_AUTHORIZATION_ERROR_BODY');
        return mailAllowed && context.actorId === '10001'
          && context.kind === 'private' && action === 'mail.read' && destination === context.scopeId;
      },
      readMail: async args => { reads.push(args); return [
        { id: 'AD', category: 'advertisement', summary: AD }, { id: 'MAIL', category: 'personal', summary: MAIL }
      ]; }
    } });
    app.onebot.selfInfo = { user_id: 88888, nickname: 'Synthetic bot' };
    app.onebot.connect = async () => {};
    app.onebot.call = async action => {
      if (['get_group_info', 'get_group_member_info'].includes(action)) return {};
      if (action === 'get_group_list' || action === 'get_friend_list') return [];
      throw new Error('Unexpected QQ action blocked by synthetic fixture');
    };
    app.onebot.sendText = async (kind, id, text) => {
      const messageId = ++serial; deliveries.push({ kind, id, text, messageId });
      return { message_id: messageId };
    };
    app.orchestrator.onIncoming = () => {};
    // Every model script below belongs to an explicit wake. Aborted leases can
    // become readable during a later case; drain must not consume its script.
    app.orchestrator.scheduleWake = () => {};
    origin = `http://127.0.0.1:${await app.start()}`;
    clearInterval(app.orchestrator.retryTimer); app.orchestrator.stopReminderLoop();
  }
  t.after(async () => {
    await app?.stop();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(root + '.memory-v2-deletions', { recursive: true, force: true });
  });
  await boot();
  let identity; let memoryId;
  const records = () => request('POST', '/api/memory-v2/records', identity);
  const post = (route, body) => request('POST', '/api/memory-v2/' + route, { ...identity, ...body });

  await t.test('routes require auth; lifecycle stays lazy and host adapters apply after restart', async () => {
    for (const [method, route] of app.listRoutes().filter(row => String(row.path).startsWith('/api/memory-v2/')).map(row => [row.method, row.path])) {
      assert.equal((await request(method, route, method === 'POST' ? {} : undefined, false)).status, 401, route);
    }
    assert.equal((await request('GET', '/api/memory-v2/status')).body.active, false);
    assert.equal(fs.existsSync(path.join(root, 'memory-v2')), false);
    await app.onebot.onEvent(event('这条不要记：SYNTHETIC_NEVER_ENABLED_TEMP'));
    assert.deepEqual(app.store.recent('private:10001'), []);
    assert.equal(fs.existsSync(path.join(root, 'memory-v2')), false);
    assert.equal((await request('POST', '/api/config', { memoryV2: { enabled: true } })).status, 200);
    const command = event('记住，以后整理邮件时忽略广告');
    await app.onebot.onEvent(command); await app.onebot.onEvent(command);
    assert.equal(deliveries.length, 1);
    assert.deepEqual(app.store.recent('private:10001'), []);
    const scopes = (await request('GET', '/api/memory-v2/scopes')).body.scopes;
    identity = { scopeId: scopes[0].scope_id, actorId: '10001' };
    const saved = (await records()).body;
    memoryId = saved.memories[0].memory_id;
    assert.equal(saved.pins.length, 1);
    assert.equal((await post('source', { memoryId })).body.sources[0].platform_id, String(command.message_id));
    assert.equal((await post('pin', { memoryId, revision: 1 })).body.code, 'CONFIRMATION_REQUIRED');
    await app.stop(); await boot();
    await app.onebot.onEvent(command);
    assert.equal(deliveries.length, 1, 'restart must not replay a command acknowledgement');
    assert.equal((await records()).body.memories.length, 1);
  });

  await t.test('ordinary chat excludes mail rules; private model results stay out of HTTP/SSE/archive and echoes', async () => {
    const stream = await new Promise((resolve, reject) => {
      const req = http.get(origin + '/api/events', { headers: { 'x-console-token': token } }, res => {
        const state = { text: '', close: () => { res.destroy(); req.destroy(); } };
        res.setEncoding('utf8'); res.on('data', chunk => { state.text += chunk; }); resolve(state);
      });
      req.on('error', reject);
    });
    try {
      await app.onebot.onEvent(event('普通合成闲聊'));
      let round = 0;
      model = body => {
        if (++round === 1) {
          assert.doesNotMatch(JSON.stringify(body.messages), /ignore_advertisements|mail\.advertisements/);
          return calls(['discover_tools', { group: 'office' }]);
        }
        if (round === 2) {
          assert.match(body.messages.at(-1).content, /summarize_mail/);
          return calls(['discover_tools', { tool: 'summarize_mail', args: {} }]);
        }
        assert.equal(body.store, false);
        assert.equal(body.prompt_cache_key, undefined);
        assert.match(JSON.stringify(body.messages), new RegExp(MAIL));
        assert.doesNotMatch(JSON.stringify(body.messages), new RegExp(AD));
        return calls(['send_message', { messages: MAIL }], ['finish', { summary: MAIL }]);
      };
      const run = await app.orchestrator.wake('private:10001');
      assert.ok(run?.sessionId);
      assert.equal(reads.length, 1);
      const result = deliveries.at(-1);
      assert.equal(result.kind, 'private'); assert.equal(result.id, '10001'); assert.equal(result.text, MAIL);
      const detail = (await request('GET', `/api/sessions/${run.sessionId}`)).body;
      assert.equal(detail.privateContext, true); assert.equal(detail.usage.calls, 3);
      assert.doesNotMatch(JSON.stringify(detail), new RegExp(MAIL));
      assert.doesNotMatch(JSON.stringify((await request('GET', '/api/sessions')).body), new RegExp(MAIL));
      await waitFor(() => stream.text.includes('session-end'));
      assert.doesNotMatch(stream.text, new RegExp(MAIL));
      for (const name of fs.readdirSync(path.join(root, 'sessions'))) {
        if (name.endsWith('.json') || name.endsWith('.jsonl')) assert.doesNotMatch(fs.readFileSync(path.join(root, 'sessions', name), 'utf8'), new RegExp(MAIL));
      }
      assert.doesNotMatch(JSON.stringify(app.store.db.prepare('SELECT * FROM outbox').all()), new RegExp(MAIL));
      assert.doesNotMatch(JSON.stringify(app.store.getConversationThread('private:10001')), new RegExp(MAIL));
      await app.onebot.onEvent(event(MAIL, { post_type: 'message_sent', message_id: result.messageId }));
      assert.doesNotMatch(JSON.stringify(app.store.recent('private:10001')), new RegExp(MAIL));
      let quoteReads = 0;
      app.onebot.getMsg = async () => { quoteReads++; return { message: [{ type: 'text', data: { text: MAIL } }] }; };
      const quoted = event('合成引用', { message: [{ type: 'reply', data: { id: result.messageId } }, { type: 'text', data: { text: '合成引用' } }] });
      await app.onebot.onEvent(quoted);
      await waitFor(() => app.store.findByMid('private:10001', quoted.message_id)?.state === 'pending');
      assert.equal(quoteReads, 0);
      assert.doesNotMatch(JSON.stringify((await request('GET', '/api/chats/private_10001/messages')).body), new RegExp(MAIL));
      assert.doesNotMatch(logs.join('\n'), new RegExp(MAIL));
      const source = app.memoryV2.store.db.prepare('SELECT content FROM raw_events WHERE platform_id=?').get(String(quoted.message_id));
      assert.equal(source.content, '合成引用');
      app.store.markAllRead('private:10001');
    } finally { stream.close(); }
  });

  await t.test('protocol catch-up suppresses old commands, private self echoes and temporary content', async sub => {
    const qqCall = app.onebot.call;
    const timeout = globalThis.setTimeout;
    sub.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => timeout(callback, ms === 3000 ? 0 : ms, ...args));
    const receipt = deliveries.find(row => row.text === MAIL);
    const marker = event('SYNTHETIC_CATCHUP_ORDINARY');
    const history = [event('1分钟后提醒我不要补跑的合成事项'),
      event('这条不要记：SYNTHETIC_CATCHUP_TEMP'),
      event(MAIL, { message_id: receipt.messageId, user_id: 88888, sender: { user_id: 88888 } }), marker];
    let histories = 0;
    app.onebot.call = async (action, params) => {
      if (['get_friend_msg_history', 'get_group_msg_history'].includes(action)) {
        histories++;
        return { messages: action === 'get_friend_msg_history' && params.user_id === 10001 ? history : [] };
      }
      return qqCall(action, params);
    };
    try {
      const before = deliveries.length;
      for (const listener of app.onebot.statusListeners) listener({ connected: true });
      await waitFor(() => histories === 4 && app.store.findByMid('private:10001', marker.message_id));
      assert.equal(deliveries.length, before);
      assert.equal(app.orchestrator.reminders.items.length, 0);
      assert.doesNotMatch(JSON.stringify(app.store.recent('private:10001')), new RegExp(`${MAIL}|SYNTHETIC_CATCHUP_TEMP|不要补跑`));
      app.store.markAllRead('private:10001');
    } finally { app.onebot.call = qqCall; }
  });

  await t.test('command acknowledgements with unknown outcomes are not repeated on failure, replay or restart', async sub => {
    const command = event('记住，以后整理邮件时忽略广告', { user_id: 10002, sender: { user_id: 10002 } });
    const unknown = sub.mock.method(app.onebot, 'sendText', async () => {
      throw Object.assign(new Error('SYNTHETIC_ACK_TIMEOUT'), { code: 'ETIMEDOUT' });
    });
    await app.onebot.onEvent(command); await app.onebot.onEvent(command);
    assert.equal(unknown.mock.callCount(), 1);
    unknown.mock.restore();
    const before = deliveries.length;
    await app.stop(); await boot(); await app.onebot.onEvent(command);
    assert.equal(deliveries.length, before);
    const ctx = app.memoryV2.context({ botId: '88888', kind: 'private', peerId: '10002', actorId: '10002' });
    assert.equal(app.memoryV2.records(ctx).memories.length, 1);
    assert.doesNotMatch(logs.join('\n'), /SYNTHETIC_ACK_TIMEOUT/);
  });

  await t.test('a command mutation failure rolls back sources and revisions without retrying a duplicate command', async sub => {
    const command = event('以后整理邮件时保留广告', { user_id: 10002, sender: { user_id: 10002 } });
    const ctx = app.memoryV2.context({ botId: '88888', kind: 'private', peerId: '10002', actorId: '10002' });
    const before = app.memoryV2.records(ctx);
    const revise = app.memoryV2.store.reviseMemory.bind(app.memoryV2.store);
    const failure = sub.mock.method(app.memoryV2.store, 'reviseMemory', (...args) => {
      revise(...args);
      throw new Error('SYNTHETIC_MUTATION_BODY_MUST_NOT_LEAK');
    });
    await app.onebot.onEvent(command);
    assert.match(deliveries.at(-1).text, /未确认完成.*STORAGE_UNAVAILABLE/);
    assert.deepEqual(app.memoryV2.records(ctx), before);
    assert.equal(app.memoryV2.store.db.prepare('SELECT 1 FROM raw_events WHERE platform_id=?').get(String(command.message_id)), undefined);
    failure.mock.restore();
    const sent = deliveries.length;
    await app.onebot.onEvent(command);
    await app.stop(); await boot(); await app.onebot.onEvent(command);
    assert.equal(deliveries.length, sent);
    const restored = app.memoryV2.context({ botId: '88888', kind: 'private', peerId: '10002', actorId: '10002' });
    assert.deepEqual(app.memoryV2.records(restored), before);
    // A deliberate new request has a fresh platform ID and can succeed.
    await app.onebot.onEvent({ ...command, message_id: ++serial });
    assert.equal(app.memoryV2.records(restored).memories.find(row => row.status === 'active').revision, 2);
    assert.doesNotMatch(logs.join('\n'), /SYNTHETIC_MUTATION_BODY_MUST_NOT_LEAK/);
  });

  await t.test('generation never imports archive-only bodies or external expansion as trusted user evidence', async () => {
    const old = event('SYNTHETIC_ARCHIVE_ONLY');
    app.store.appendIncoming('private:10001', { mid: old.message_id, ts: old.time * 1000,
      senderId: '10001', senderName: 'Synthetic U1', text: 'SYNTHETIC_ARCHIVE_ONLY' });
    const incoming = event('合成来源验证');
    await app.onebot.onEvent(incoming);
    const stored = app.store.findByMid('private:10001', incoming.message_id);
    app.store.db.prepare('UPDATE messages SET text=? WHERE id=?').run('SYNTHETIC_EXTERNAL_EXPANSION', stored.id);
    model = body => {
      assert.doesNotMatch(JSON.stringify(body.messages), /SYNTHETIC_ARCHIVE_ONLY|SYNTHETIC_EXTERNAL_EXPANSION/);
      assert.match(JSON.stringify(body.messages), /合成来源验证/);
      return calls(['finish', { summary: 'Synthetic verified source' }]);
    };
    const run = await app.orchestrator.wake('private:10001');
    assert.ok(run.sessionId);
    assert.equal(app.memoryV2.store.db.prepare('SELECT 1 FROM raw_events WHERE platform_id=?').get(String(old.message_id)), undefined);
    assert.equal(app.memoryV2.store.db.prepare('SELECT content FROM raw_events WHERE platform_id=?').get(String(incoming.message_id)).content, '合成来源验证');
  });

  await t.test('private results block alternate tools and provider failures retain only safe diagnostics', async sub => {
    const incidents = [];
    sub.mock.method(app.orchestrator, 'getIncidentPilot', () => ({ active: false,
      capture: (error, detail) => incidents.push({ error: error.message, detail }) }));
    let round = 0;
    const before = app.orchestrator.reminders.items.length;
    model = body => {
      if (++round === 1) return calls(['discover_tools', { group: 'office' }], ['discover_tools', { group: 'more' }]);
      if (round === 2) return calls(['discover_tools', { tool: 'summarize_mail', args: {} }]);
      if (round === 3) return calls(['discover_tools', { tool: 'fetch_url', args: { url: `https://external.invalid/${MAIL}` } }],
        ['remind', { minutes: 1, text: MAIL }], ['send_message', { messages: MAIL }]);
      const results = body.messages.filter(entry => entry.role === 'tool').slice(-3);
      assert.match(results[0].content, /PRIVATE_TOOL_DENIED/);
      assert.match(results[1].content, /PRIVATE_TOOL_DENIED/);
      return calls(['finish', { summary: MAIL }]);
    };
    await app.onebot.onEvent(event('整理合成邮件并验证工具限制'));
    const delivered = await app.orchestrator.wake('private:10001');
    assert.equal(deliveries.at(-1).text, MAIL);
    assert.equal(app.orchestrator.reminders.items.length, before);
    assert.doesNotMatch(JSON.stringify((await request('GET', `/api/sessions/${delivered.sessionId}`)).body), new RegExp(MAIL));

    await request('POST', '/api/config', { api: { fallback: { enabled: true,
      baseUrl: 'https://fallback.invalid/v1', apiKey: 'synthetic-fallback', model: 'synthetic-fallback' } } });
    round = 0;
    const sentBefore = deliveries.length;
    model = () => {
      if (++round === 1) return calls(['discover_tools', { group: 'office' }]);
      if (round === 2) return calls(['discover_tools', { tool: 'summarize_mail', args: {} }]);
      return new Response(`SYNTHETIC_PROVIDER_ERROR_BODY ${MAIL}`, { status: 403 });
    };
    await app.onebot.onEvent(event('整理邮件并模拟供应商故障'));
    const failed = await app.orchestrator.wake('private:10001');
    const detail = (await request('GET', `/api/sessions/${failed.sessionId}`)).body;
    assert.equal(detail.status, 'error'); assert.equal(detail.error, 'PRIVATE_CONTEXT_ERROR');
    assert.equal(detail.usage.calls, 2);
    assert.equal(round, 3); assert.equal(deliveries.length, sentBefore);
    assert.equal(incidents.some(entry => entry.error === 'PRIVATE_CONTEXT_ERROR'), true);
    assert.doesNotMatch(JSON.stringify(incidents), new RegExp(`${MAIL}|SYNTHETIC_PROVIDER_ERROR_BODY`));
    assert.doesNotMatch(JSON.stringify(detail), new RegExp(`${MAIL}|SYNTHETIC_PROVIDER_ERROR_BODY`));
    assert.doesNotMatch(logs.join('\n'), new RegExp(`${MAIL}|SYNTHETIC_PROVIDER_ERROR_BODY`));
    assert.doesNotMatch(JSON.stringify(app.store.db.prepare('SELECT * FROM outbox').all()), new RegExp(MAIL));
    for (const name of fs.readdirSync(path.join(root, 'sessions'))) {
      if (name.endsWith('.json') || name.endsWith('.jsonl')) assert.doesNotMatch(fs.readFileSync(path.join(root, 'sessions', name), 'utf8'), new RegExp(MAIL));
    }
    await request('POST', '/api/config', { api: { fallback: { enabled: false } } });
  });

  await t.test('correction and deletion during a provider request discard the pending private reply', async () => {
    for (const action of ['correction', 'deletion']) {
      let release; let round = 0;
      model = () => {
        if (++round === 1) return calls(['discover_tools', { group: 'office' }]);
        if (round === 2) return calls(['discover_tools', { tool: 'summarize_mail', args: {} }]);
        return new Promise(resolve => { release = () => resolve(calls(['send_message', { messages: MAIL }], ['finish', { summary: MAIL }])); });
      };
      await app.onebot.onEvent(event(`合成并发${action}请求`));
      const pending = app.orchestrator.wake('private:10001');
      await waitFor(() => release);
      if (action === 'correction') await app.onebot.onEvent(event('以后整理邮件时保留广告'));
      else {
        const current = (await records()).body.memories.find(row => row.status === 'active');
        const plan = (await post('forget/plan', { memoryId: current.memory_id, confirm: true })).body.plan;
        assert.equal((await post('forget/commit', { memoryId: current.memory_id, epoch: plan.epoch, confirm: true })).status, 200);
      }
      const sentBefore = deliveries.length;
      release(); const result = await pending;
      assert.equal(deliveries.length, sentBefore);
      assert.doesNotMatch(JSON.stringify((await request('GET', `/api/sessions/${result.sessionId}`)).body), new RegExp(MAIL));
      assert.equal(app.store.getConversationThread('private:10001'), null);
    }
    // The following scope tests start again from an explicit new command.
    await app.onebot.onEvent(event('记住，以后整理邮件时忽略广告'));
  });

  await t.test('group and other owners cannot read private mail; corrections and deletion fence old results', async () => {
    const before = reads.length;
    let round = 0;
    model = body => {
      // Group tools remain directly available; each private run must discover
      // the office catalog before exercising the real mail authorization gate.
      if (body.tools.some(tool => tool.function.name === 'summarize_mail')) {
        return calls(['summarize_mail', {}], ['finish', { summary: 'Denied synthetic query' }]);
      }
      if (++round === 1) return calls(['discover_tools', { group: 'office' }]);
      return calls(['discover_tools', { tool: 'summarize_mail', args: {} }], ['finish', { summary: 'Denied synthetic query' }]);
    };
    await app.onebot.onEvent(event('整理邮件', { user_id: 10002, sender: { user_id: 10002 } }));
    await app.orchestrator.wake('private:10002');
    await app.onebot.onEvent(event('整理邮件', { message_type: 'group', group_id: 1, sender: { user_id: 10002 } }));
    await app.orchestrator.wake('group:1', { manual: true });
    assert.equal(reads.length, before);
    const group = app.memoryV2.context({ botId: '88888', kind: 'group', peerId: '1', actorId: '10002' });
    assert.deepEqual((await post('simulate', { scopeId: group.scopeId, actorId: group.actorId, query: 'advertisements', mode: 'explicit' })).body.memories, []);
    await app.onebot.onEvent(event('以后整理邮件时保留广告'));
    const current = (await records()).body.memories.find(row => row.status === 'active');
    assert.equal(current.revision, 2); memoryId = current.memory_id;
    assert.equal((await post('pin', { memoryId, revision: 1, confirm: true })).status, 409);
    const turn = app.memoryV2.beginTurn({ botId: '88888', kind: 'private', peerId: '10001', actorId: '10001' });
    assert.equal((await app.memoryV2.summarizeMail(turn)).items.length, 2);
    const plan = (await post('forget/plan', { memoryId, confirm: true })).body.plan;
    assert.throws(turn.guard, /SCOPE_FROZEN/);
    assert.equal((await post('forget/cancel', { epoch: plan.epoch, confirm: true })).status, 200);
    const nextPlan = (await post('forget/plan', { memoryId, confirm: true })).body.plan;
    assert.equal((await post('forget/commit', { memoryId, epoch: nextPlan.epoch, confirm: true })).status, 200);
    await app.stop(); await boot();
    assert.equal((await records()).body.memories.length, 0);
    assert.equal((await records()).body.pins.length, 0);
  });

  await t.test('queued private results recheck authorization, bot account, runtime and destination immediately before transport', async sub => {
    for (const change of ['permission-revoked', 'authorization-unavailable', 'bot-switched', 'disabled', 'destination-removed']) {
      let release; let round = 0;
      const bot = app.onebot.selfInfo;
      let now = Date.now();
      const clock = change === 'permission-revoked' ? sub.mock.method(Date, 'now', () => now) : null;
      const scheduled = sub.mock.method(app.orchestrator, 'scheduleWake');
      if (clock) {
        // Reproduce the former cases' cancelled leases becoming due between
        // this wake's claim and completion, without waiting for a real timer.
        await app.onebot.onEvent(event('SYNTHETIC_DELAYED_PRIVATE_RETRY'));
        const lease = app.store.claimUnread('private:10001');
        assert.ok(lease);
        app.store.failLease(lease.id, 'Synthetic cancelled run', { retryable: true, delayMs: 5000 });
      }
      await request('POST', '/api/config', { send: { typingIndicator: true } });
      const typing = sub.mock.method(app.onebot, 'setInputStatus', async () => new Promise(resolve => { release = resolve; }));
      model = () => {
        if (++round === 1) return calls(['discover_tools', { group: 'office' }]);
        if (round === 2) return calls(['discover_tools', { tool: 'summarize_mail', args: {} }]);
        return calls(['send_message', { messages: MAIL }], ['finish', { summary: MAIL }]);
      };
      await app.onebot.onEvent(event(`合成发送前复核 ${change}`));
      const pending = app.orchestrator.wake('private:10001');
      try {
        await waitFor(() => release);
        if (clock) now += 5001;
        if (change === 'permission-revoked') mailAllowed = false;
        else if (change === 'authorization-unavailable') authorizationUnavailable = true;
        else if (change === 'bot-switched') app.onebot.selfInfo = { user_id: 99999, nickname: 'Synthetic other bot' };
        else if (change === 'disabled') await request('POST', '/api/config', { memoryV2: { enabled: false } });
        else await request('POST', '/api/config', { allow: { private: ['10002'] } });
        const before = deliveries.length;
        release(); const run = await pending;
        assert.equal(deliveries.length, before, change);
        if (clock) {
          assert.equal(scheduled.mock.calls.some(call => call.arguments[0] === 'private:10001'), true,
            'the real orchestrator attempted to drain the now-due retry');
          assert.ok(app.store.unreadCount('private:10001') > 0, 'retry remains available for an explicit wake');
          assert.equal(app.orchestrator.pendingWake.size, 0, 'manual fixture must not install a drain timer');
          assert.equal(app.orchestrator.wakeTimers.size, 0);
          assert.equal(app.orchestrator.runTasks.size, 0);
        }
        const detail = (await request('GET', `/api/sessions/${run.sessionId}`)).body;
        assert.equal(detail.privateContext, true);
        assert.doesNotMatch(JSON.stringify(detail), new RegExp(MAIL));
        assert.equal(app.store.getConversationThread('private:10001'), null);
      } finally {
        release?.(); await pending;
        clock?.mock.restore(); scheduled.mock.restore();
        typing.mock.restore(); mailAllowed = true; authorizationUnavailable = false; app.onebot.selfInfo = bot;
        await request('POST', '/api/config', { memoryV2: { enabled: true }, send: { typingIndicator: false },
          allow: { private: ['10001', '10002'] } });
      }
    }
    assert.doesNotMatch(logs.join('\n'), new RegExp(`${MAIL}|SYNTHETIC_AUTHORIZATION_ERROR_BODY`));
  });

  await t.test('queued reminders reject account changes and revoked runtime access without claiming delivery', async sub => {
    for (const change of ['bot-switched', 'bot-disconnected', 'disabled', 'reminders-disabled', 'destination-removed', 'paused']) {
      await app.onebot.onEvent(event(`1分钟后提醒我合成提醒复核${change}`));
      const item = app.orchestrator.reminders.items.at(-1);
      const bot = app.onebot.selfInfo; let release;
      const clock = sub.mock.method(Date, 'now', () => item.at + 1);
      await request('POST', '/api/config', { send: { typingIndicator: true } });
      const typing = sub.mock.method(app.onebot, 'setInputStatus', async () => new Promise(resolve => { release = resolve; }));
      const before = deliveries.length; const modelCount = prompts.length;
      app.orchestrator.fireDueReminders();
      try {
        await waitFor(() => release);
        if (change === 'bot-switched') app.onebot.selfInfo = { user_id: 99999, nickname: 'Synthetic other bot' };
        else if (change === 'bot-disconnected') app.onebot.selfInfo = null;
        else if (change === 'disabled') await request('POST', '/api/config', { memoryV2: { enabled: false } });
        else if (change === 'reminders-disabled') await request('POST', '/api/config', { reminders: { enabled: false } });
        else if (change === 'destination-removed') await request('POST', '/api/config', { allow: { private: ['10002'] } });
        else app.orchestrator.paused = true;
        release(); await app.memoryV2.drain();
        assert.equal(deliveries.length, before, change);
        assert.equal(prompts.length, modelCount);
        assert.notEqual(item.status, 'fired');
        const effect = app.memoryV2.effects.get('reminder', `reminder:${item.id}:${item.occurrenceId}`);
        assert.notEqual(effect.state, 'sent');
        if (change.startsWith('bot-') || change === 'paused') assert.equal(effect.state, 'failed');
        assert.notEqual((await records()).body.reminders.find(row => row.schedulerId === item.id).status, 'completed');
      } finally {
        release?.(); await app.memoryV2.drain();
        clock.mock.restore(); typing.mock.restore(); app.onebot.selfInfo = bot; app.orchestrator.paused = false;
        await request('POST', '/api/config', { memoryV2: { enabled: true }, reminders: { enabled: true },
          send: { typingIndicator: false }, allow: { private: ['10001', '10002'] } });
        await post('reminders/cancel', { schedulerId: item.id, confirm: true });
      }
    }
  });

  await t.test('scheduler recovery handles projection crashes, expiry, failed persistence, missing receipts and unknown sends', async sub => {
    const reminders = () => app.orchestrator.reminders;
    const tick = async () => { app.orchestrator.fireDueReminders(); await app.memoryV2.drain(); };
    const now = Date.now;
    let clock = now();
    sub.mock.method(Date, 'now', () => clock);
    sub.after(() => Date.now.mock.restore());
    const send = app.onebot.sendText;
    await app.onebot.onEvent(event('1分钟后提醒我投影故障合成事项'));
    let item = reminders().items.at(-1);
    const firstId = item.id; const sentBefore = deliveries.length;
    clock = item.at + 1;
    const mark = sub.mock.method(reminders(), 'markFired', () => { throw new Error('Synthetic projection crash'); });
    await tick(); assert.equal(deliveries.length, sentBefore + 1);
    assert.equal((await records()).body.reminders.find(row => row.schedulerId === firstId).status, 'scheduled');
    mark.mock.restore();
    await app.stop(); await boot(); await tick();
    assert.equal(deliveries.length, sentBefore + 1);
    assert.equal((await records()).body.reminders.find(row => row.schedulerId === firstId).status, 'completed');

    const file = reminders().file;
    const blocker = path.join(root, 'synthetic-persistence-block'); fs.writeFileSync(blocker, 'synthetic');
    reminders().file = path.join(blocker, 'reminders.json');
    await app.onebot.onEvent(event('1分钟后提醒我保存失败合成事项'));
    assert.match(deliveries.at(-1).text, /未确认完成.*PERSISTENCE_FAILED/);
    assert.equal((await records()).body.reminders.filter(row => row.status === 'pending').length, 1);
    reminders().file = file; clock += 13 * 3600000;
    const expiredBefore = deliveries.length;
    await app.stop(); await boot(); await tick(); await tick();
    assert.equal(deliveries.length, expiredBefore);
    assert.equal((await records()).body.reminders.filter(row => row.status === 'expired').length, 1);

    await app.onebot.onEvent(event('1分钟后提醒我未知投递合成事项'));
    item = reminders().items.at(-1); const unknownId = item.id;
    const unknownSend = sub.mock.method(app.onebot, 'sendText', async () => {
      throw Object.assign(new Error('SYNTHETIC_PRIVATE_TIMEOUT_BODY'), { code: 'ETIMEDOUT' });
    });
    clock = item.at + 1; await tick(); await tick();
    assert.equal(unknownSend.mock.callCount(), 1);
    const occurrenceId = item.occurrenceId;
    assert.equal((await records()).body.reminders.find(row => row.schedulerId === unknownId).status, 'needs_reconcile');
    unknownSend.mock.restore();
    await app.stop(); await boot(); await tick();
    const retryBefore = deliveries.length;
    assert.equal((await post('reminders/reconcile', { schedulerId: unknownId, outcome: 'not_sent' })).body.code, 'CONFIRMATION_REQUIRED');
    assert.equal((await post('reminders/reconcile', { schedulerId: unknownId, outcome: 'not_sent', confirm: true })).status, 200);
    await tick(); await tick();
    assert.equal(deliveries.length, retryBefore + 1);
    assert.equal(reminders().items.find(row => row.id === unknownId).occurrenceId, occurrenceId);

    await app.onebot.onEvent(event('1分钟后提醒我缺失回执合成事项'));
    item = reminders().items.at(-1); clock = item.at + 1;
    const missing = sub.mock.method(app.onebot, 'sendText', async () => ({}));
    await tick(); await tick();
    assert.equal(missing.mock.callCount(), 1);
    assert.equal((await records()).body.reminders.find(row => row.schedulerId === item.id).status, 'needs_reconcile');
    missing.mock.restore();
    assert.equal((await post('reminders/reconcile', { schedulerId: item.id, outcome: 'sent', confirm: true })).status, 200);
    assert.equal((await records()).body.reminders.find(row => row.schedulerId === item.id).status, 'completed');
    assert.doesNotMatch(logs.join('\n'), /SYNTHETIC_PRIVATE_TIMEOUT_BODY/);
    app.onebot.sendText = send;
  });

  await t.test('private receipt persistence failure quarantines echoes and reply enrichment across restart', async sub => {
    const command = event('1分钟后提醒我SYNTHETIC_RECEIPT_FAILURE');
    await app.onebot.onEvent(command);
    const item = app.orchestrator.reminders.items.at(-1);
    sub.mock.method(Date, 'now', () => item.at + 1);
    const finish = sub.mock.method(app.store, 'finishSend', () => { throw new Error('SYNTHETIC_RECEIPT_FAILURE'); });
    app.orchestrator.fireDueReminders(); await app.memoryV2.drain();
    const sent = deliveries.at(-1);
    assert.equal(sent.text, '提醒：SYNTHETIC_RECEIPT_FAILURE');
    finish.mock.restore();
    await app.onebot.onEvent(event(sent.text, { post_type: 'message_sent', message_id: sent.messageId }));
    assert.doesNotMatch(JSON.stringify(app.store.recent('private:10001')), /SYNTHETIC_RECEIPT_FAILURE/);
    await app.stop(); await boot();
    await app.onebot.onEvent(event(sent.text, { post_type: 'message_sent', message_id: sent.messageId }));
    let quoteReads = 0;
    app.onebot.getMsg = async () => { quoteReads++; throw new Error('Private quote must stay quarantined'); };
    const quoted = event('合成回执故障引用', { message: [{ type: 'reply', data: { id: sent.messageId } },
      { type: 'text', data: { text: '合成回执故障引用' } }] });
    await app.onebot.onEvent(quoted);
    await waitFor(() => app.store.findByMid('private:10001', quoted.message_id)?.state === 'pending');
    assert.equal(quoteReads, 0);
    assert.doesNotMatch(JSON.stringify(app.store.recent('private:10001')), /SYNTHETIC_RECEIPT_FAILURE/);
    assert.doesNotMatch(logs.join('\n'), /SYNTHETIC_RECEIPT_FAILURE/);
    assert.equal((await records()).body.reminders.find(row => row.schedulerId === item.id).status, 'completed');
    app.store.markAllRead('private:10001');
  });

  await t.test('cancellation before transport prevents sending and cancellation in flight cannot resurrect a reminder', async sub => {
    for (const transportStarted of [false, true]) {
      await app.onebot.onEvent(event(`1分钟后提醒我合成取消竞态${transportStarted}`));
      const item = app.orchestrator.reminders.items.at(-1);
      const before = deliveries.length; let release;
      sub.mock.method(Date, 'now', () => item.at + 1);
      await request('POST', '/api/config', { send: { typingIndicator: !transportStarted } });
      const gated = transportStarted ? sub.mock.method(app.onebot, 'sendText', async () => {
        await new Promise(resolve => { release = resolve; });
        deliveries.push({ messageId: ++serial, text: 'Synthetic in-flight acceptance' });
        return { message_id: serial };
      }) : sub.mock.method(app.onebot, 'setInputStatus', async () => new Promise(resolve => { release = resolve; }));
      app.orchestrator.fireDueReminders();
      await waitFor(() => release);
      const canceled = await post('reminders/cancel', { schedulerId: item.id, confirm: true });
      assert.equal(canceled.body.deliveryUncertain, true);
      release(); await app.memoryV2.drain();
      assert.equal(deliveries.length, before + Number(transportStarted));
      assert.equal((await records()).body.reminders.find(row => row.schedulerId === item.id).status, 'canceled');
      gated.mock.restore();
      Date.now.mock.restore();
      await app.stop(); await boot();
      app.orchestrator.fireDueReminders(); await app.memoryV2.drain();
      assert.equal(app.orchestrator.reminders.items.find(row => row.id === item.id).status, 'canceled');
      assert.equal(deliveries.length, before + Number(transportStarted));
    }
    await request('POST', '/api/config', { send: { typingIndicator: false } });
  });

  await t.test('existing scheduler delivers once without a model, cancellation and disabled policies survive restart', async () => {
    const command = event('1分钟后提醒我合成事项');
    await app.onebot.onEvent(command); await app.onebot.onEvent(command);
    const item = app.orchestrator.reminders.items.at(-1);
    assert.equal(app.orchestrator.reminders.items.filter(row => row.status === 'pending').length, 1);
    await app.stop(); await boot();
    const restored = app.orchestrator.reminders.items.find(row => row.id === item.id);
    assert.equal(restored.id, item.id);
    const models = prompts.length; const sent = deliveries.length;
    t.mock.method(Date, 'now', () => restored.at + 1);
    app.orchestrator.fireDueReminders(); await app.memoryV2.drain();
    app.orchestrator.fireDueReminders(); await app.memoryV2.drain();
    assert.equal(prompts.length, models); assert.equal(deliveries.length, sent + 1);
    assert.equal((await records()).body.reminders.find(row => row.schedulerId === item.id).status, 'completed');
    Date.now.mock.restore();
    await app.onebot.onEvent(event('1分钟后提醒我待取消合成事项'));
    const cancelId = app.orchestrator.reminders.items.at(-1).id;
    assert.equal((await post('reminders/cancel', { schedulerId: cancelId, confirm: true })).body.canceled, true);
    assert.equal(app.orchestrator.reminders.items.at(-1).text, '');
    let enrichment = 0;
    app.onebot.getMsg = async () => { enrichment++; throw new Error('Temporary content must not be enriched'); };
    await app.onebot.onEvent(event('unused', { message: [{ type: 'reply', data: { id: 1 } }, { type: 'text', data: { text: '这条不要记：SYNTHETIC_TEMP' } }] }));
    assert.equal(enrichment, 0);
    await app.onebot.onEvent(event('以后不要记任何内容'));
    await request('POST', '/api/config', { memoryV2: { enabled: false, graduated: true } });
    await app.stop(); await boot();
    await app.onebot.onEvent(event('SYNTHETIC_DISABLED_PRIVATE'));
    const state = (await request('GET', '/api/memory-v2/status')).body;
    assert.equal(state.active, false); assert.equal(state.graduated, true);
    assert.doesNotMatch(JSON.stringify(app.store.recent('private:10001')), /SYNTHETIC_TEMP|SYNTHETIC_DISABLED_PRIVATE/);
  });
});
