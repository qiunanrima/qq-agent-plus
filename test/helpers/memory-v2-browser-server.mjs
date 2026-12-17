// Browser fixture owns its temporary data and blocks every external transport.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { E2E_PORT, E2E_TOKEN } from '../browser/constants.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-memory-v2-browser-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
globalThis.fetch = async () => { throw new Error('Synthetic browser fixture blocks external network'); };
const { DEFAULT_CONFIG, updateConfig } = await import('../../src/core/config.js');
const { createApp } = await import('../../src/console/app.js');
const cfg = structuredClone(DEFAULT_CONFIG);
Object.assign(cfg.server, { host: '127.0.0.1', port: E2E_PORT, token: E2E_TOKEN });
cfg.runtime.mode = 'observe';
cfg.api = { ...cfg.api, apiKey: '', baseUrl: '', model: '', priceRemoteUrl: 'none' };
cfg.allow.groups = []; cfg.allow.private = ['10001', '10002'];
for (const name of ['plugins', 'proactive', 'groupGame', 'autoUpdate', 'dailyMoments', 'qzoneInteractions', 'groupDigest', 'adminBriefing']) cfg[name].enabled = false;
cfg.memoryV2 = { enabled: true, graduated: false };
updateConfig(cfg);
const app = createApp({ log: () => {} });
app.onebot.selfInfo = { user_id: 88888, nickname: 'Synthetic bot' };
app.onebot.connect = async () => {};
app.onebot.call = async action => {
  if (['get_friend_list', 'get_group_list'].includes(action)) return [];
  throw new Error('Synthetic browser fixture blocks QQ actions');
};
app.onebot.sendText = async () => { throw new Error('Synthetic browser fixture forbids sends'); };
app.memoryV2.sync();
for (const actorId of ['10001', '10002']) {
  const ctx = app.memoryV2.context({ botId: '88888', kind: 'private', peerId: actorId, actorId });
  app.memoryV2.rememberMailRule(ctx, { platformId: `rule-${actorId}`, content: `合成用户 ${actorId}：记住，以后整理邮件时忽略广告`, occurredAt: Date.now() }, true);
  app.memoryV2.createReminder(ctx, { platformId: `reminder-${actorId}`, content: '合成提醒', occurredAt: Date.now() }, { at: Date.now() + 3600000, content: '合成提醒' });
  if (actorId === '10001') for (const outcome of ['sent', 'not_sent']) {
    const link = app.memoryV2.createReminder(ctx, { platformId: `unknown-${outcome}`, content: '合成未知投递', occurredAt: Date.now() },
      { at: Date.now() + 3600000, content: '合成未知投递' });
    const item = app.orchestrator.reminders.items.find(item => item.id === link.scheduler_id);
    const occurrenceId = app.orchestrator.reminders.ensureOccurrenceId(item.id);
    const effect = app.memoryV2.effects.begin({ kind: 'reminder', chatKey: item.chatKey, idemKey: `reminder:${item.id}:${occurrenceId}` });
    app.memoryV2.effects.settle(effect.id, 'unknown');
    app.orchestrator.reminders.failDelivery(item.id, 'needs_reconcile');
    app.memoryV2.store.settleReminder(ctx, link.link_id, 'needs_reconcile');
  }
}
updateConfig({ memoryV2: { enabled: false }, reminders: { enabled: false } });
app.memoryV2.sync();
await app.start();
console.log('MEMORY_BROWSER_READY');
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  try { await app.stop(); }
  finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(root + '.memory-v2-deletions', { recursive: true, force: true });
  }
  process.exit(0);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
