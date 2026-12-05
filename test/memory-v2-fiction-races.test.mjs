import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-fiction-races-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
after(() => fs.rmSync(root, { recursive: true, force: true }));

const [{ MemoryV2 }, { ChatStore }, { SendQueue }, { DEFAULT_CONFIG, setRuntimeConfig }] = await Promise.all([
  import('../src/memory-v2/index.js'), import('../src/core/store.js'),
  import('../src/onebot/sender.js'), import('../src/core/config.js')
]);
const GROUP = { botId: '88888', kind: 'group', peerId: '20001', actorId: '10001' };
let serial = 0;

beforeEach(t => t.mock.method(globalThis, 'fetch', async () => { throw new Error('No external network in fiction races'); }));

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t) {
  const dataDir = path.join(root, `case-${++serial}`);
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime.mode = 'active'; cfg.allow.groups = [GROUP.peerId];
  cfg.memoryV2 = { enabled: true, graduated: false };
  Object.assign(cfg.send, { typingIndicator: false, minGapMs: 0, maxGapMs: 0, perCharMs: 0 });
  cfg.humanize.enabled = false;
  setRuntimeConfig(cfg);
  const archive = new ChatStore(0, { dataDir: path.join(dataDir, 'chat') });
  const deliveries = [];
  let transport = async () => {};
  const onebot = { selfId: GROUP.botId, async sendText(kind, id, text) {
    await transport(text);
    deliveries.push({ kind, id, text });
    return { message_id: deliveries.length };
  } };
  const sender = new SendQueue({ onebot, store: archive });
  const memory = new MemoryV2({ dataDir, config: () => cfg, sender });
  memory.sync();
  t.after(() => { memory.close(); archive.close(); });
  let ingressId = 0;
  const ingress = (actorId, content, platformId = `IN${++ingressId}`) => memory.handleIngress({
    ...GROUP, actorId, content, platformId
  });
  await ingress(GROUP.actorId, '同意共同虚构：月面茶馆');
  await ingress('10002', '同意共同虚构：月面茶馆');
  await ingress(GROUP.actorId, 'FICTION_ORIGINAL_SECRET', 'FICTION1');
  const ctx = memory.context(GROUP);
  const original = memory.store.db.prepare('SELECT * FROM memories WHERE subject_id=?').get(GROUP.actorId);
  const entry = { mid: 'FICTION1', senderId: GROUP.actorId, text: original.content, eventKind: 'fiction' };
  const turn = (options = {}) => {
    const result = memory.beginTurn(GROUP, options);
    memory.prepareTopicTurn(result, [entry]);
    return result;
  };
  const forget = () => memory.commitForget(ctx, memory.planForget(ctx, original.memory_id));
  const replies = () => memory.store.db.prepare("SELECT * FROM raw_events WHERE platform_id LIKE 'fiction-reply:%'").all();
  return { memory, cfg, archive, sender, deliveries, ingress, ctx, original, turn, forget, replies,
    transport: callback => { transport = callback; } };
}

test('fiction: deletion while real transport awaits cannot recreate a source or memory on acknowledgement', async t => {
  const f = await fixture(t);
  const entered = deferred(), release = deferred();
  t.after(() => release.resolve());
  f.transport(async () => { entered.resolve(); await release.promise; });
  const turn = f.turn();
  const oldTicket = turn.ticket;
  const pending = f.memory.wrapSender(turn).sendTextBatch('group:20001', ['FICTION_ORIGINAL_SECRET']);
  await entered.promise;
  f.forget();
  assert.equal(f.memory.store.db.prepare('SELECT count(*) n FROM memories').get().n, 0);
  release.resolve();
  const result = await pending;
  assert.equal(result.sent.length, 1, 'an already accepted transport is not retried or mislabeled as failed');
  assert.equal(f.replies().length, 0, 'late acknowledgement must not create a fresh bot source');
  assert.equal(f.memory.store.db.prepare('SELECT count(*) n FROM memories').get().n, 0);
  assert.equal(turn.ticket, oldTicket, 'a stale turn never adopts the deletion epoch');
  assert.throws(() => turn.guard(), { code: 'STALE_EPOCH' });
  assert.equal(f.archive.recent('group:20001', { limit: 20 }).length, 0);
});

test('fiction: only its own verified projection advances the turn; another existing turn stays stale', async t => {
  const f = await fixture(t);
  const turn = f.turn(), other = f.turn();
  const epoch = turn.ticket.epoch;
  const sender = f.memory.wrapSender(turn);
  await sender.sendTextBatch('group:20001', ['FICTION_REPLY_FIRST', 'FICTION_REPLY_SECOND']);
  assert.doesNotThrow(() => turn.guard());
  assert.equal(turn.ticket.epoch, epoch + 2, 'coordinate exactly two newly persisted projections');
  assert.throws(() => other.guard(), { code: 'STALE_EPOCH' });
  await sender.sendTextBatch('group:20001', ['FICTION_REPLY_THIRD']);
  assert.doesNotThrow(() => turn.guard());
  assert.equal(turn.ticket.epoch, epoch + 3);
  assert.equal(f.replies().length, 3);
  assert.equal(f.archive.recent('group:20001', { limit: 20 }).length, 0);
});

test('fiction: unrelated epoch changes in flight are not adopted after a confirmed send', async t => {
  const f = await fixture(t);
  const entered = deferred(), release = deferred();
  t.after(() => release.resolve());
  f.transport(async () => { entered.resolve(); await release.promise; });
  const turn = f.turn(), oldTicket = turn.ticket;
  const pending = f.memory.wrapSender(turn).sendTextBatch('group:20001', ['FICTION_STALE_REPLY']);
  await entered.promise;
  f.memory.store.touchScope(f.ctx);
  release.resolve();
  assert.equal((await pending).sent.length, 1);
  assert.equal(f.replies().length, 0);
  assert.equal(turn.ticket, oldTicket);
  assert.throws(() => turn.guard(), { code: 'STALE_EPOCH' });
});

test('fiction: an unexpected mutation during projection rolls it back instead of refreshing the ticket', async t => {
  const f = await fixture(t);
  const turn = f.turn(), oldTicket = turn.ticket;
  const revise = f.memory.store.reviseMemory.bind(f.memory.store);
  t.mock.method(f.memory.store, 'reviseMemory', (...args) => {
    const result = revise(...args);
    f.memory.store.touchScope(f.ctx);
    return result;
  });
  const result = await f.memory.wrapSender(turn).sendTextBatch('group:20001', ['FICTION_UNEXPECTED_EPOCH']);
  assert.equal(result.sent.length, 1);
  assert.equal(f.replies().length, 0, 'source, memory and extra epoch must roll back together');
  assert.equal(f.memory.store.db.prepare('SELECT count(*) n FROM memories').get().n, 1);
  assert.equal(turn.ticket, oldTicket);
  assert.doesNotThrow(() => turn.guard(), 'rollback preserves the original valid ticket');
});

test('fiction: duplicate acknowledgements are idempotent and missing confirmations create nothing', async t => {
  const f = await fixture(t);
  const turn = f.turn();
  const result = await f.memory.wrapSender(turn).sendTextBatch('group:20001', ['FICTION_CONFIRMED']);
  assert.doesNotThrow(() => turn.guard());
  const epoch = turn.ticket.epoch;
  f.memory.conversation.recordFictionReply(turn, result.sent);
  f.memory.conversation.recordFictionReply(turn, [{ text: 'FICTION_UNCONFIRMED', messageId: null }]);
  assert.doesNotThrow(() => turn.guard());
  assert.equal(turn.ticket.epoch, epoch);
  assert.equal(f.replies().length, 1);
  assert.equal(f.memory.store.db.prepare('SELECT count(*) n FROM memories').get().n, 2);
});

test('fiction: final SendQueue guard blocks a deleted turn waiting behind another send', async t => {
  const f = await fixture(t);
  const entered = deferred(), release = deferred();
  t.after(() => release.resolve());
  f.transport(async text => { if (text === 'QUEUE_BLOCK') { entered.resolve(); await release.promise; } });
  const blocker = f.sender.sendTextBatch('group:20001', ['QUEUE_BLOCK'], { privateContext: true });
  await entered.promise;
  const pending = f.memory.wrapSender(f.turn()).sendTextBatch('group:20001', ['FICTION_QUEUED_REPLY']);
  const rejected = assert.rejects(pending, { code: 'STALE_EPOCH' });
  f.forget(); release.resolve();
  await blocker; await rejected;
  assert.equal(f.deliveries.some(item => item.text === 'FICTION_QUEUED_REPLY'), false);
  assert.equal(f.replies().length, 0);
});

test('fiction: deleting original evidence erases completed bot replies and their raw sources', async t => {
  const f = await fixture(t);
  const turn = f.turn();
  await f.memory.wrapSender(turn).sendTextBatch('group:20001', ['FICTION_ORIGINAL_SECRET']);
  assert.equal(f.replies().length, 1);
  f.forget();
  assert.equal(f.memory.store.db.prepare('SELECT count(*) n FROM memories').get().n, 0,
    'bot projections must depend on the user evidence');
  assert.equal(f.replies().length, 0, 'deleting a derived bot memory must also scrub its raw reply');
  assert.equal(f.memory.store.db.prepare('SELECT count(*) n FROM memory_lineage').get().n, 0);
});

test('fiction: deleting another participant whose text was loaded also removes reply descendants', async t => {
  const f = await fixture(t);
  await f.ingress('10002', 'FICTION_OTHER_PARTICIPANT_SECRET', 'FICTION2');
  const second = f.memory.store.db.prepare('SELECT * FROM memories WHERE subject_id=?').get('10002');
  await f.memory.wrapSender(f.turn()).sendTextBatch('group:20001', ['FICTION_OTHER_PARTICIPANT_SECRET']);
  const ctx = f.memory.context({ ...GROUP, actorId: '10002' });
  f.memory.commitForget(ctx, f.memory.planForget(ctx, second.memory_id));
  assert.equal(f.replies().length, 0);
  assert.equal(f.memory.store.db.prepare('SELECT count(*) n FROM memories WHERE subject_id=?').get(GROUP.botId).n, 0);
  assert.ok(f.memory.store.getMemory(f.ctx, f.original.memory_id), 'independent first participant evidence survives');
});

test('fiction: later-turn reply descendants retain the original evidence lineage', async t => {
  const f = await fixture(t);
  await f.memory.wrapSender(f.turn()).sendTextBatch('group:20001', ['FICTION_FIRST_DESCENDANT']);
  await f.ingress('10002', 'FICTION_INDEPENDENT_FOLLOWUP', 'FICTION2');
  const turn = f.memory.beginTurn({ ...GROUP, actorId: '10002' });
  const prompt = f.memory.prepareTopicTurn(turn, [{ mid: 'FICTION2', senderId: '10002',
    text: 'FICTION_INDEPENDENT_FOLLOWUP', eventKind: 'fiction' }]);
  assert.match(prompt.clarification, /FICTION_FIRST_DESCENDANT/);
  await f.memory.wrapSender(turn).sendTextBatch('group:20001', ['FICTION_SECOND_DESCENDANT']);
  assert.equal(f.replies().length, 2);
  f.forget();
  assert.equal(f.replies().length, 0);
  const remaining = f.memory.store.db.prepare('SELECT subject_id,content FROM memories').all();
  assert.deepEqual(remaining.map(item => ({ ...item })), [{ subject_id: '10002', content: 'FICTION_INDEPENDENT_FOLLOWUP' }]);
});

test('fiction: deletion journal cleans dependent reply text from a pre-deletion backup', async t => {
  const f = await fixture(t);
  await f.memory.wrapSender(f.turn()).sendTextBatch('group:20001', ['FICTION_RESTORE_SECRET']);
  const filename = path.join(root, `restore-${++serial}.sqlite`);
  await f.memory.store.backup(filename);
  f.forget();
  const { MemoryV2Store } = await import('../src/memory-v2/store.js');
  const restored = new MemoryV2Store({ filename, journalDir: f.memory.journalDir });
  try {
    assert.equal(restored.db.prepare("SELECT count(*) n FROM memories WHERE subject_id=?").get(GROUP.botId).n, 0);
    assert.equal(restored.db.prepare("SELECT count(*) n FROM raw_events WHERE platform_id LIKE 'fiction-reply:%'").get().n, 0);
  } finally { restored.close(); }
});

for (const scene of ['active', 'disabled', 'missing-source']) {
  test(`fiction: ${scene} mixed batches exclude deleted ordinary evidence on a fresh turn`, async t => {
    const f = await fixture(t);
    const source = f.memory.store.recordEvent(f.ctx, { platformId: 'ORDINARY_DELETED', content: 'ORDINARY_DELETED_SECRET', kind: 'user' });
    const memory = f.memory.store.reviseMemory(f.ctx, { sourceId: source.event_id,
      factKey: 'ordinary.deleted', content: source.content, kind: 'semantic', epistemicType: 'self_report', expectedRevision: 0 });
    f.memory.commitForget(f.ctx, f.memory.planForget(f.ctx, memory.memory_id));
    if (scene === 'disabled') await f.ingress(GROUP.actorId, '退出共同虚构');
    const turn = f.memory.beginTurn(GROUP);
    const context = f.memory.prepareTopicTurn(turn, [
      { mid: 'ORDINARY_DELETED', senderId: GROUP.actorId, text: 'ORDINARY_DELETED_SECRET' },
      { mid: scene === 'missing-source' ? 'MISSING' : 'FICTION1', senderId: GROUP.actorId,
        text: 'FICTION_ORIGINAL_SECRET', eventKind: 'fiction' }
    ]);
    assert.doesNotThrow(() => turn.guard(), 'the current epoch does not authorize deleted input');
    assert.doesNotMatch(JSON.stringify(context), /ORDINARY_DELETED_SECRET/u);
    assert.equal(context.triggerEntries.some(entry => entry.mid === 'ORDINARY_DELETED'), false);
  });
}

test('fiction: mixed input is rebuilt from authorized source text and reply derivations retain ordinary lineage', async t => {
  const f = await fixture(t);
  const source = f.memory.store.recordEvent(f.ctx, { platformId: 'ORDINARY_LIVE', content: 'ORDINARY_VERIFIED_TEXT', kind: 'user' });
  const memory = f.memory.store.reviseMemory(f.ctx, { sourceId: source.event_id,
    factKey: 'ordinary.live', content: source.content, kind: 'semantic', epistemicType: 'self_report', expectedRevision: 0 });
  const turn = f.memory.beginTurn(GROUP);
  const context = f.memory.prepareTopicTurn(turn, [
    { mid: 'ORDINARY_LIVE', senderId: GROUP.actorId, text: 'UNVERIFIED_BODY',
      senderName: 'UNVERIFIED_NAME', reply: { text: 'UNVERIFIED_QUOTE' }, media: [{ url: 'UNVERIFIED_MEDIA' }] },
    { mid: 'FICTION1', senderId: GROUP.actorId, text: 'UNVERIFIED_FICTION_BODY', eventKind: 'fiction',
      senderName: 'UNVERIFIED_FICTION_NAME', reply: { text: 'UNVERIFIED_FICTION_QUOTE' }, media: [{ url: 'UNVERIFIED_FICTION_MEDIA' }] }
  ]);
  assert.deepEqual(context.triggerEntries.map(entry => entry.text), ['ORDINARY_VERIFIED_TEXT', 'FICTION_ORIGINAL_SECRET']);
  assert.doesNotMatch(JSON.stringify(context), /UNVERIFIED_/u);
  await f.memory.wrapSender(turn).sendTextBatch('group:20001', ['ORDINARY_DERIVED_FICTION_REPLY']);
  assert.equal(f.replies().length, 1);
  f.memory.commitForget(f.ctx, f.memory.planForget(f.ctx, memory.memory_id));
  assert.equal(f.replies().length, 0, 'deleting ordinary prompt evidence also erases derived fiction replies');
  assert.ok(f.memory.store.getMemory(f.ctx, f.original.memory_id), 'independent fiction evidence remains');
});

test('fiction: sensitive labels use the store rejection and never persist or echo the submitted text', async t => {
  const f = await fixture(t);
  const identity = { ...GROUP, peerId: '20002' };
  const ctx = f.memory.context(identity);
  const label = 'password=FICTION_LABEL_SECRET';
  assert.throws(() => f.memory.store.recordEvent(ctx, { platformId: 'SENSITIVE_BASELINE', content: label }),
    { code: 'SENSITIVE_CONTENT' });
  // Validate the operation itself as well as the ingress error/acknowledgement boundary.
  let error;
  try { f.memory.conversation.handleIngress(ctx, { content: `同意共同虚构：${label}` }); }
  catch (caught) { error = caught; }
  assert.equal(error?.code, 'SENSITIVE_CONTENT');
  assert.doesNotMatch(String(error), /FICTION_LABEL_SECRET|password=/u);
  f.cfg.allow.groups.push(identity.peerId);
  const start = f.deliveries.length;
  await f.memory.handleIngress({ ...identity, platformId: 'BAD_LABEL', content: `同意共同虚构：${label}` });
  assert.match(f.deliveries.slice(start).map(item => item.text).join(''), /SENSITIVE_CONTENT/u);
  assert.doesNotMatch(JSON.stringify(f.deliveries.slice(start)), /FICTION_LABEL_SECRET|password=/u);
  assert.equal(f.memory.store.db.prepare('SELECT count(*) n FROM conversation_fiction_scenes WHERE scope_id=?').get(ctx.scopeId).n, 0);
  assert.equal(f.memory.store.db.prepare('SELECT count(*) n FROM raw_events WHERE scope_id=?').get(ctx.scopeId).n, 0);
});
