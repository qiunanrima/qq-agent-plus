// Synthetic UI only: no application config, account, provider or transport.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test as nodeTest } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
let Window;
try {
  ({ Window } = await import('happy-dom'));
} catch (error) {
  // Missing happy-dom is expected after npm ci --omit=dev. A broken installed
  // package (including a missing transitive dependency) must still fail.
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.startsWith("Cannot find package 'happy-dom'")) throw error;
}
const test = (name, run) => nodeTest(name, {
  skip: Window ? false : 'happy-dom 未安装（--omit=dev 环境按约定跳过）'
}, run);

const source = fs.readFileSync('ui/pages/memory-v2-work.js', 'utf8')
  .replace(/^import .*;\r?\n/gmu, '').replace(/^export .*;\r?$/gmu, '');
const currentStatus = (active = true) => ({ work: { active, enabled: active, projectsEnabled: true,
  triggersEnabled: true, executorEnabled: true, maxRunMs: 120000, schemaVersion: 1, pending: 1, needsReconcile: 1 },
resources: { day: '2026-12-05', workloads: ['chat', 'recall', 'direct', 'executor', 'extract', 'consolidate'].map(tier => ({ tier,
  capPerProviderModel: tier === 'direct' ? 100000 : 250000, buckets: [{ provider: 'synthetic', model: 'synthetic', input: 100,
    cached: 50, output: 20, embeddings: 3, reserved: 500, unsettled: 1, calls: 2 }] })) } });
const workRecords = () => ({ work: {
  tasks: [{ task_id: 'task-1', title: 'SYNTHETIC_TASK', status: 'pending', revision: 3, mode: 'direct' }],
  runs: [{ task_id: 'task-1', run_id: 'run-1', status: 'pending', attempt_count: 1 }],
  steps: [{ step_id: 'step-1', run_id: 'run-1', step_key: 'send', tool: 'synthetic.send', risk: 'L2', status: 'needs_reconcile' }],
  approvals: [{ step_id: 'step-1', run_id: 'run-1', step_key: 'send', fingerprint: 'synthetic-fingerprint', spec: { args: { text: 'SYNTHETIC_FINAL_ACTION' } } }],
  projects: [{ project_id: 'project-1', title: 'SYNTHETIC_PROJECT', goal: 'Synthetic goal', progress_summary: 'Synthetic progress', revision: 4, status: 'active' }],
  prospectives: [{ pm_id: 'pm-1', intent: 'SYNTHETIC_TRIGGER', revision: 7, status: 'active', trigger_type: 'topic', action_mode: 'hint', triggerSpec: { topic: 'synthetic' } }]
} });

async function settle() { for (let index = 0; index < 8; index++) await turn(); }
async function fixture(t, { active = true } = {}) {
  const window = new Window(), calls = [], confirmations = [];
  t.after(() => window.happyDOM.close());
  window.document.body.innerHTML = '<section id="panel"></section>';
  const panel = window.document.querySelector('#panel');
  const selected = { scopeId: 'scope-1', actorId: 'actor-1' }, settings = { tab: 'memory-v2', config: { unrelated: 'unsaved' } };
  const gate = { confirm: () => true, record: () => workRecords(), operate: () => ({ result: { approved: true } }) };
  const api = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ url, body });
    if (url.endsWith('/status')) return currentStatus(active);
    if (url.endsWith('/records')) return gate.record(body);
    if (url === '/api/config') return { config: settings.config };
    if (url.endsWith('/operate')) return gate.operate(body);
    throw new Error(`Unexpected synthetic request ${url}`);
  };
  const context = vm.createContext({ api, state: settings, esc: value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    askForConfirmation: async message => { confirmations.push(message); return gate.confirm(message); } });
  const bind = vm.runInContext(source + '\nbindMemoryV2WorkPanel;', context);
  let mounted;
  mounted = bind(panel, { identity: () => ({ ...selected }), visible: () => settings.tab === 'memory-v2', refresh: () => mounted.load() });
  mounted.status(currentStatus(active)); await mounted.load();
  const $ = selector => panel.querySelector(selector);
  const click = async action => { $(`[data-work-action="${action}"]`).click(); await settle(); };
  const submit = async selector => { $(selector).dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); await settle(); };
  return { window, panel, $, calls, confirmations, gate, selected, settings, mounted, click, submit,
    operations: () => calls.filter(call => call.url.endsWith('/operate')) };
}

test('work panel renders scoped tasks, step states, fingerprints, projects, triggers and nonzero reservations', async t => {
  const f = await fixture(t);
  assert.match(f.panel.textContent, /SYNTHETIC_TASK/);
  assert.match(f.panel.textContent, /外发未知，停止重试/);
  assert.match(f.panel.textContent, /synthetic-fingerprint/);
  assert.match(f.panel.textContent, /SYNTHETIC_FINAL_ACTION/);
  assert.match(f.panel.textContent, /SYNTHETIC_PROJECT/);
  assert.match(f.panel.textContent, /SYNTHETIC_TRIGGER/);
  assert.match(f.panel.textContent, /预留 500/);
  assert.match(f.panel.textContent, /缓存 50/);
  assert.equal(f.panel.querySelectorAll('[data-work-tier]').length, 6);
  for (const tier of ['chat', 'recall', 'direct', 'executor', 'extract', 'consolidate']) {
    assert.match(f.$(`[data-work-tier="${tier}"]`).textContent, /输入 100.*向量调用 3.*预留 500/);
  }
  assert.equal(f.$('[data-work-budget]').querySelectorAll('input').length, 2);
  assert.equal(f.operations().length, 0);
});

test('run/cancel are first-class guarded operations with captured identity, never automatically retried', async t => {
  const f = await fixture(t);
  f.gate.confirm = () => false; await f.click('run');
  assert.equal(f.operations().length, 0);
  f.gate.confirm = () => true; await f.click('run');
  assert.deepEqual(f.operations()[0].body, { scopeId: 'scope-1', actorId: 'actor-1', action: 'task.run', input: { runId: 'run-1' }, confirm: true });
  f.gate.operate = () => { throw new Error('SYNTHETIC_UNKNOWN_RESPONSE'); };
  await f.click('cancel');
  assert.equal(f.operations().length, 2);
  assert.match(f.$('[data-work-feedback]').textContent, /未确认完成.*不会自动重试/);
});

test('sent reconciliation requires checked administrator verification and a receipt; not_sent warns new L2 approval', async t => {
  const f = await fixture(t);
  await f.click('sent'); assert.equal(f.operations().length, 0);
  f.$('[data-work-receipt]').value = 'SYNTHETIC_RECEIPT';
  await f.click('sent'); assert.equal(f.operations().length, 0);
  f.$('[data-work-verified]').checked = true;
  await f.click('sent');
  assert.deepEqual(f.operations()[0].body.input, { stepId: 'step-1', outcome: 'sent', receipt: { id: 'SYNTHETIC_RECEIPT', summary: '', artifacts: [] } });
  await f.click('not_sent');
  assert.match(f.confirmations.at(-1), /L2 必须申请全新单次批准/);
  assert.equal(f.operations()[1].body.action, 'task.reconcile');
  assert.equal(f.operations()[1].body.input.outcome, 'not_sent');
  assert.ok(!f.operations().some(call => call.body.action === 'task.run'));
  await f.click('unknown'); assert.equal(f.operations()[2].body.input.outcome, 'unknown');
});

test('approval requests only the existing queue using exact step and fingerprint, no Boolean bypass or automatic run', async t => {
  const f = await fixture(t);
  await f.click('approve');
  assert.deepEqual(f.operations()[0].body.input, { runId: 'run-1', stepKey: 'send', fingerprint: 'synthetic-fingerprint' });
  assert.equal(f.operations()[0].body.action, 'task.approve');
  assert.match(f.$('[data-work-feedback]').textContent, /队列已批准；后端可恢复执行/);
  assert.equal(f.operations().length, 1);
});

test('scope/actor changes during a confirmation invalidate writes, including ABA selection changes', async t => {
  const f = await fixture(t), decision = Promise.withResolvers();
  f.gate.confirm = () => decision.promise;
  f.$('[data-work-action="run"]').click(); await settle();
  f.selected.actorId = 'actor-2'; await f.mounted.load();
  f.selected.actorId = 'actor-1'; await f.mounted.load();
  decision.resolve(true); await settle();
  assert.equal(f.operations().length, 0);
});

test('late loads and operation responses cannot replace the current identity or its feedback', async t => {
  const f = await fixture(t), lateLoad = Promise.withResolvers(), lateOperation = Promise.withResolvers();
  f.gate.record = () => lateLoad.promise;
  const pending = f.mounted.load();
  f.selected.scopeId = 'scope-2'; f.gate.record = () => ({ work: {} }); await f.mounted.load();
  lateLoad.resolve(workRecords()); await pending;
  assert.doesNotMatch(f.$('[data-work-records]').textContent, /SYNTHETIC_TASK/);
  f.selected.scopeId = 'scope-1'; f.gate.record = () => workRecords(); await f.mounted.load();
  f.gate.operate = () => lateOperation.promise;
  f.$('[data-work-action="run"]').click(); await settle();
  f.selected.actorId = 'actor-2'; f.gate.record = () => ({ work: {} }); await f.mounted.load();
  lateOperation.resolve({ result: { status: 'completed' } }); await settle();
  assert.equal(f.$('[data-work-feedback]').textContent, '');
  assert.doesNotMatch(f.$('[data-work-records]').textContent, /SYNTHETIC_TASK/);
});

test('work settings and budgets save only changed feature fields, preserving unrelated unsaved settings', async t => {
  const f = await fixture(t);
  f.$('[data-work-config]').elements.enabled.checked = false;
  await f.submit('[data-work-config]');
  assert.deepEqual(f.calls.find(call => call.url === '/api/config').body, { memoryV2: { work: { enabled: false } } });
  f.calls.length = 0;
  f.$('[data-work-budget]').elements.direct.value = '12345';
  await f.submit('[data-work-budget]');
  assert.deepEqual(f.calls.find(call => call.url === '/api/config').body, { memoryV2: { maintenance: { dailyCaps: { direct: 12345 } } } });
  assert.equal(f.settings.config.unrelated, 'unsaved');
});

test('disabled runtime retains inspect/cancel/reconcile UI and blocks run/approval/resume', async t => {
  const f = await fixture(t, { active: false });
  assert.match(f.panel.textContent, /SYNTHETIC_TASK/);
  assert.equal(f.$('[data-work-action="run"]').disabled, true);
  assert.equal(f.$('[data-work-action="approve"]').disabled, true);
  assert.equal(f.$('[data-work-action="cancel"]').disabled, false);
  await f.click('unknown'); assert.equal(f.operations()[0].body.action, 'task.reconcile');
});

test('project inspection renders current decisions and tasks; prospective changes carry revision', async t => {
  const f = await fixture(t);
  f.gate.operate = body => body.action === 'project.get' ? { result: { revision: 4,
    decisions: [{ decision_key: 'format', version: 2, text: 'SYNTHETIC_DECISION', rationale: 'Verified source' }],
    items: [{ title: 'SYNTHETIC_ITEM', status: 'pending' }] } } : { result: {} };
  await f.click('project');
  assert.match(f.$('[data-work-project-detail]').textContent, /SYNTHETIC_DECISION/);
  assert.match(f.$('[data-work-project-detail]').textContent, /SYNTHETIC_ITEM/);
  assert.equal(f.confirmations.length, 0);
  await f.click('pause');
  assert.deepEqual(f.operations().at(-1).body.input, { pmId: 'pm-1', expectedRevision: 7, status: 'paused' });
});

test('result bodies use guarded task.result only; stale result never appears after identity switch', async t => {
  const f = await fixture(t), late = Promise.withResolvers();
  f.gate.operate = () => late.promise;
  f.$('[data-work-action="result"]').click(); await settle();
  assert.equal(f.operations()[0].body.action, 'task.result');
  f.selected.actorId = 'actor-2'; await f.mounted.load();
  late.resolve({ result: { summary: 'SYNTHETIC_PRIVATE_RESULT' } }); await settle();
  assert.doesNotMatch(f.panel.textContent, /SYNTHETIC_PRIVATE_RESULT/);
});

test('advanced operations are allowlisted, confirmed and reset when changing identity', async t => {
  const f = await fixture(t);
  const form = f.$('[data-work-operation]');
  form.elements.input.value = JSON.stringify({ title: 'SYNTHETIC_DRAFT', sourceId: 'source-1' });
  f.gate.confirm = () => false; await f.submit('[data-work-operation]');
  assert.equal(f.operations().length, 0);
  f.selected.actorId = 'actor-2'; await f.mounted.load();
  assert.equal(form.elements.input.value, '{}');
});

test('private delivery can inspect an origin run ID only through the selected scope guarded result endpoint', async t => {
  const f = await fixture(t);
  f.selected.scopeId = 'synthetic-private-delivery'; await f.mounted.load();
  f.gate.operate = () => ({ result: { summary: 'SYNTHETIC_PRIVATE_RECEIPT_SUMMARY' } });
  f.$('[data-work-result-read]').elements.runId.value = 'origin-run-1';
  await f.submit('[data-work-result-read]');
  assert.deepEqual(f.operations()[0].body, { scopeId: 'synthetic-private-delivery', actorId: 'actor-1',
    action: 'task.result', input: { runId: 'origin-run-1' }, confirm: true });
  assert.match(f.$('[data-work-result]').textContent, /SYNTHETIC_PRIVATE_RECEIPT_SUMMARY/);
  assert.equal(f.confirmations.length, 0);
});

test('retrieval defaults and confirmed minimal patches stay independent from work and parent enablement', async t => {
  const f = await fixture(t);
  const form = f.$('[data-work-retrieval]');
  assert.equal(form.elements.automaticEnabled.checked, true);
  assert.equal(form.elements.ftsEnabled.checked, true);
  assert.equal(form.elements.vectorsEnabled.checked, false);
  assert.match(f.$('[data-work-retrieval-status]').textContent, /无宿主适配器/);
  form.elements.automaticEnabled.checked = false;
  f.gate.confirm = () => false; await f.submit('[data-work-retrieval]');
  assert.equal(f.calls.filter(call => call.url === '/api/config').length, 0);
  f.gate.confirm = () => true; await f.submit('[data-work-retrieval]');
  assert.deepEqual(f.calls.find(call => call.url === '/api/config').body, { memoryV2: { retrieval: { automaticEnabled: false } } });
});
