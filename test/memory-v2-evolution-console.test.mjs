// Actual application ingress, provider requests, authenticated HTTP and sender.
// Every identity, credential, provider, mailbox and QQ transport is synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-evolution-console-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const { DEFAULT_CONFIG, updateConfig } = await import('../src/core/config.js');
const { createApp } = await import('../src/console/app.js');
const token = 'synthetic-evolution-console-token';
const FORMAT = 'SYNTHETIC_P3_SCOPED_FORMAT';
const MAIL = 'SYNTHETIC_P3_MAIL_BODY';
const calls = (...items) => ({ choices: [{ message: { content: null, tool_calls: items.map(([name, args], index) => ({
  id: `call-${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) }
})) } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });

test('P3 composes with real application ingress, HTTP approval, provider input and final delivery guards', async t => {
  const realFetch = globalThis.fetch, deliveries = [], prompts = [], logs = [];
  let serial = 100, readCount = 0, origin;
  let model = () => calls(['finish', { summary: 'Synthetic done.' }]);
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    assert.ok(String(url).startsWith('https://model.invalid/'), 'Unexpected external network');
    const body = JSON.parse(options.body); prompts.push(body);
    return Response.json(await model(body));
  });
  for (const method of ['log', 'warn', 'error', 'debug']) t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
  const listener = http.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const cfg = structuredClone(DEFAULT_CONFIG);
  Object.assign(cfg.server, { host: '127.0.0.1', port, token });
  cfg.runtime.mode = 'active'; cfg.allow.groups = []; cfg.allow.private = ['10001', '10002'];
  Object.assign(cfg.api, { baseUrl: 'https://model.invalid/v1', apiKey: '', model: 'synthetic', priceRemoteUrl: 'none' });
  cfg.memoryV2 = { enabled: true, graduated: false, evolution: { enabled: true, proceduresEnabled: true } };
  for (const name of ['pacing', 'humanize', 'proactive', 'sticker', 'plugins', 'groupGame', 'autoUpdate', 'dailyMoments', 'qzoneInteractions', 'groupDigest', 'adminBriefing']) cfg[name].enabled = false;
  cfg.conversation.replyGuardEnabled = false; cfg.conversation.mode = 'lifecycle';
  cfg.send.typingIndicator = false; cfg.send.hardSplitAt = 0;
  updateConfig(cfg);
  const app = createApp({ log: (...args) => logs.push(args.join(' ')), memoryV2Adapters: {
    authorize: ({ context }) => context.kind === 'private' && context.actorId === '10001',
    readMail: async () => { readCount++; return [{ id: 'synthetic-mail', summary: MAIL }]; }
  } });
  t.after(async () => {
    await app.stop();
    for (const directory of [root, root + '.memory-v2-deletions', root + '.memory-v2-deletions-evolution']) {
      await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
  app.onebot.selfInfo = { user_id: 88888, nickname: 'Synthetic bot' };
  app.onebot.connect = async () => {};
  app.onebot.call = async action => {
    if (['get_group_info', 'get_group_member_info'].includes(action)) return {};
    if (['get_friend_list', 'get_group_list'].includes(action)) return [];
    throw new Error('Unexpected QQ action');
  };
  app.onebot.sendText = async (kind, id, text) => {
    deliveries.push({ kind, id, text }); return { message_id: ++serial };
  };
  app.orchestrator.onIncoming = () => {};
  origin = `http://127.0.0.1:${await app.start()}`;
  clearInterval(app.orchestrator.retryTimer); app.orchestrator.stopReminderLoop();
  const request = async (route, body, authenticated = true) => {
    const response = await realFetch(origin + '/api/memory-v2/' + route, { method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close', ...(authenticated ? { 'x-console-token': token } : {}) },
      body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const ingress = async (text, actor = '10001') => {
    const messageId = ++serial;
    await app.onebot.onEvent({ post_type: 'message', message_type: 'private', user_id: Number(actor),
      sender: { user_id: Number(actor), nickname: `Synthetic ${actor}` }, time: Math.floor(Date.now() / 1000),
      message_id: messageId, message: [{ type: 'text', data: { text } }] });
    const ctx = app.memoryV2.context({ botId: '88888', kind: 'private', peerId: actor, actorId: actor });
    const row = app.memoryV2.store.db.prepare('SELECT event_id FROM raw_events WHERE platform_id=? AND scope_id=?').get(String(messageId), ctx.scopeId);
    return { identity: { scopeId: ctx.scopeId, actorId: actor }, source: { type: 'event', id: row.event_id } };
  };
  const first = await ingress(`以后回复格式：${FORMAT}`);
  const operate = async (action, input) => {
    const response = await request('evolution/operate', { ...first.identity, action, input, confirm: true });
    assert.equal(response.status, 200, JSON.stringify(response.body)); return response.body.result;
  };
  await t.test('opaque console authentication and scoped format reach only dynamic private model input', async () => {
    assert.equal((await request('evolution/records', first.identity, false)).status, 401);
    await operate('proposeProcedure', { name: 'chat-format', domain: 'chat', source: first.source, expectedVersion: 0, explicitFormat: true,
      spec: { trigger: 'chat', preconditions: [], steps: [], outputFormat: FORMAT, fallback: 'Ask.', toolVersions: {}, effects: [] } });
    model = body => {
      assert.match(JSON.stringify(body.messages.filter(message => message.role === 'user')), /当前会话的学习数据/);
      assert.doesNotMatch(JSON.stringify(body.messages.filter(message => message.role === 'system')), new RegExp(FORMAT));
      assert.equal(body.store, false);
      return calls(['send_message', { messages: 'SYNTHETIC_P3_PRIVATE_REPLY' }], ['finish', { summary: 'Done.' }]);
    };
    const run = await app.orchestrator.wake('private:10001'); assert.ok(run?.sessionId);
    assert.equal(deliveries.at(-1).text, 'SYNTHETIC_P3_PRIVATE_REPLY');
    assert.equal(app.orchestrator.sessions.get(run.sessionId)?.privateContext, true);
    const other = await ingress('Independent other user.', '10002');
    model = body => {
      assert.doesNotMatch(JSON.stringify(body.messages), new RegExp(FORMAT));
      return calls(['finish', { summary: 'Done.' }]);
    };
    await app.orchestrator.wake('private:10002');
    assert.deepEqual((await request('evolution/records', other.identity)).body.families, []);
  });
  await t.test('independent authorized tool reads validate the candidate through the real orchestrator', async () => {
    await operate('proposeProcedure', { name: 'mail-format', domain: 'mail', source: first.source, expectedVersion: 0,
      spec: { trigger: 'mail_summary', preconditions: [], steps: ['mail.read'], outputFormat: 'Short summaries.',
        fallback: 'Report unavailable data.', toolVersions: { 'mail.read': '1' }, effects: ['read'] } });
    for (let index = 0; index < 2; index++) {
      await ingress(`Independent mail summary request ${index}.`);
      let round = 0;
      model = body => {
        if (++round === 1) return calls(['discover_tools', { group: 'office' }]);
        if (round === 2) {
          assert.match(body.messages.at(-1).content, /summarize_mail/);
          return calls(['discover_tools', { tool: 'summarize_mail', args: {} }]);
        }
        assert.match(JSON.stringify(body.messages), new RegExp(MAIL));
        assert.equal(body.store, false);
        return calls(['finish', { summary: 'Synthetic summary received.' }]);
      };
      await app.orchestrator.wake('private:10001');
      assert.equal(round, 3, 'discover catalog, execute authorized read, consume private result');
    }
    assert.equal(readCount, 2);
    const record = (await request('evolution/records', first.identity)).body.families.find(family => family.name === 'mail-format');
    assert.equal(record.versions.find(version => version.is_current).body.stage, 'verified');
    assert.equal(record.versions.find(version => version.is_current).body.successCount, 2);
  });
  await t.test('deletion during provider generation prevents stale send and clears historical format bodies', async () => {
    await ingress('Start a synthetic pending reply.');
    let release, arrived;
    const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { arrived = resolve; });
    model = async () => { arrived(); await gate; return calls(['send_message', { messages: 'STALE_P3_REPLY' }], ['finish', { summary: 'Done.' }]); };
    const running = app.orchestrator.wake('private:10001');
    await started;
    try {
      const planned = await request('evolution/forget/plan', { ...first.identity, sources: [first.source], confirm: true });
      assert.equal(planned.status, 200);
      const committed = await request('evolution/forget/commit', { ...first.identity, planId: planned.body.plan.id, confirm: true });
      assert.equal(committed.status, 200);
    } finally { release(); await running; }
    assert.ok(!deliveries.some(delivery => delivery.text === 'STALE_P3_REPLY'));
    assert.doesNotMatch(JSON.stringify((await request('evolution/records', first.identity)).body), new RegExp(FORMAT));
    assert.doesNotMatch(logs.join('\n'), new RegExp(`${FORMAT}|${MAIL}`));
    assert.ok(prompts.length >= 6);
  });
});
