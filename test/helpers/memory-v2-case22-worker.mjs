// Synthetic-only child process. The parent owns the loopback mail service and
// kills this process while the real HTTP response is still pending.
import assert from 'node:assert/strict';
import path from 'node:path';

const directory = process.env.CASE22_DIRECTORY;
assert.ok(directory);
process.env.QQ_AGENT_DATA_DIR = directory;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const endpoint = new URL(process.env.CASE22_ENDPOINT);
assert.equal(endpoint.hostname, '127.0.0.1');
const { MemoryV2Store } = await import('../../src/memory-v2/store.js');
const { MemoryV2Work } = await import('../../src/memory-v2/work.js');
const { ChatStore } = await import('../../src/core/store.js');
const { EffectLedger } = await import('../../src/core/effects.js');
const { object, fail } = await import('../../src/memory-v2/work-common.js');
let clock = Number(process.env.CASE22_NOW), allowed = true;
const now = () => clock;
const chat = new ChatStore(0, { dataDir: directory });
const store = new MemoryV2Store({ filename: path.join(directory, 'memory.sqlite'),
  journalDir: path.join(directory, 'source-journal'), now });
const effects = new EffectLedger(chat.db, { now });
const tools = {
  'mail.send': {
    risk: 'L2', version: '1', deterministic: true,
    validate(args) {
      object(args, ['to', 'body']);
      if (args.to !== 'case22@example.invalid' || args.body !== 'Synthetic case 22 mail') fail('INVALID_INPUT');
      return args;
    },
    resolve: ({ ownerId }) => ({ ownerId, resource: 'mail:synthetic', action: 'mail.send', private: true, revision: '1' }),
    async execute({ args, idemKey, beforeCall, signal }) {
      beforeCall();
      const response = await fetch(new URL('/send', endpoint), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ args, idemKey }), signal
      });
      assert.equal(response.status, 200);
      return { receipt: await response.json() };
    }
  }
};
const work = new MemoryV2Work({ store, effects, tools, now,
  journalDir: path.join(directory, 'work-journal'),
  authorize: ({ ownerId, context }) => allowed && ownerId === 'U1' && context.actorId === 'U1',
  verifyOwner: ({ ownerId }) => ownerId === 'U1',
  complete: () => { throw new Error('CASE22_MODEL_FORBIDDEN'); }
});
work.sync();
const ctx = store.context({ botId: 'B1', kind: 'private', peerId: 'U1', actorId: 'U1' });
const stepInput = { key: 'send', tool: 'mail.send', args: { to: 'case22@example.invalid', body: 'Synthetic case 22 mail' } };
function snapshot() {
  const run = store.db.prepare('SELECT * FROM work_runs').get();
  const step = store.db.prepare('SELECT * FROM work_steps').get();
  return { run: run ? { ...run } : null, step: step ? { ...step } : null,
    approvals: store.db.prepare('SELECT * FROM work_approvals ORDER BY rowid').all().map(row => ({ ...row })),
    executions: store.db.prepare('SELECT * FROM work_executions ORDER BY rowid').all().map(row => ({ ...row })),
    effect: step ? effects.get('memory-v2-work', step.idem_key) : null,
    integrity: store.db.prepare('PRAGMA integrity_check').get().integrity_check,
    foreignKeys: store.db.prepare('PRAGMA foreign_key_check').all() };
}
async function command(message) {
  const run = store.db.prepare('SELECT * FROM work_runs').get();
  if (message.type === 'seed') {
    const source = store.recordEvent(ctx, { platformId: 'CASE22', content: 'Send synthetic mail', occurredAt: now() });
    const task = work.dispatchTask(ctx, { sourceId: source.event_id, title: 'Case 22', steps: [stepInput] });
    const saved = store.db.prepare('SELECT * FROM work_runs WHERE task_id=?').get(task.task_id);
    assert.equal((await work.run(ctx, saved.run_id)).status, 'waiting_user');
  } else if (message.type === 'approve') {
    const step = store.db.prepare('SELECT * FROM work_steps').get();
    work.approveStep(ctx, { runId: run.run_id, stepKey: step.step_key,
      fingerprint: step.fingerprint, expiresAt: now() + message.validMs });
  } else if (message.type === 'run') {
    await work.run(ctx, run.run_id, { leaseMs: 1000 });
  } else if (message.type === 'reconcile') {
    const step = store.db.prepare('SELECT * FROM work_steps').get();
    const response = await fetch(new URL(`/status?key=${step.idem_key}`, endpoint));
    assert.equal(response.status, 200);
    const result = await response.json();
    work.reconcileStep(ctx, { stepId: step.step_id, ...result });
  } else if (message.type === 'clock') clock += message.ms;
  else if (message.type === 'permission') allowed = message.allowed;
  else if (message.type !== 'snapshot') throw new Error('CASE22_UNKNOWN_COMMAND');
  return snapshot();
}
process.on('message', async message => {
  try { process.send({ id: message.id, value: await command(message) }); }
  catch (error) { process.send({ id: message.id, error: error.code || error.message }); }
});
process.send({ ready: true, pid: process.pid, node: process.version });
