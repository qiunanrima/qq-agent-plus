import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { E2E_PORT, E2E_TOKEN } from '../browser/constants.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-evolution-browser-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
globalThis.fetch = async () => { throw new Error('Synthetic fixture blocks external network'); };
const { DEFAULT_CONFIG, updateConfig } = await import('../../src/core/config.js');
const { EVOLUTION_HOST_DEFAULTS } = await import('../../src/memory-v2/config.js');
const { createApp } = await import('../../src/console/app.js');
const cfg = structuredClone(DEFAULT_CONFIG);
Object.assign(cfg.server, { host: '127.0.0.1', port: E2E_PORT, token: E2E_TOKEN });
cfg.runtime.mode = 'observe';
Object.assign(cfg.api, { baseUrl: '', apiKey: '', model: '', priceRemoteUrl: 'none' });
cfg.allow.groups = []; cfg.allow.private = process.env.MEMORY_V2_P3_ACCEPTANCE === '1'
  ? ['10005', '10006'] : ['10001', '10002', '10003', '10004'];
for (const name of ['plugins', 'proactive', 'groupGame', 'autoUpdate', 'dailyMoments', 'qzoneInteractions', 'groupDigest', 'adminBriefing']) cfg[name].enabled = false;
cfg.memoryV2 = { enabled: true, graduated: true,
  evolution: { enabled: true, proceduresEnabled: true, crossScopeEnabled: true } };
updateConfig(cfg);
const app = createApp({ log: () => {}, memoryV2Adapters: {
  authorize: () => true, readMail: async () => [{ id: 'synthetic-mail', summary: 'Synthetic retained read receipt.' }]
} });
app.onebot.selfInfo = { user_id: 88888, nickname: 'Synthetic bot' };
app.onebot.connect = async () => {};
app.onebot.call = async action => {
  if (['get_friend_list', 'get_group_list'].includes(action)) return [];
  throw new Error('Synthetic fixture blocks QQ actions');
};
app.onebot.sendText = async () => { throw new Error('Synthetic fixture forbids sends'); };
app.memoryV2.sync();
const request = { url: '/synthetic-seed', headers: { 'x-console-token': E2E_TOKEN } };
const baseTime = Date.now() - 15 * 86400000;
// The independent P3 acceptance suite starts with retained sources but no
// derived families. The established browser scenarios keep their original seed.
const acceptance = process.env.MEMORY_V2_P3_ACCEPTANCE === '1';
for (const actorId of acceptance ? ['10005', '10006'] : ['10001', '10002', '10003', '10004']) {
  const identity = { botId: '88888', kind: 'private', peerId: actorId, actorId };
  const ctx = app.memoryV2.context(identity);
  const operate = (action, input) => app.memoryV2.evolution.operate(request, ctx, action, input);
  const baseline = operate('defineBaseline', { name: `synthetic-${actorId}`, text: 'Administrator identity.' });
  let growth, source;
  for (let index = 0; index < 3; index++) {
    await app.memoryV2.handleIngress({ ...identity, platformId: `${actorId}-${index}`,
      content: `SYNTHETIC_SOURCE_${actorId}_${index}`, occurredAt: baseTime + index * 7 * 86400000 });
    const row = app.memoryV2.store.db.prepare('SELECT event_id FROM raw_events WHERE platform_id=? AND scope_id=?').get(`${actorId}-${index}`, ctx.scopeId);
    source = { type: 'event', id: row.event_id };
    if (acceptance) continue;
    growth = operate('recordGrowth', { ...(growth ? { familyId: growth.familyId } : {
      name: `drawing-${actorId}`, domain: 'knowledge', baselineId: baseline.id }), source,
    behavior: `SYNTHETIC_LOCAL_BEHAVIOR_${actorId}`, expectedVersion: growth?.version || 0 });
    if (actorId === '10003') {
      if (index === 0) operate('proposeProcedure', { name: 'synthetic-verified-mail', domain: 'mail', source, expectedVersion: 0,
        spec: { trigger: 'mail_summary', preconditions: [], steps: ['mail.read'], outputFormat: 'SYNTHETIC_VERIFIED_MAIL_FORMAT',
          fallback: 'Report unavailable data.', toolVersions: { 'mail.read': '1' }, effects: ['read'] } });
      else await app.memoryV2.summarizeMail(app.memoryV2.beginTurn(identity));
    }
  }
  if (['10001', '10004'].includes(actorId)) operate('proposePublication', {
    growthIds: [growth.id], category: 'general_knowledge', text: 'SYNTHETIC_REVIEWED_GENERAL_TEXT'
  });
  if (actorId === '10003') {
    const run = app.memoryV2.store.db.prepare('SELECT id FROM evo_host_runs WHERE actor_id=? ORDER BY occurred_at LIMIT 1').get(actorId);
    await app.memoryV2.handleIngress({ ...identity, platformId: `${actorId}-rework`, content: `返工执行 ${run.id}`, occurredAt: Date.now() });
  }
}
if (acceptance) {
  updateConfig({ memoryV2: { enabled: false, graduated: false,
    evolution: { ...EVOLUTION_HOST_DEFAULTS } }, reminders: { enabled: false } });
  app.memoryV2.sync();
}
await app.start();
console.log('EVOLUTION_BROWSER_READY');
let stopping = false;
async function stop() {
  if (stopping) return; stopping = true;
  try { await app.stop(); }
  finally {
    for (const directory of [root, root + '.memory-v2-deletions', root + '.memory-v2-deletions-evolution']) fs.rmSync(directory, { recursive: true, force: true });
  }
  process.exit(0);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
