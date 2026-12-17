import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { MemoryV2 } from '../src/memory-v2/index.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-memory-v2-runtime-'));
process.env.QQ_AGENT_DATA_DIR = dir;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { ReminderStore } = await import('../src/core/reminders.js');
const { ChatStore } = await import('../src/core/store.js');
const { EffectLedger } = await import('../src/core/effects.js');
const { DEFAULT_CONFIG, setRuntimeConfig, updateConfig } = await import('../src/core/config.js');
const BASE = Date.parse('2026-12-05T00:00:00Z');
const identity = { botId: 'B1', kind: 'private', peerId: 'U1', actorId: 'U1' };
let serial = 0;

beforeEach(t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network'); });
});

function fixture(t, { enabled = true } = {}) {
  const dataDir = path.join(dir, `fixture-${++serial}`);
  fs.mkdirSync(dataDir);
  const config = { memoryV2: { enabled, graduated: false } };
  let reminders = new ReminderStore(path.join(dataDir, 'reminders.json'));
  const chat = new ChatStore(0, { dataDir });
  let effects = new EffectLedger(chat.db);
  const deliveries = []; const invalidations = []; const reads = [];
  const sender = { async sendTextBatch(chatKey, parts, options = {}) {
    options.beforeSend?.();
    options.onTransportStart?.();
    deliveries.push({ chatKey, parts, privateContext: options.privateContext });
    return { sent: parts.map(text => ({ text, messageId: `S${deliveries.length}` })), failed: [] };
  } };
  const make = () => new MemoryV2({ dataDir, config: () => config, reminders, effects, sender,
    authorize: ({ context }) => context.actorId === 'U1' && context.kind === 'private',
    readMail: async args => { reads.push(args); return [
      { id: 'E1', category: 'advertisement', summary: 'SYNTHETIC_AD' },
      { id: 'E2', category: 'personal', summary: 'SYNTHETIC_MAIL' }
    ]; }, onInvalidate: ctx => invalidations.push(ctx) });
  let memory = make();
  memory.sync();
  t.after(() => { memory.close(); chat.close(); });
  let sourceId = 0;
  const event = (content = 'Synthetic request') => ({ platformId: `M${++sourceId}`, content, occurredAt: Date.now() });
  return { dataDir, config, chat, sender, deliveries, invalidations, reads, event,
    get memory() { return memory; }, get reminders() { return reminders; }, get effects() { return effects; },
    reboot() { memory.close(); reminders = new ReminderStore(path.join(dataDir, 'reminders.json')); effects = new EffectLedger(chat.db); memory = make(); memory.sync(); return memory; } };
}

test('disabled lifecycle is lazy, graduation is independent, disabling preserves data and invalidates turns', t => {
  const f = fixture(t, { enabled: false });
  assert.equal(fs.existsSync(path.join(f.dataDir, 'memory-v2')), false);
  assert.equal(f.memory.status().active, false);
  f.config.memoryV2.enabled = true;
  const turn = f.memory.beginTurn(identity);
  f.memory.rememberMailRule(turn.ctx, f.event(), true);
  assert.equal(f.memory.status().graduated, false);
  f.config.memoryV2.graduated = true;
  f.config.memoryV2.enabled = false;
  f.memory.sync();
  assert.throws(turn.guard, /DISABLED/);
  assert.equal(f.memory.status().graduated, true);
  assert.equal(f.memory.inspect().stats().memories, 1);
  f.config.memoryV2.enabled = true;
  assert.equal(f.memory.toolRules(f.memory.beginTurn(identity)).length, 1);
});

test('configuration defaults stay off and malformed lifecycle patches fail closed', () => {
  setRuntimeConfig(structuredClone(DEFAULT_CONFIG));
  assert.deepEqual(DEFAULT_CONFIG.memoryV2, { enabled: false, graduated: false });
  for (const memoryV2 of [true, null, { enabled: 'true' }, { enabled: true, ownerId: 'U2' }, { __replace__: { graduated: 1 } }]) {
    assert.throws(() => updateConfig({ memoryV2 }), error => error.httpStatus === 400);
  }
});

test('P1 slice 1: persist pinned mail rule, restart, chat exclusion, read-only filtering, isolation, correction, forget and replay', async t => {
  const f = fixture(t);
  let ctx = f.memory.context(identity);
  const source = f.event('记住，以后整理邮件时忽略广告');
  const memory = f.memory.rememberMailRule(ctx, source, true);
  assert.equal(memory.revision, 1);
  f.reboot();
  let turn = f.memory.beginTurn(identity); ctx = turn.ctx;
  assert.deepEqual(f.memory.store.retrieve(ctx, { query: 'advertisements' }), [], 'ordinary chat never receives tool-only rules');
  const result = await f.memory.summarizeMail(turn);
  assert.deepEqual(result.items.map(item => item.id), ['E2']);
  assert.deepEqual(f.reads, [{ ownerId: 'U1', readOnly: true }]);
  const group = f.memory.beginTurn({ ...identity, kind: 'group', peerId: 'A', actorId: 'U2' });
  assert.deepEqual(f.memory.toolRules(group), []);
  await assert.rejects(f.memory.summarizeMail(group), /DENIED/);
  assert.equal(f.reads.length, 1);
  t.mock.timers.tick(1);
  const corrected = f.memory.rememberMailRule(ctx, f.event('以后整理邮件时不要忽略广告'), false);
  assert.equal(corrected.revision, 2);
  assert.throws(turn.guard, /STALE_EPOCH/);
  turn = f.memory.beginTurn(identity);
  assert.deepEqual((await f.memory.summarizeMail(turn)).items.map(item => item.id), ['E1', 'E2']);
  f.memory.commitForget(ctx, f.memory.planForget(ctx, corrected.memory_id));
  f.reboot();
  turn = f.memory.beginTurn(identity);
  assert.deepEqual(f.memory.toolRules(turn), []);
  assert.throws(() => f.memory.rememberMailRule(turn.ctx, source, true), /DELETED_SOURCE/);
  assert.equal(f.memory.store.stats().memories, 0);
  assert.equal(f.memory.store.stats().retention_pins, 0);
});

test('mail authorization failure and missing adapters fail closed before accessing data', async t => {
  const f = fixture(t);
  const turn = f.memory.beginTurn({ ...identity, peerId: 'U2', actorId: 'U2' });
  await assert.rejects(f.memory.summarizeMail(turn), /DENIED/);
  assert.equal(f.reads.length, 0);
  f.memory.readMail = null;
  await assert.rejects(f.memory.summarizeMail(f.memory.beginTurn(identity)), /MAIL_ADAPTER_UNAVAILABLE/);
});

test('mail extraction in flight cannot publish private data after a correction or deletion', async t => {
  const f = fixture(t);
  const ctx = f.memory.context(identity);
  const memory = f.memory.rememberMailRule(ctx, f.event(), true);
  let resolveRead;
  f.memory.readMail = () => new Promise(resolve => { resolveRead = resolve; });
  const task = f.memory.summarizeMail(f.memory.beginTurn(identity));
  f.memory.commitForget(ctx, f.memory.planForget(ctx, memory.memory_id));
  resolveRead([{ id: 'E3', summary: 'DELETED_MARKER' }]);
  await assert.rejects(task, /STALE_EPOCH/);
});

test('one recall per turn and model identity/target overrides are refused', t => {
  const f = fixture(t);
  const turn = f.memory.beginTurn(identity);
  assert.throws(() => f.memory.recall(turn, { query: 'secret', scopeId: 'group:A' }), /INVALID_INPUT/);
  const next = f.memory.beginTurn(identity);
  assert.deepEqual(f.memory.recall(next, { query: 'secret' }), []);
  assert.throws(() => f.memory.recall(next, { query: 'secret' }), /RECALL_LIMIT/);
});

test('P1 slice 2: create once, restart, existing due query, deterministic delivery and receipt settlement', async t => {
  const f = fixture(t);
  const ctx = f.memory.context(identity);
  const request = f.event('1分钟后提醒我合成事项');
  const link = f.memory.createReminder(ctx, request, { at: BASE + 60000, content: 'SYNTHETIC_REMINDER' });
  assert.equal(f.memory.createReminder(ctx, request, { at: BASE + 60000, content: 'SYNTHETIC_REMINDER' }).scheduler_id, link.scheduler_id);
  assert.equal(f.reminders.items.length, 1);
  assert.equal(f.reminders.due().length, 0);
  f.reboot();
  t.mock.timers.tick(60000);
  const due = f.reminders.due();
  assert.equal(due.length, 1);
  await f.memory.dispatchDue(due[0], 'B1');
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.deliveries[0].chatKey, 'private:U1');
  assert.equal(f.deliveries[0].privateContext, true);
  assert.equal(f.reminders.items[0].status, 'fired');
  await f.memory.dispatchDue(f.reminders.items[0], 'B1');
  f.reboot();
  assert.deepEqual(f.reminders.due(), []);
  assert.equal(f.deliveries.length, 1);
});

test('reminder creation outbox recovers a crash between scheduler save and bridge acknowledgement', t => {
  const f = fixture(t);
  const ctx = f.memory.context(identity);
  const original = f.memory.store.settleReminder;
  t.mock.method(f.memory.store, 'settleReminder', () => { throw new Error('Synthetic crash'); });
  assert.throws(() => f.memory.createReminder(ctx, f.event(), { at: BASE + 60000, content: 'Synthetic' }), /Synthetic crash/);
  f.memory.store.settleReminder = original;
  assert.equal(f.reminders.items.length, 1);
  f.reboot();
  f.memory.recoverReminders('B1');
  assert.equal(f.reminders.items.length, 1);
  assert.equal(f.memory.store.reminderLinks(f.memory.context(identity))[0].scheduler_id, f.reminders.items[0].id);
});

test('strict reminder persistence failure cannot acknowledge creation or retain an in-memory task', t => {
  const f = fixture(t);
  const ctx = f.memory.context(identity);
  f.reminders.file = path.join(f.dataDir, 'not-a-directory', 'reminders.json');
  fs.writeFileSync(path.join(f.dataDir, 'not-a-directory'), 'synthetic');
  assert.throws(() => f.memory.createReminder(ctx, f.event(), { at: BASE + 60000, content: 'Synthetic' }), /persistence failed/);
  assert.equal(f.reminders.items.length, 0);
  assert.equal(f.memory.store.reminderLinks(ctx)[0].status, 'pending');
});

test('canceled, disabled, wrong account and wrong destination reminders never send', async t => {
  const f = fixture(t);
  const ctx = f.memory.context(identity);
  const link = f.memory.createReminder(ctx, f.event(), { at: BASE + 60000, content: 'Synthetic' });
  const item = f.reminders.items[0];
  await f.memory.dispatchDue(item, 'B2');
  const chatKey = item.chatKey; item.chatKey = 'group:A';
  await f.memory.dispatchDue(item, 'B1'); item.chatKey = chatKey;
  f.config.memoryV2.enabled = false;
  await f.memory.dispatchDue(item, 'B1');
  f.config.memoryV2.enabled = true;
  f.memory.sync(); f.memory.cancelReminder(ctx, link.scheduler_id);
  await f.memory.dispatchDue(item, 'B1');
  assert.equal(f.deliveries.length, 0);
  assert.equal(item.text, '');
});

test('unknown transport result never retries and restart before receipt requires reconciliation', async t => {
  const f = fixture(t);
  const ctx = f.memory.context(identity);
  f.memory.createReminder(ctx, f.event(), { at: BASE + 60000, content: 'Synthetic' });
  const item = f.reminders.items[0];
  let calls = 0;
  f.sender.sendTextBatch = async () => { calls++; throw Object.assign(new Error('SYNTHETIC timeout'), { code: 'ETIMEDOUT' }); };
  t.mock.timers.tick(60000);
  await f.memory.dispatchDue(item, 'B1');
  assert.equal(calls, 1);
  assert.equal(f.memory.store.reminderLinks(ctx)[0].status, 'needs_reconcile');
  f.reboot();
  await f.memory.dispatchDue(f.reminders.items[0], 'B1');
  assert.equal(calls, 1);
});

test('22 accepted send with no receipt before crash is not repeated', async t => {
  const f = fixture(t);
  const ctx = f.memory.context(identity);
  f.memory.createReminder(ctx, f.event(), { at: BASE + 60000, content: 'Synthetic' });
  const item = f.reminders.items[0];
  const occurrenceId = f.reminders.ensureOccurrenceId(item.id);
  f.effects.begin({ kind: 'reminder', chatKey: item.chatKey, idemKey: `reminder:${item.id}:${occurrenceId}` });
  f.deliveries.push({ acceptedBeforeCrash: true });
  t.mock.timers.tick(1);
  f.reboot();
  t.mock.timers.tick(60000);
  await f.memory.dispatchDue(f.reminders.items[0], 'B1');
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.memory.store.reminderLinks(f.memory.context(identity))[0].status, 'needs_reconcile');
});

test('cancellation at the final send boundary prevents delivery even after task dispatch', async t => {
  const f = fixture(t);
  const ctx = f.memory.context(identity);
  const link = f.memory.createReminder(ctx, f.event(), { at: BASE + 60000, content: 'Synthetic' });
  let release;
  f.sender.sendTextBatch = async (_chat, _parts, options) => {
    await new Promise(resolve => { release = resolve; }); options.beforeSend();
    f.deliveries.push({ unexpected: true }); return { sent: [{}], failed: [] };
  };
  const running = f.memory.dispatchDue(f.reminders.items[0], 'B1');
  f.memory.cancelReminder(ctx, link.scheduler_id);
  release(); await running;
  assert.equal(f.deliveries.length, 0);
});

test('21 forgetting a reminder source freezes dispatch immediately and cancels/scrubs before local deletion', async t => {
  const f = fixture(t);
  const ctx = f.memory.context(identity);
  const event = f.event();
  f.memory.createReminder(ctx, event, { at: BASE + 60000, content: 'FORGET_ME' });
  const source = f.memory.store.recordEvent(ctx, event);
  const memory = f.memory.store.reviseMemory(ctx, { sourceId: source.event_id, content: 'FORGET_ME', factKey: 'event' });
  const plan = f.memory.planForget(ctx, memory.memory_id);
  assert.equal(plan.reminders.length, 1);
  await f.memory.dispatchDue(f.reminders.items[0], 'B1');
  assert.equal(f.deliveries.length, 0);
  assert.throws(() => f.memory.commitForget(ctx, plan), /TASK_CHOICE_REQUIRED/);
  assert.equal(f.reminders.items[0].status, 'pending');
  f.memory.commitForget(ctx, plan, 'cancel');
  f.reboot();
  assert.equal(f.reminders.items[0].text, '');
  assert.equal(f.reminders.items[0].status, 'canceled');
  assert.equal(f.memory.store.stats().memories, 0);
  assert.deepEqual(f.reminders.due(BASE + 60000), []);
});

test('ingress handles only explicit standalone commands and never treats quotations or casual forget as deletion', async t => {
  const f = fixture(t);
  const ingress = content => f.memory.handleIngress({ ...identity, platformId: `IN${++serial}`, content, occurredAt: BASE });
  assert.equal(await ingress('“记住，以后整理邮件时忽略广告”'), null);
  assert.equal(await ingress('算了忘了吧'), null);
  assert.equal(await ingress('先不聊这个'), null);
  assert.deepEqual(await ingress('记住，以后整理邮件时忽略广告'), { handled: true });
  assert.equal(f.memory.store.stats().memories, 1);
  assert.deepEqual(await ingress('这条不要记：TEMP_MARKER，1分钟后提醒我'), { handled: true });
  assert.equal(f.reminders.items.length, 0);
  assert.ok(!JSON.stringify(f.memory.store.db.prepare('SELECT content FROM raw_events').all()).includes('TEMP_MARKER'));
  assert.deepEqual(await ingress('以后不要记任何内容'), { handled: true });
  const n = f.memory.store.db.prepare('SELECT count(*) AS n FROM raw_events').get().n;
  await ingress('BAN_MARKER');
  assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM raw_events').get().n, n);
});

test('manual reminder reconciliation is durable and reuses the original occurrence only after confirmed not sent', async t => {
  const f = fixture(t);
  let ctx = f.memory.context(identity);
  const link = f.memory.createReminder(ctx, f.event(), { at: BASE + 60000, content: 'Synthetic reconciliation' });
  const originalSend = f.sender.sendTextBatch;
  f.sender.sendTextBatch = async (_chat, _parts, options) => {
    options.beforeSend(); options.onTransportStart();
    throw new Error('Synthetic response lost');
  };
  t.mock.timers.tick(60000);
  await f.memory.dispatchDue(f.reminders.items[0], 'B1');
  const occurrenceId = f.reminders.items[0].occurrenceId;
  f.reboot(); ctx = f.memory.context(identity);
  f.memory.recoverReminders('B1');
  assert.equal(f.reminders.due().length, 0);
  const rearm = f.reminders.rearmConfirmedUnsent.bind(f.reminders);
  f.reminders.rearmConfirmedUnsent = () => { throw new Error('Synthetic crash after manual decision'); };
  assert.throws(() => f.memory.reconcileReminder(ctx, link.scheduler_id, 'not_sent'), /Synthetic crash/);
  f.reminders.rearmConfirmedUnsent = rearm;
  f.reboot(); ctx = f.memory.context(identity);
  f.memory.recoverReminders('B1');
  assert.equal(f.memory.store.reminderLinks(ctx)[0].status, 'scheduled');
  assert.equal(f.reminders.items[0].occurrenceId, occurrenceId);
  f.sender.sendTextBatch = originalSend;
  await f.memory.dispatchDue(f.reminders.due()[0], 'B1');
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.reminders.items[0].occurrenceId, occurrenceId);
  assert.equal(f.memory.store.reminderLinks(ctx)[0].status, 'completed');
});

test('confirmed sent reconciliation and post-delivery projection failure never duplicate a send', async t => {
  const f = fixture(t);
  const ctx = f.memory.context(identity);
  const link = f.memory.createReminder(ctx, f.event(), { at: BASE + 60000, content: 'Synthetic receipt' });
  const markFired = f.reminders.markFired.bind(f.reminders);
  f.reminders.markFired = () => { throw new Error('Synthetic projection failure'); };
  t.mock.timers.tick(60000);
  await f.memory.dispatchDue(f.reminders.items[0], 'B1');
  assert.equal(f.deliveries.length, 1);
  f.reminders.markFired = markFired;
  f.memory.recoverReminders('B1');
  assert.equal(f.memory.store.reminderLinks(ctx)[0].status, 'completed');
  await f.memory.dispatchDue(f.reminders.items[0], 'B1');
  assert.equal(f.deliveries.length, 1);
  assert.throws(() => f.memory.reconcileReminder(ctx, link.scheduler_id, 'not_sent'), /CONFLICT/);

  const next = f.memory.createReminder(ctx, f.event(), { at: Date.now() + 60000, content: 'Synthetic unknown' });
  f.sender.sendTextBatch = async () => { throw new Error('Synthetic unknown'); };
  t.mock.timers.tick(60000);
  await f.memory.dispatchDue(f.reminders.items[1], 'B1');
  f.memory.reconcileReminder(ctx, next.scheduler_id, 'sent');
  f.reboot(); f.memory.recoverReminders('B1');
  assert.equal(f.reminders.due().length, 0);
  assert.equal(f.deliveries.length, 1);
});

test('overdue creation recovery preserves the deadline and expires without claiming delivery', t => {
  const f = fixture(t);
  const ctx = f.memory.context(identity);
  f.memory.store.stageReminder(ctx, { sourceId: f.memory.store.recordEvent(ctx, f.event()).event_id,
    at: BASE + 60000, content: 'Synthetic overdue' });
  t.mock.timers.tick(13 * 3600000);
  f.reboot(); f.memory.recoverReminders('B1');
  assert.equal(f.reminders.items[0].originalAt, BASE + 60000);
  f.reminders.markExpired(f.reminders.expired()[0].id);
  f.memory.recoverReminders('B1');
  assert.equal(f.memory.store.reminderLinks(f.memory.context(identity))[0].status, 'expired');
  assert.equal(f.reminders.items[0].text, '');
  assert.equal(f.deliveries.length, 0);
});

test('privacy commands deduplicate durably, catch-up never executes, and disabled policies remain enforced', async t => {
  const f = fixture(t);
  const event = { ...identity, platformId: 'COMMAND1', content: '记住，以后整理邮件时忽略广告' };
  await f.memory.handleIngress(event); await f.memory.handleIngress(event);
  assert.equal(f.deliveries.length, 1);
  f.reboot(); await f.memory.handleIngress(event);
  assert.equal(f.deliveries.length, 1);
  await f.memory.handleIngress({ ...event, platformId: 'CATCHUP', executeCommands: false, content: '1分钟后提醒我合成事项' });
  assert.equal(f.reminders.items.length, 0);
  await f.memory.handleIngress({ ...event, platformId: 'BAN', content: '以后不要记任何内容' });
  f.config.memoryV2.enabled = false; f.memory.sync(); f.reboot();
  const before = f.deliveries.length;
  assert.deepEqual(await f.memory.handleIngress({ ...event, platformId: 'BANNED', content: 'SYNTHETIC_DISABLED_PRIVATE' }), { handled: true });
  assert.deepEqual(await f.memory.handleIngress({ ...event, platformId: 'TEMP', content: '这条不要记：SYNTHETIC_TEMP' }), { handled: true });
  assert.equal(f.deliveries.length, before);
  assert.ok(!JSON.stringify(f.memory.store.db.prepare('SELECT * FROM raw_events').all()).includes('SYNTHETIC_DISABLED_PRIVATE'));
});
