import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-topic-ingress-'));
process.env.QQ_AGENT_DATA_DIR = directory;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const { DEFAULT_CONFIG, updateConfig } = await import('../src/core/config.js');
const { createApp } = await import('../src/console/app.js');

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error('Synthetic catch-up did not settle');
}

test('real app catch-up imports only fresh pending evidence and leaves old record-only history outside topics', async t => {
  const probe = http.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const cfg = structuredClone(DEFAULT_CONFIG);
  Object.assign(cfg.server, { host: '127.0.0.1', port, token: 'synthetic-topic-ingress-token' });
  cfg.runtime.mode = 'active'; cfg.runtime.paused = false;
  cfg.allow.groups = ['1']; cfg.allow.private = ['10001'];
  cfg.blocklist = { '1': ['10002'] };
  cfg.store.blacklistKeywords = ['BLACKLISTED_TEXT'];
  cfg.onebot.catchupReplyWindowMs = 60000;
  cfg.timeControl.enabled = false;
  cfg.memoryV2 = { enabled: true, work: { enabled: false }, retrieval: { automaticEnabled: false, vectorsEnabled: false } };
  for (const key of ['pacing', 'humanize', 'proactive', 'sticker', 'plugins', 'groupGame', 'autoUpdate']) cfg[key].enabled = false;
  cfg.conversation.replyGuardEnabled = false;
  cfg.send.typingIndicator = false;
  updateConfig(cfg);
  const logs = [], deliveries = [];
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected external network'); });
  const app = createApp({ log: (...args) => logs.push(args.join(' ')) });
  t.after(async () => {
    await app.stop();
    await waitFor(() => ![...app.sessions._writeStates.values()].some(state => state.busy));
    for (const suffix of ['', '.memory-v2-deletions', '.memory-v2-deletions-evolution', '.memory-v2-deletions-work']) {
      fs.rmSync(directory + suffix, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
  app.onebot.selfInfo = { user_id: 88888, nickname: 'Synthetic bot' };
  app.onebot.connect = async () => {};
  app.onebot.sendText = async (_kind, _id, text) => { deliveries.push(text); return { message_id: 99999 }; };
  let serial = 5000, histories = 0;
  const event = (text, extra = {}) => ({ post_type: 'message', message_type: 'private', user_id: 10001,
    sender: { user_id: 10001, nickname: 'Synthetic U1' }, time: Math.floor(Date.now() / 1000) - 10,
    message_id: ++serial, message: [{ type: 'text', data: { text } }], ...extra });
  const fresh = event('我想了解火星探测', { message: [
    { type: 'reply', data: { id: 'QUOTE' } }, { type: 'text', data: { text: '我想了解火星探测' } }
  ] });
  const stale = event('旧聊天不应导入', { time: Math.floor(Date.now() / 1000) - 7200 });
  const command = event('1分钟后提醒我喝水');
  const privacy = event('以后不要记任何内容');
  const temporary = event('这条不要记：PRIVATE_CATCHUP');
  const group = extra => ({ message_type: 'group', group_id: 1, ...extra });
  const blocked = event('BLOCKED_ACTOR', group({ user_id: 10002, sender: { user_id: 10002 } }));
  const blacklisted = event('BLACKLISTED_TEXT', group({}));
  app.onebot.getMsg = async () => ({ message: [{ type: 'text', data: { text: 'UNVERIFIED_QUOTE_BODY' } }], sender: { user_id: 123 } });
  app.onebot.call = async action => {
    if (action === 'get_friend_msg_history') {
      histories++;
      return { messages: [fresh, stale, command, privacy, temporary] };
    }
    if (action === 'get_group_msg_history') { histories++; return { messages: [blocked, blacklisted] }; }
    if (['get_group_info', 'get_group_member_info'].includes(action)) return {};
    if (['get_group_list', 'get_friend_list'].includes(action)) return [];
    throw new Error(`Unexpected synthetic QQ action: ${action}`);
  };
  const incoming = [];
  app.orchestrator.onIncoming = (key, entry) => incoming.push({ key, entry });
  app.orchestrator.scheduleWake = () => {};
  await app.start();
  clearInterval(app.orchestrator.retryTimer); app.orchestrator.stopReminderLoop();
  const timeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => timeout(callback, ms === 3000 ? 0 : ms, ...args));
  for (const listener of app.onebot.statusListeners) listener({ connected: true });
  await waitFor(() => histories === 2 && app.store.findByMid('private:10001', stale.message_id)
    && app.store.findByMid('private:10001', fresh.message_id)?.state === 'pending'
    && incoming.some(row => String(row.entry.mid) === String(fresh.message_id)));
  const db = app.memoryV2.store.db;
  const evidence = db.prepare('SELECT * FROM raw_events').all();
  assert.deepEqual(evidence.map(row => row.content), ['我想了解火星探测']);
  assert.equal(evidence[0].platform_id, String(fresh.message_id));
  const focus = app.memoryV2.prepareTopicTurn(app.memoryV2.beginTurn({ botId: '88888', kind: 'private', peerId: '10001', actorId: '10001' }), []);
  assert.match(JSON.stringify(focus.store.recent('private:10001')), /我想了解火星探测/);
  assert.doesNotMatch(JSON.stringify(focus.store.recent('private:10001')), /旧聊天|UNVERIFIED_QUOTE_BODY/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM topic_slots').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM ingress_receipts').get().n, 0);
  assert.equal(app.store.findByMid('private:10001', stale.message_id).state, 'acked');
  assert.ok(app.store.findByMid('private:10001', stale.message_id).text.includes('旧聊天'));
  assert.equal(app.store.findByMid('group:1', blocked.message_id), null);
  assert.equal(app.store.findByMid('group:1', blacklisted.message_id), null);
  assert.equal(app.orchestrator.reminders.items.length, 0);
  assert.equal(deliveries.length, 0);
  assert.ok(incoming.some(row => String(row.entry.mid) === String(fresh.message_id)));
  assert.ok(incoming.filter(row => String(row.entry.mid) === String(stale.message_id)).every(row => row.entry.state === 'acked'));
  assert.deepEqual(app.memoryV2.store.noStorePolicy(app.memoryV2.context({ botId: '88888', kind: 'private', peerId: '10001', actorId: '10001' })), []);
});
