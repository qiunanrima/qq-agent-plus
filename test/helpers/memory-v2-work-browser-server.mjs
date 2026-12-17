// Isolated local application; all identities, tools, receipts and sends fake.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-work-browser-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
globalThis.fetch = async () => { throw new Error('Work fixture blocks external network'); };
const { DEFAULT_CONFIG, updateConfig } = await import('../../src/core/config.js');
const { createApp } = await import('../../src/console/app.js');
const config = structuredClone(DEFAULT_CONFIG);
Object.assign(config.server, { host: '127.0.0.1', port: Number(process.env.WORK_E2E_PORT || 33239), token: 'synthetic-work-browser' });
config.runtime.mode = 'active'; config.runtime.paused = false;
Object.assign(config.api, { baseUrl: '', apiKey: '', model: '', priceRemoteUrl: 'none' });
config.allow.groups = []; config.allow.private = ['10011', '10012'];
for (const name of ['plugins', 'proactive', 'groupGame', 'autoUpdate', 'dailyMoments', 'qzoneInteractions', 'groupDigest', 'adminBriefing']) config[name].enabled = false;
config.memoryV2 = { enabled: true, graduated: true, work: { enabled: true }, maintenance: { intervalMs: 300000 } };
updateConfig(config);
const tool = (risk, unknown = false) => ({ risk, version: '1', deterministic: true,
  validate: args => { if (Object.keys(args).length) throw new Error('Synthetic tool accepts no arguments'); return {}; },
  resolve: ({ ownerId }) => ({ ownerId, resource: 'synthetic:resource', revision: '1', action: 'synthetic.action', private: true }),
  execute: async ({ beforeCall }) => { beforeCall();
    if (unknown) throw new Error('Synthetic transport accepted but lost receipt');
    return { receipt: { id: 'SYNTHETIC_READ_RECEIPT', summary: 'SYNTHETIC_VERIFIED_RESULT', artifacts: [] } };
  } });
const app = createApp({ log: () => {}, memoryV2Adapters: {
  authorize: () => true, work: { authorize: () => true, verifyOwner: ({ ownerId, context }) => ownerId === context.actorId,
    tools: { 'synthetic.read': tool('L0'), 'synthetic.send': tool('L2'), 'synthetic.unknown': tool('L2', true) } }
} });
app.onebot.selfInfo = { user_id: 88888, nickname: 'Synthetic work bot' };
app.onebot.connect = async () => {};
app.onebot.call = async action => { if (['get_friend_list', 'get_group_list'].includes(action)) return []; throw new Error('Fixture blocks QQ actions'); };
app.onebot.sendText = async () => { throw new Error('Fixture forbids actual QQ sends'); };
app.memoryV2.sync();
for (const actorId of ['10011', '10012']) {
  const identity = { botId: '88888', kind: 'private', peerId: actorId, actorId };
  const ctx = app.memoryV2.context(identity), work = app.memoryV2.work;
  let serial = 0;
  const source = async () => {
    const platformId = `${actorId}-${++serial}`;
    await app.memoryV2.handleIngress({ ...identity, platformId, content: `SYNTHETIC_WORK_SOURCE_${serial}`, occurredAt: Date.now() });
    return app.memoryV2.store.db.prepare('SELECT event_id FROM raw_events WHERE platform_id=?').get(platformId).event_id;
  };
  const project = work.projects.create(ctx, { sourceId: await source(), title: `SYNTHETIC_PROJECT_${actorId}`, goal: 'Synthetic project goal' });
  work.projects.decide(ctx, { sourceId: await source(), projectId: project.project_id, expectedRevision: project.revision,
    key: 'format', expectedVersion: 0, text: `SYNTHETIC_DECISION_${actorId}`, rationale: 'Verified synthetic evidence' });
  work.triggers.create(ctx, { sourceId: await source(), triggerType: 'topic', triggerSpec: { topic: 'synthetic-topic' },
    intent: `SYNTHETIC_PROSPECTIVE_${actorId}`, action: { mode: 'hint' } });
  for (const name of ['READ', 'CANCEL', 'APPROVAL', 'UNKNOWN_SENT', 'UNKNOWN_NOT_SENT']) {
    const task = work.dispatchTask(ctx, { sourceId: await source(), title: `SYNTHETIC_${name}_${actorId}`, mode: 'direct',
      steps: [{ key: 'step', tool: name.startsWith('UNKNOWN') ? 'synthetic.unknown' : name === 'APPROVAL' ? 'synthetic.send' : 'synthetic.read', args: {} }] });
    if (['READ', 'CANCEL'].includes(name)) continue;
    const runId = work.db.prepare('SELECT run_id FROM work_runs WHERE task_id=?').get(task.task_id).run_id;
    await work.run(ctx, runId);
    if (name.startsWith('UNKNOWN')) {
      const approval = work.list(ctx).approvals.find(step => step.run_id === runId);
      work.approveStep(ctx, { runId, stepKey: approval.step_key, fingerprint: approval.fingerprint, expiresAt: Date.now() + 60000 });
      await work.run(ctx, runId);
    }
  }
}
updateConfig({ memoryV2: { work: { enabled: false } } }); app.memoryV2.sync();
await app.start();
clearInterval(app.orchestrator.retryTimer); app.orchestrator.stopReminderLoop();
console.log('WORK_BROWSER_READY');
let stopping = false;
async function stop() {
  if (stopping) return; stopping = true;
  try { await app.stop(); }
  finally { for (const dir of [root, root + '.memory-v2-deletions', root + '.memory-v2-deletions-work']) fs.rmSync(dir, { recursive: true, force: true }); }
  process.exit(0);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
