import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-v2-reminder-compat-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
after(() => fs.rmSync(root, { recursive: true, force: true }));
const { MemoryV2 } = await import('../src/memory-v2/index.js');
const { ReminderStore } = await import('../src/core/reminders.js');
const { ChatStore } = await import('../src/core/store.js');
const { EffectLedger } = await import('../src/core/effects.js');
const { Orchestrator } = await import('../src/core/orchestrator.js');
const { buildToolDefs } = await import('../src/tools/tools-core.js');
const { assertCanSend } = await import('../src/core/access.js');
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const BASE = Date.parse('2026-12-08T00:00:00Z'); // Tuesday, 08:00 in Shanghai.
const MINUTE = 60000;
const identity = { botId: '900', kind: 'private', peerId: '100', actorId: '100' };
let serial = 0;

beforeEach(t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network'); });
});

function fixture(t) {
  const dataDir = path.join(root, `fixture-${++serial}`);
  const config = structuredClone(DEFAULT_CONFIG);
  config.memoryV2 = { enabled: true, work: { enabled: false } };
  config.reminders.enabled = true;
  config.runtime = { ...config.runtime, mode: 'active', paused: false };
  config.allow = { groups: ['200'], private: ['100', '101'] };
  config.timeControl.enabled = false;
  const apply = () => setRuntimeConfig(config);
  apply();
  const chat = new ChatStore(0, { dataDir });
  const filename = path.join(dataDir, 'reminders.json');
  let reminders = new ReminderStore(filename);
  let effects = new EffectLedger(chat.db);
  const deliveries = [];
  const sender = { async sendTextBatch(chatKey, parts, options = {}) {
    options.beforeSend?.();
    assertCanSend(chatKey, options.signal);
    options.onTransportStart?.();
    deliveries.push({ chatKey, parts });
    return { sent: [{ messageId: `S${deliveries.length}` }], failed: [] };
  } };
  const make = () => new MemoryV2({ dataDir, config: () => config, reminders, effects, sender });
  let memory = make();
  const orchestrator = new Orchestrator({ store: chat, sender, reminders, memoryV2: memory, onebot: { selfId: identity.botId } });
  const remind = buildToolDefs().find(def => def.name === 'remind');
  let eventId = 0;
  t.after(async () => { await memory.drain(); memory.close(); chat.close(); });
  return { config, apply, chat, sender, deliveries, orchestrator,
    get memory() { return memory; }, get reminders() { return reminders; }, get effects() { return effects; },
    item: id => reminders.items.find(item => item.id === id),
    ingress: (content, overrides = {}) => memory.handleIngress({ ...identity, content,
      platformId: `M${++eventId}`, occurredAt: Date.now(), ...overrides }),
    tool: (chatKey, args) => remind.execute({ chatKey, reminders, triggerEntries: [] }, args),
    create() {
      const ctx = memory.context(identity);
      const link = memory.createReminder(ctx, { platformId: `R${++eventId}`, content: 'Synthetic reminder', occurredAt: Date.now() },
        { at: Date.now() + MINUTE, content: 'Synthetic reminder' });
      return reminders.items.find(item => item.id === link.scheduler_id);
    },
    reboot() {
      memory.close();
      reminders = new ReminderStore(filename);
      effects = new EffectLedger(chat.db);
      memory = make();
      orchestrator.reminders = reminders;
      orchestrator.memoryV2 = memory;
    }
  };
}

test('group reminder ingress reaches the ordinary tool, while v2 creation stays private', async t => {
  const f = fixture(t);
  const group = { kind: 'group', peerId: '200', platformId: 'GROUP1' };
  assert.equal(await f.ingress('1分钟后提醒我喝水', group), null);
  assert.equal(await f.ingress('1分钟后提醒我喝水', group), null, 'v2 must not claim a fallback command');
  assert.equal(f.deliveries.length, 0);
  assert.equal(f.reminders.items.length, 0);
  const result = await f.tool('group:200', { action: 'add', minutes: 1, text: '喝水' });
  assert.equal(result.isError, undefined);
  assert.equal(JSON.parse(result.content).created, true);
  assert.equal(f.item(JSON.parse(result.content).id).chatKey, 'group:200');
  const ctx = f.memory.context({ ...identity, kind: 'group', peerId: '200' });
  assert.throws(() => f.memory.createReminder(ctx, {}, { at: BASE + MINUTE, content: 'water' }), /PRIVATE_DELIVERY_REQUIRED/);
  assert.deepEqual(await f.ingress('1分钟后提醒我喝水'), { handled: true });
  assert.equal(f.reminders.items.filter(item => item.memoryV2).length, 1);
});

test('ordinary cancellation falls through only for a pending reminder in the current conversation', async t => {
  const f = fixture(t);
  const own = JSON.parse((await f.tool('private:100', { action: 'add', minutes: 1, text: 'own' })).content);
  const other = JSON.parse((await f.tool('private:101', { action: 'add', minutes: 1, text: 'other' })).content);
  assert.deepEqual(await f.ingress(`取消提醒 ${other.id}`), { handled: true });
  assert.match(f.deliveries.at(-1).parts.join(''), /DENIED/);
  assert.equal((await f.tool('private:100', { action: 'cancel', id: other.id })).isError, true);
  assert.equal(f.item(other.id).status, 'pending');
  const replies = f.deliveries.length;
  assert.equal(await f.ingress(`取消提醒 ${own.id}`), null);
  assert.equal(f.deliveries.length, replies);
  assert.equal(f.item(own.id).status, 'pending', 'ingress only delegates; it does not cancel');
  assert.equal(JSON.parse((await f.tool('private:100', { action: 'cancel', id: own.id })).content).canceled, true);
});

test('v2 cancellation retains account and actor boundaries and scrubs only the owned reminder', async t => {
  const f = fixture(t);
  const item = f.create();
  for (const overrides of [{ peerId: '101', actorId: '101' }, { botId: '901' }]) {
    assert.deepEqual(await f.ingress(`取消提醒 ${item.id}`, overrides), { handled: true });
    assert.match(f.deliveries.at(-1).parts.join(''), /DENIED/);
    assert.equal(item.status, 'pending');
    assert.notEqual(item.text, '');
  }
  assert.throws(() => f.memory.context({ ...identity, actorId: '101' }), /DENIED/);
  assert.deepEqual(await f.ingress(`取消提醒 ${item.id}`), { handled: true });
  assert.equal(item.status, 'canceled');
  assert.equal(item.text, '');
});

test('ordinary reminder fallthrough still respects no-store and frozen scopes', async t => {
  const f = fixture(t);
  const own = JSON.parse((await f.tool('private:100', { action: 'add', minutes: 1, text: 'own' })).content);
  const groupCtx = f.memory.context({ ...identity, kind: 'group', peerId: '200' });
  f.memory.store.setNoStore(groupCtx);
  assert.deepEqual(await f.ingress('1分钟后提醒我喝水', { kind: 'group', peerId: '200' }), { handled: true });
  const privateCtx = f.memory.context(identity);
  f.memory.store.setNoStore(privateCtx);
  assert.deepEqual(await f.ingress(`取消提醒 ${own.id}`), { handled: true });
  assert.equal(f.item(own.id).status, 'pending');
  f.memory.store.setNoStore(privateCtx, '*', false);
  f.memory.store.db.prepare('UPDATE scopes SET frozen=1 WHERE scope_id=?').run(privateCtx.scopeId);
  assert.deepEqual(await f.ingress(`取消提醒 ${own.id}`), { handled: true });
  assert.equal(f.item(own.id).status, 'pending');
  assert.equal(f.reminders.items.length, 1);
});

test('v2 reminders survive 13 hours observing and restart, then deliver once with the same occurrence', async t => {
  const f = fixture(t);
  const item = f.create(), id = item.id;
  const occurrence = f.reminders.ensureOccurrenceId(id);
  f.config.runtime.mode = 'observe'; f.apply();
  t.mock.timers.tick(MINUTE);
  for (let i = 0; i <= 26; i++) {
    f.orchestrator.fireDueReminders();
    assert.equal(f.item(id).status, 'pending');
    assert.ok(f.item(id).at > Date.now());
    if (i === 12) f.reboot();
    if (i < 26) t.mock.timers.tick(30 * MINUTE);
  }
  assert.equal(f.deliveries.length, 0);
  assert.equal(f.item(id).occurrenceId, occurrence);
  f.config.runtime.mode = 'active'; f.apply();
  t.mock.timers.tick(f.item(id).at - Date.now());
  f.orchestrator.fireDueReminders(); await f.memory.drain();
  f.orchestrator.fireDueReminders(); await f.memory.drain();
  assert.equal(f.item(id).status, 'fired');
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.effects.get('reminder', `reminder:${id}:${occurrence}`).state, 'sent');
});

test('v2 reminders defer through a per-chat quiet window longer than 12 hours and send when active', async t => {
  const f = fixture(t);
  const item = f.create();
  f.config.timeControl = { enabled: true, schedule: { mode: 'always', windows: [] }, overrides: {
    'private:100': { mode: 'custom', windows: [{ days: [1, 2, 3, 4, 5, 6, 7], start: '23:00', end: '24:00' }] }
  } };
  f.apply();
  t.mock.timers.tick(MINUTE);
  f.orchestrator.fireDueReminders();
  assert.equal(item.at, Date.parse('2026-12-08T15:00:00Z'));
  t.mock.timers.tick(13 * 60 * MINUTE);
  f.orchestrator.fireDueReminders();
  assert.equal(item.status, 'pending');
  assert.equal(f.deliveries.length, 0);
  t.mock.timers.tick(item.at - Date.now());
  f.orchestrator.fireDueReminders(); await f.memory.drain();
  assert.equal(item.status, 'fired');
  assert.equal(f.deliveries.length, 1);
});

test('unknown v2 delivery is never rearmed by time deferral or restart', async t => {
  const f = fixture(t);
  const item = f.create(), id = item.id, at = item.at;
  let calls = 0;
  t.mock.method(f.sender, 'sendTextBatch', async (_chat, _parts, options) => {
    options.beforeSend?.(); options.onTransportStart?.(); calls++;
    throw new Error('Synthetic unknown transport outcome');
  });
  t.mock.timers.tick(MINUTE);
  f.orchestrator.fireDueReminders(); await f.memory.drain();
  assert.equal(item.status, 'failed');
  assert.equal(item.error, 'needs_reconcile');
  f.config.runtime.mode = 'observe'; f.apply();
  for (let i = 0; i < 27; i++) {
    f.orchestrator.fireDueReminders();
    t.mock.timers.tick(30 * MINUTE);
  }
  f.reboot();
  f.orchestrator.fireDueReminders();
  f.config.runtime.mode = 'active'; f.apply();
  f.orchestrator.fireDueReminders(); await f.memory.drain();
  assert.equal(f.item(id).status, 'failed');
  assert.equal(f.item(id).at, at);
  assert.equal(f.memory.store.reminderLinks(f.memory.context(identity))[0].status, 'needs_reconcile');
  assert.equal(calls, 1);
});

test('time deferral leaves disabled, foreign, work and in-flight reminders untouched', async t => {
  const f = fixture(t);
  const item = f.create(), at = item.at;
  assert.equal(f.memory.deferReminder(item, '901', at + MINUTE), null);
  assert.equal(f.memory.deferReminder({ ...item, chatKey: 'private:101' }, identity.botId, at + MINUTE), null);
  assert.equal(f.memory.deferReminder({ ...item, memoryV2: { ...item.memoryV2, workTaskId: 'work-task' } }, identity.botId, at + MINUTE), null);
  f.config.memoryV2.enabled = false;
  assert.equal(f.memory.deferReminder(item, identity.botId, at + MINUTE), null);
  f.config.memoryV2.enabled = true;
  let release;
  t.mock.method(f.sender, 'sendTextBatch', async (_chat, _parts, options) => {
    await new Promise(resolve => { release = resolve; });
    options.beforeSend?.(); options.onTransportStart?.();
    assertCanSend(item.chatKey, options.signal);
    return { sent: [{ messageId: 'synthetic' }], failed: [] };
  });
  t.mock.timers.tick(MINUTE);
  const sending = f.memory.dispatchDue(item, identity.botId);
  assert.equal(typeof release, 'function');
  try {
    f.config.runtime.mode = 'observe'; f.apply();
    f.orchestrator.fireDueReminders();
    assert.equal(item.at, at);
    assert.equal(item.status, 'pending');
  } finally {
    f.config.runtime.mode = 'active'; f.apply();
    release(); await sending;
  }
  assert.equal(item.status, 'fired');
});
