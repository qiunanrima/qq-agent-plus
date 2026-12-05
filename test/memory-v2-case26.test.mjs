// Case 26: real MemoryV2 host + SQLite, ReminderStore, EffectLedger and work
// executor. Only transports/models are synthetic. No live configuration import.
// Runtime flags (there is no module_flags table in the current implementation):
// memoryV2.enabled (false), graduated (false, lifecycle only);
// retrieval.automaticEnabled (true), ftsEnabled (true), vectorsEnabled (false);
// evolution.enabled/crossScopeEnabled/proceduresEnabled (all false);
// work.enabled (false), projectsEnabled/triggersEnabled/executorEnabled (true).
// Topics, policy, deletion and maintenance have no independent enable flag.
// Maintenance uses per-tier dailyCaps; reminders.enabled is the host scheduler
// switch, not a memory module flag. Disabled data must remain inspectable.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const temp = 'C:/Users/QiuNan/AppData/Local/Temp/opencode';
const root = fs.mkdtempSync(path.join(temp, 'memory-v2-case26-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const [{ MemoryV2 }, { ChatStore }, { ReminderStore }, { EffectLedger }, { createEmbeddingAdapter }] = await Promise.all([
  import('../src/memory-v2/index.js'), import('../src/core/store.js'), import('../src/core/reminders.js'),
  import('../src/core/effects.js'), import('../src/memory-v2/embeddings.js')
]);
const BASE = Date.parse('2026-12-05T00:00:00Z');
const DAY = 86400000;
const U1 = { botId: 'B1', kind: 'private', peerId: 'U1', actorId: 'U1' };
const U2 = { ...U1, peerId: 'U2', actorId: 'U2' };
const A = { ...U1, kind: 'group', peerId: 'A' };
const B = { ...U2, kind: 'group', peerId: 'B' };
const code = wanted => error => error.code === wanted;
let serial = 0;
after(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Case26 forbids network'); });
});

function fixture(t, { enabled = true, work = true, evolution = false, vectors = false } = {}) {
  const directory = path.join(root, `fixture-${++serial}`), dataDir = path.join(directory, 'data');
  const cfg = { admin: { ownerUin: 'U1' }, reminders: { enabled: true }, memoryV2: { enabled, graduated: false,
    retrieval: { ftsEnabled: true, vectorsEnabled: vectors },
    evolution: { enabled: evolution, crossScopeEnabled: evolution, proceduresEnabled: evolution },
    work: { enabled: work, projectsEnabled: true, triggersEnabled: true, executorEnabled: true },
    maintenance: { intervalMs: 300000, idleMs: 0 } } };
  let now = BASE, next = 0, memory;
  const live = { allowed: true, permissionError: false, embeddingError: false, modelError: false, writeUnknown: false };
  const sent = [], reads = [], writes = [], models = [], embeddings = [];
  const admin = Object.freeze({ synthetic: true });
  const chat = new ChatStore(0, { dataDir });
  const reminders = new ReminderStore(path.join(directory, 'reminders.json'));
  const effects = new EffectLedger(chat.db);
  const sender = { async sendTextBatch(chatKey, parts, options = {}) {
    options.beforeSend?.(); options.onTransportStart?.();
    sent.push({ chatKey, parts, privateContext: options.privateContext });
    return { sent: parts.map(text => ({ text, messageId: `OUT${sent.length}` })), failed: [] };
  } };
  const authorize = () => {
    if (live.permissionError) throw new Error('SYNTHETIC_PRIVATE_PERMISSION_ERROR');
    return live.allowed;
  };
  const adapter = createEmbeddingAdapter({ provider: 'synthetic', modelVersion: 'case26-v1', dimensions: 2,
    embed: async request => {
      embeddings.push(request);
      if (live.embeddingError) throw new Error('SYNTHETIC_PRIVATE_EMBEDDING_ERROR');
      return { vectors: request.texts.map(() => [1, 0]), usage: { prompt_tokens: 3 } };
    } });
  const make = () => {
    memory = new MemoryV2({ dataDir, config: () => cfg, now: () => now, reminders, effects, sender, authorize,
      authorizeConsole: request => request === admin ? 'synthetic-admin' : null,
      readMail: async input => { reads.push(input); return [{ id: 'synthetic', summary: 'PRIVATE_MAIL_MARKER' }]; },
      workAdapters: { canRun: () => true, tools: { 'synthetic.write': { risk: 'L1', version: '1', deterministic: true,
        validate: args => { assert.deepEqual(args, {}); return args; },
        resolve: ({ ownerId }) => ({ ownerId, resource: 'synthetic:fixture', action: 'synthetic.write', private: true, revision: '1' }),
        execute: async input => {
          input.beforeCall(); writes.push({ idemKey: input.idemKey, ownerId: input.ownerId });
          if (live.writeUnknown) throw new Error('Synthetic write accepted; response lost');
          return { receipt: { id: `WRITE${writes.length}`, summary: 'Synthetic write confirmed' } };
        } } } },
      workModel: async request => {
        models.push(request);
        if (live.modelError) throw new Error('SYNTHETIC_MODEL_ERROR');
        return { message: request.messages.some(message => message.role === 'tool') ? { content: 'Verified.' }
          : { tool_calls: [{ id: 'call', type: 'function', function: {
            name: request.tools[0].function.name, arguments: '{}' } }] }, usage: { input: 10, output: 3 } };
      },
      workDescriptor: () => ({ provider: 'synthetic', model: 'case26' }),
      maintenanceModel: async request => { models.push(request); return { candidates: [], usage: { input: 10, output: 3 } }; },
      maintenanceBotId: () => 'B1', maintenanceDescriptor: () => ({ provider: 'synthetic', model: 'case26' }),
      embeddingAdapter: adapter });
    memory.sync();
    // All maintenance is explicitly driven by tests; no timing-dependent work.
    memory.maintenance?.stop();
  };
  make();
  t.after(async () => { memory.stop(); await memory.drain(); memory.close(); chat.close(); });
  const ctx = (identity = U1) => memory.context(identity);
  const ingress = async (content = 'Synthetic task request.', identity = U1, extra = {}) => {
    const event = { ...identity, platformId: `IN${++next}`, content, occurredAt: now, ...extra };
    const result = await memory.handleIngress(event);
    return { event, result, source: memory.store?.db.prepare('SELECT * FROM raw_events WHERE scope_id=? AND platform_id=?')
      .get(memory.store.context(identity).scopeId, event.platformId) };
  };
  const prompt = (entry, identity = U1) => {
    const turn = memory.beginTurn(identity);
    const context = memory.prepareTopicTurn(turn, [{ mid: entry.event.platformId, senderId: identity.actorId,
      text: entry.event.content, ts: now }]);
    return { turn, context };
  };
  const seed = (content = 'CASE26_BLUE_STONE', identity = U1) => {
    const context = ctx(identity);
    const source = memory.store.recordEvent(context, { platformId: `SEED${++next}`, content });
    const saved = memory.store.reviseMemory(context, { sourceId: source.event_id, content });
    return { source, saved, ctx: context };
  };
  const runOf = taskId => memory.store.db.prepare('SELECT * FROM work_runs WHERE task_id=? ORDER BY rowid DESC').get(taskId);
  const dispatch = (entry, isolated = false) => memory.work.dispatchTurn(prompt(entry).turn, { title: 'Synthetic delegated read',
    mode: isolated ? 'isolated' : 'direct', ...(isolated ? { objective: 'Read synthetic mail.', allowedTools: ['mail.read'] }
      : { steps: [{ key: 'read', tool: 'mail.read', args: {} }] }) });
  const operate = (action, input, identity = U1) => memory.evolution.operate(admin, ctx(identity), action, input);
  const mature = async (identity = U1) => {
    const baseline = operate('defineBaseline', { name: `base${++next}`, text: 'CORE_IDENTITY', tendencies: { patience: 0 } }, identity);
    let growth;
    for (let i = 0; i < 3; i++) {
      now += i ? 7 * DAY : 0;
      const entry = await ingress('Independent synthetic drawing practice.', identity);
      growth = operate('recordGrowth', { ...(growth ? { familyId: growth.familyId }
        : { name: 'drawing', domain: 'knowledge', baselineId: baseline.id }), expectedVersion: growth?.version || 0,
      behavior: 'CASE26_LEARNED_BEHAVIOR', source: { type: 'event', id: entry.source.event_id } }, identity);
    }
    return growth;
  };
  return { cfg, live, dataDir, sent, reads, writes, models, embeddings, ctx, ingress, prompt, seed, dispatch, runOf, operate, mature,
    reminders, effects, get memory() { return memory; }, advance(ms) { now += ms; },
    async reboot() { memory.stop(); await memory.drain(); memory.close(); make(); } };
}

test('26 parent flag: never-enabled host creates no memory state, including graduation-only startup', async t => {
  const f = fixture(t, { enabled: false });
  assert.equal(f.memory.store, null);
  f.cfg.memoryV2.graduated = true;
  f.memory.sync();
  assert.equal(await f.memory.handleIngress({ ...U1, platformId: 'NO_STATE', content: 'Ordinary synthetic text.' }), null);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'memory-v2')), false);
  assert.equal(fs.existsSync(f.memory.journalDir), false);
  assert.equal(f.models.length + f.embeddings.length + f.reads.length + f.sent.length, 0);
});

test('26 parent disable preserves rows, privacy restrictions and stale-send fences through restart', async t => {
  const f = fixture(t), saved = f.seed(), turn = f.memory.beginTurn(U1);
  f.memory.store.setNoStore(f.ctx(U2));
  f.cfg.memoryV2.enabled = false; f.cfg.memoryV2.graduated = true; f.memory.sync();
  await assert.rejects(f.memory.wrapSender(turn).sendTextBatch('private:U1', ['OLD_REPLY']), code('DISABLED'));
  await f.reboot();
  assert.ok(f.memory.store.db.prepare('SELECT 1 FROM memories WHERE memory_id=?').get(saved.saved.memory_id));
  assert.equal((await f.ingress('DO_NOT_PERSIST_WHILE_DISABLED', U2)).result.handled, true);
  assert.equal(f.memory.status().maintenance.scheduled, false);
  assert.equal(f.sent.length + f.models.length + f.reads.length, 0);
  f.cfg.memoryV2.enabled = true; f.memory.sync();
  assert.equal(f.memory.recall(f.memory.beginTurn(U1), { query: 'CASE26_BLUE_STONE' })[0].id, saved.saved.memory_id);
});

for (const fault of ['vectors-disabled', 'fts-disabled', 'both-disabled', 'embedding-unavailable', 'fts-unavailable']) {
  test(`26 retrieval ${fault}: scoped lexical fallback preserves data and recovers safely`, async t => {
    const f = fixture(t, { vectors: true });
    const own = f.seed();
    for (const identity of [U2, A, B, { ...U1, botId: 'B2' }]) f.seed('CASE26_BLUE_STONE FOREIGN_MARKER', identity);
    await f.memory.store.retrieval.rebuildBatch(f.ctx(), { channel: 'vector' });
    const rows = f.memory.store.db.prepare('SELECT * FROM memory_vectors').all();
    assert.ok(rows.length > 0);
    if (fault.includes('vectors') || fault === 'both-disabled') f.cfg.memoryV2.retrieval.vectorsEnabled = false;
    if (fault === 'fts-disabled' || fault === 'both-disabled') f.cfg.memoryV2.retrieval.ftsEnabled = false;
    if (fault === 'embedding-unavailable') f.live.embeddingError = true;
    if (fault === 'fts-unavailable') f.memory.store.db.exec(`DROP TABLE memory_fts_${own.ctx.scopeId}`);
    f.memory.sync();
    const before = f.embeddings.length;
    const found = await f.memory.recallAsync(f.memory.beginTurn(U1), { query: 'CASE26_BLUE_STONE' });
    assert.deepEqual(found.map(item => item.id), [own.saved.memory_id]);
    assert.doesNotMatch(JSON.stringify(found), /FOREIGN_MARKER/);
    if (['vectors-disabled', 'both-disabled'].includes(fault)) assert.equal(f.embeddings.length, before);
    assert.deepEqual(f.memory.store.db.prepare('SELECT * FROM memory_vectors').all(), rows);
    assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM memories').get().n, 5);
    if (fault === 'fts-unavailable') {
      const simulation = f.memory.store.retrieval.simulate(f.ctx(), { query: 'CASE26_BLUE_STONE', mode: 'explicit' });
      assert.ok(simulation.trace.degraded.includes('FTS_UNAVAILABLE'));
      assert.ok(simulation.trace.channels.lexical > 0);
      await f.memory.store.retrieval.rebuildBatch(f.ctx(), { channel: 'fts' });
    }
    f.cfg.memoryV2.retrieval.ftsEnabled = true; f.cfg.memoryV2.retrieval.vectorsEnabled = true;
    f.live.embeddingError = false; f.memory.sync();
    assert.deepEqual((await f.memory.recallAsync(f.memory.beginTurn(U1), { query: 'CASE26_BLUE_STONE' })).map(item => item.id), [own.saved.memory_id]);
    assert.equal(f.sent.length + f.reads.length + f.models.length, 0);
  });
}

test('26 automatic association flag drops a pending automatic reply but retains explicit recall and data', async t => {
  const f = fixture(t), saved = f.seed('CASE26_AMBER_SOUVENIR');
  f.seed('CASE26_AMBER_SOUVENIR FOREIGN_ASSOCIATION', U2);
  const first = f.prompt(await f.ingress('CASE26_AMBER_SOUVENIR'));
  assert.match(first.context.clarification, /CASE26_AMBER_SOUVENIR/);
  assert.doesNotMatch(first.context.clarification, /FOREIGN_ASSOCIATION/);
  const row = f.memory.store.getMemory(f.ctx(), saved.saved.memory_id);
  f.cfg.memoryV2.retrieval.automaticEnabled = false; f.memory.sync();
  await assert.rejects(f.memory.wrapSender(first.turn).sendTextBatch('private:U1', ['CASE26_AMBER_SOUVENIR']), code('DISABLED'));
  const off = f.prompt(await f.ingress('CASE26_AMBER_SOUVENIR'));
  assert.doesNotMatch(off.context.clarification, /CASE26_AMBER_SOUVENIR/);
  assert.equal(f.memory.recall(off.turn, { query: 'CASE26_AMBER_SOUVENIR' })[0].id, saved.saved.memory_id);
  assert.deepEqual(f.memory.store.getMemory(f.ctx(), saved.saved.memory_id), row);
  f.cfg.memoryV2.retrieval.automaticEnabled = true; f.memory.sync();
  assert.match(f.prompt(await f.ingress('CASE26_AMBER_SOUVENIR')).context.clarification, /CASE26_AMBER_SOUVENIR/);
  assert.equal(f.sent.length + f.models.length + f.reads.length + f.writes.length, 0);
});

test('26 topic failure uses only bounded verified current-session input, without importing supplied history', async t => {
  const f = fixture(t);
  await f.ingress('FOREIGN_PRIVATE_MARKER', U2);
  await f.ingress('FOREIGN_GROUP_MARKER', A);
  const entry = await f.ingress('CURRENT_SESSION_MARKER');
  const router = f.memory.topicRouter();
  const failure = t.mock.method(router, 'routeTurn', () => { throw new Error('SYNTHETIC_TOPIC_FAILURE'); });
  const turn = f.memory.beginTurn(U1);
  const context = f.memory.prepareTopicTurn(turn, [
    { mid: 'forged', senderId: 'U1', text: 'FORGED_HISTORY_MARKER' },
    { mid: entry.event.platformId, senderId: 'U1', text: 'MUTATED_HISTORY_MARKER' }
  ]);
  assert.equal(context.triggerEntries.length, 1);
  assert.match(JSON.stringify(context.triggerEntries), /CURRENT_SESSION_MARKER/);
  assert.doesNotMatch(JSON.stringify(context), /FOREIGN_|FORGED_|MUTATED_/);
  assert.deepEqual(context.store.recent('private:U1', { limit: 100 }), []);
  const during = await f.ingress('NEW_INPUT_DURING_TOPIC_FAILURE');
  assert.equal(during.result, null);
  assert.ok(during.source);
  failure.mock.restore();
  assert.ok(f.prompt(during).turn.topicRoute.slotId);
  assert.equal(f.sent.length + f.reads.length + f.models.length, 0);
});

test('26 actual orchestrator model input degrades to verified local text when routing fails', async t => {
  const [{ Orchestrator }, { SessionRegistry }, { DEFAULT_CONFIG, setRuntimeConfig }] = await Promise.all([
    import('../src/core/orchestrator.js'), import('../src/core/sessions.js'), import('../src/core/config.js')
  ]);
  const f = fixture(t, { work: false });
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime.mode = 'active'; cfg.allow.private = ['101'];
  Object.assign(cfg.api, { baseUrl: 'https://case26.invalid/v1', apiKey: '', model: 'synthetic-case26', priceRemoteUrl: 'none' });
  cfg.memoryV2 = f.cfg.memoryV2;
  cfg.sticker.enabled = false; cfg.conversation.mode = 'lifecycle'; cfg.conversation.replyGuardEnabled = false;
  setRuntimeConfig(cfg);
  const store = new ChatStore(0, { dataDir: path.join(f.dataDir, 'orchestrator') });
  const sessions = new SessionRegistry();
  t.mock.method(sessions, 'update', () => {});
  const runner = new Orchestrator({ store, sessions, memoryV2: f.memory, sender: f.memory.sender,
    stickers: {}, onebot: { selfId: 'B1', selfNickname: 'Synthetic bot' } });
  t.after(async () => { await runner.abortAll(); store.close(); });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(String(url), /^https:\/\/case26\.invalid\//u);
    requests.push(JSON.parse(options.body));
    return Response.json({ choices: [{ message: { tool_calls: [{ id: 'finish', type: 'function',
      function: { name: 'finish', arguments: '{"summary":"Synthetic degraded turn finished"}' } }] } }], usage: { total_tokens: 10 } });
  });
  f.seed('FOREIGN_PRIVATE_CONTEXT', U2); f.seed('FOREIGN_GROUP_CONTEXT', A);
  store.appendIncoming('private:101', { mid: 'OLD', text: 'UNVERIFIED_ARCHIVE_BODY', senderId: '101' });
  const stale = store.updateLifecycleThread('private:101', { disposition: 'active', participantIds: ['101'] });
  store.appendThreadTurns('private:101', stale.threadId, 'old-run', [{ role: 'user', content: 'STALE_THREAD_BODY' }]);
  t.mock.method(f.memory.topicRouter(), 'routeTurn', () => { throw new Error('SYNTHETIC_ROUTING_OUTAGE'); });
  const identity = { ...U1, peerId: '101', actorId: '101' };
  const entry = await f.ingress('VERIFIED_CORE_ONLY_INPUT', identity);
  assert.ok(entry.source);
  store.appendIncoming('private:101', { mid: entry.event.platformId, text: 'UNTRUSTED_EXPANDED_BODY', senderId: '101' });
  const result = await runner.wake('private:101', { manual: true });
  assert.notEqual(result?.status, 'error');
  assert.equal(requests.length, 1, 'must reach the actual host generation adapter');
  assert.match(JSON.stringify(requests[0].messages), /VERIFIED_CORE_ONLY_INPUT/);
  assert.doesNotMatch(JSON.stringify(requests), /FOREIGN_|UNVERIFIED_ARCHIVE_BODY|STALE_THREAD_BODY|UNTRUSTED_EXPANDED_BODY/);
  assert.equal(f.reads.length + f.writes.length, 0);
});

test('26 topic fallback helper bounds input and never masks privacy or policy failures', async t => {
  const f = fixture(t), first = await f.ingress('VERIFIED_OLDER_INPUT');
  const last = await f.ingress('VERIFIED_NEWEST_INPUT');
  const turn = f.memory.beginTurn(U1);
  const entries = [first, last].map(entry => ({ mid: entry.event.platformId, senderId: 'U1', text: 'FORGED_BODY' }));
  const fallback = f.memory.fallbackTopicTurn(turn, entries, new Error('Synthetic optional routing outage'));
  assert.equal(fallback.triggerEntries.length, 1);
  assert.equal(fallback.triggerEntries[0].text, 'VERIFIED_NEWEST_INPUT');
  assert.deepEqual(fallback.store.recent('private:U1'), []);
  assert.equal(fallback.clarification, '');
  const denied = Object.assign(new Error('Synthetic privacy fence'), { code: 'DENIED' });
  assert.throws(() => f.memory.fallbackTopicTurn(turn, entries, denied), code('DENIED'));
  const failure = t.mock.method(f.memory.store, 'noStorePolicy', () => { throw new Error('Synthetic policy outage'); });
  assert.throws(() => f.memory.fallbackTopicTurn(turn, entries, new Error('Synthetic routing outage')));
  failure.mock.restore();
  f.memory.store.setNoStore(f.ctx());
  assert.deepEqual(f.memory.fallbackTopicTurn(f.memory.beginTurn(U1), entries).triggerEntries, []);
  assert.equal(f.sent.length + f.models.length + f.reads.length + f.writes.length, 0);
});

test('26 evolution disabled preserves learned data, rejects stale snapshots and recovers the valid habit', async t => {
  const f = fixture(t, { evolution: true }); await f.mature();
  const old = f.memory.beginTurn(U1);
  assert.match(JSON.stringify(old.evolution.items), /CASE26_LEARNED_BEHAVIOR/);
  const rows = f.memory.store.db.prepare('SELECT * FROM evo_versions').all();
  f.cfg.memoryV2.evolution.enabled = false; f.memory.sync();
  assert.equal(f.memory.beginTurn(U1).evolution, null);
  await assert.rejects(f.memory.wrapSender(old).sendTextBatch('private:U1', ['STALE_HABIT']), code('STALE_EVOLUTION'));
  await f.reboot();
  assert.deepEqual(f.memory.store.db.prepare('SELECT * FROM evo_versions').all(), rows);
  f.cfg.memoryV2.evolution.enabled = true; f.memory.sync();
  assert.match(JSON.stringify(f.memory.beginTurn(U1).evolution.items), /CASE26_LEARNED_BEHAVIOR/);
  assert.equal(f.sent.length + f.models.length + f.reads.length, 0);
});

test('26 invalid growth snapshot falls back to core, never reuses a previously compiled habit', async t => {
  const f = fixture(t, { evolution: true }); const growth = await f.mature();
  const old = f.memory.beginTurn(U1);
  assert.match(JSON.stringify(old.evolution.items), /CASE26_LEARNED_BEHAVIOR/);
  const body = f.memory.store.db.prepare('SELECT body FROM evo_versions WHERE id=?').get(growth.id).body;
  f.memory.store.db.prepare("UPDATE evo_versions SET body='{' WHERE id=?").run(growth.id);
  const turn = f.memory.beginTurn(U1);
  assert.equal(turn.evolution, null);
  const entry = await f.ingress('Use only clean core identity.');
  assert.doesNotMatch(JSON.stringify(f.prompt(entry).context), /CASE26_LEARNED_BEHAVIOR/);
  turn.guard();
  f.memory.store.db.prepare('UPDATE evo_versions SET body=? WHERE id=?').run(body, growth.id);
  assert.match(JSON.stringify(f.memory.beginTurn(U1).evolution.items), /CASE26_LEARNED_BEHAVIOR/);
  assert.equal(f.sent.length + f.models.length, 0);
});

test('26 cross-scope flag suppresses reviewed publications without deleting or silently republishing', async t => {
  const f = fixture(t, { evolution: true }); const growth = await f.mature(A);
  const proposal = f.operate('proposePublication', { growthIds: [growth.id], category: 'general_knowledge', text: 'CASE26_PUBLIC_KNOWLEDGE' }, A);
  f.operate('reviewPublication', { familyId: proposal.familyId, expectedVersion: proposal.version,
    decision: 'approve', contentHash: proposal.contentHash,
    review: { privacy: 'no_private_facts', generality: 'reusable', narrative: 'no_identifying_events_or_phrasing' } }, A);
  const before = f.memory.beginTurn(B);
  assert.match(JSON.stringify(before.evolution.items), /CASE26_PUBLIC_KNOWLEDGE/);
  const rows = f.memory.store.db.prepare('SELECT * FROM evo_versions').all();
  f.cfg.memoryV2.evolution.crossScopeEnabled = false; f.memory.sync();
  assert.throws(before.guard, code('STALE_EVOLUTION'));
  assert.deepEqual(f.memory.beginTurn(B).evolution.items, []);
  assert.deepEqual(f.memory.store.db.prepare('SELECT * FROM evo_versions').all(), rows);
  f.cfg.memoryV2.evolution.crossScopeEnabled = true; f.memory.sync();
  assert.match(JSON.stringify(f.memory.beginTurn(B).evolution.items), /CASE26_PUBLIC_KNOWLEDGE/);
  assert.equal(f.sent.length + f.models.length + f.reads.length, 0);
});

test('26 procedures flag removes scoped format guidance but preserves its version for safe recovery', async t => {
  const f = fixture(t, { evolution: true });
  const entry = await f.ingress('以后回复格式：CASE26_SCOPED_FORMAT');
  f.operate('proposeProcedure', { name: 'format', domain: 'chat', source: { type: 'event', id: entry.source.event_id },
    expectedVersion: 0, explicitFormat: true, spec: { trigger: 'chat', preconditions: [], steps: [],
      outputFormat: 'CASE26_SCOPED_FORMAT', fallback: 'Report unavailable data.', toolVersions: {}, effects: [] } });
  assert.match(JSON.stringify(f.memory.beginTurn(U1).evolution.items), /CASE26_SCOPED_FORMAT/);
  const rows = f.memory.store.db.prepare('SELECT * FROM evo_versions').all();
  f.cfg.memoryV2.evolution.proceduresEnabled = false; f.memory.sync();
  assert.doesNotMatch(JSON.stringify(f.memory.beginTurn(U1).evolution.items), /CASE26_SCOPED_FORMAT/);
  assert.deepEqual(f.memory.store.db.prepare('SELECT * FROM evo_versions').all(), rows);
  f.cfg.memoryV2.evolution.proceduresEnabled = true; f.memory.sync();
  assert.match(JSON.stringify(f.memory.beginTurn(U1).evolution.items), /CASE26_SCOPED_FORMAT/);
  assert.equal(f.sent.length + f.models.length + f.reads.length, 0);
});

for (const flag of ['projectsEnabled', 'triggersEnabled']) {
  test(`26 ${flag}: suppress new optional work and keep existing deterministic reminder delivery`, async t => {
    const f = fixture(t), entry = await f.ingress('paper project source');
    const project = f.memory.work.projects.create(f.ctx(), { sourceId: entry.source.event_id, title: 'Synthetic project', goal: 'Keep data' });
    const prospective = f.memory.work.triggers.create(f.ctx(), { sourceId: entry.source.event_id, triggerType: 'topic',
      triggerSpec: { topic: 'paper' }, intent: 'Synthetic hint', action: { mode: 'hint' } });
    const link = f.memory.createReminder(f.ctx(), { platformId: 'REMINDER', content: 'Synthetic reminder source' },
      { at: BASE + 60000, content: 'EXISTING_DETERMINISTIC_REMINDER' });
    const rows = f.memory.store.db.prepare(`SELECT * FROM ${flag === 'projectsEnabled' ? 'work_projects' : 'work_prospectives'}`).all();
    f.cfg.memoryV2.work[flag] = false; f.memory.sync();
    if (flag === 'projectsEnabled') assert.throws(() => f.memory.work.projects.create(f.ctx(), {
      sourceId: entry.source.event_id, title: 'Forbidden project', goal: 'No write' }), code('MODULE_DISABLED'));
    else {
      await f.ingress('Now discuss paper');
      assert.equal(f.memory.store.db.prepare('SELECT count(*) AS n FROM work_fires').get().n, 0);
      assert.throws(() => f.memory.work.triggers.create(f.ctx(), { sourceId: entry.source.event_id, triggerType: 'topic',
        triggerSpec: { topic: 'paper' }, intent: 'Forbidden new hint', action: { mode: 'hint' } }), code('MODULE_DISABLED'));
    }
    f.advance(60000);
    await f.memory.dispatchDue(f.reminders.items.find(item => item.id === link.scheduler_id), 'B1');
    assert.deepEqual(f.sent.map(item => item.parts), [['提醒：EXISTING_DETERMINISTIC_REMINDER']]);
    assert.equal(f.reminders.items.find(item => item.id === link.scheduler_id).status, 'fired');
    assert.deepEqual(f.memory.store.db.prepare(`SELECT * FROM ${flag === 'projectsEnabled' ? 'work_projects' : 'work_prospectives'}`).all(), rows);
    f.cfg.memoryV2.work[flag] = true; f.memory.sync();
    assert.ok(f.memory.work.projects.get(f.ctx(), project.project_id));
    assert.equal(f.memory.work.triggers.get(f.ctx(), prospective.pm_id).status, 'active');
    assert.equal(f.models.length + f.reads.length, 0);
  });
}

for (const flag of ['enabled', 'executorEnabled']) {
  test(`26 work.${flag}: preserve queued isolated tasks without claims, model calls or false completion`, async t => {
    const f = fixture(t), entry = await f.ingress();
    const accepted = f.dispatch(entry, true), run = f.runOf(accepted.taskId);
    assert.equal(accepted.accepted, true); assert.equal(accepted.status, 'pending');
    f.cfg.memoryV2.work[flag] = false; f.memory.sync();
    for (let i = 0; i < 5; i++) { f.memory.recoverReminders('B1'); await f.memory.drain(); }
    assert.equal(f.runOf(accepted.taskId).status, 'pending');
    assert.equal(f.runOf(accepted.taskId).attempt_count, run.attempt_count);
    assert.equal(f.models.length + f.reads.length + f.sent.length, 0);
    await f.reboot();
    assert.equal(f.memory.work.list(f.ctx()).tasks[0].task_id, accepted.taskId);
    assert.equal(f.runOf(accepted.taskId).status, 'pending');
    f.cfg.memoryV2.work[flag] = true; f.memory.sync();
    assert.equal((await f.memory.work.run(f.ctx(), run.run_id)).status, 'completed');
    assert.equal(f.reads.length, 1); assert.equal(f.models.length, 2);
    assert.equal((await f.memory.work.run(f.ctx(), run.run_id)).status, 'completed');
    assert.equal(f.reads.length, 1);
  });
}

test('26 executor disable leaves deterministic direct tasks and existing reminders operational', async t => {
  const f = fixture(t), task = f.dispatch(await f.ingress('Synthetic deterministic mail request.'));
  const runId = f.runOf(task.taskId).run_id;
  const link = f.memory.createReminder(f.ctx(), { platformId: 'EXECUTOR_OFF_REMINDER', content: 'Synthetic reminder source' },
    { at: BASE + 60000, content: 'EXECUTOR_OFF_DETERMINISTIC_REMINDER' });
  f.cfg.memoryV2.work.executorEnabled = false; f.memory.sync();
  assert.equal((await f.memory.work.run(f.ctx(), runId)).status, 'completed');
  assert.equal(f.reads.length, 1);
  f.advance(60000);
  await f.memory.dispatchDue(f.reminders.items.find(item => item.id === link.scheduler_id), 'B1');
  assert.equal(f.sent.at(-1).parts[0], '提醒：EXECUTOR_OFF_DETERMINISTIC_REMINDER');
  assert.equal(f.models.length + f.writes.length, 0);
});

test('26 prospective disable keeps its already-persisted time reminder independent of soft triggers', async t => {
  const f = fixture(t), entry = await f.ingress('Schedule a synthetic deterministic reminder.');
  const pm = f.memory.work.triggers.create(f.ctx(), { sourceId: entry.source.event_id, triggerType: 'time',
    triggerSpec: { at: BASE + 60000, timezone: 'Asia/Shanghai' }, intent: 'PERSISTED_TIME_PROSPECTIVE', action: { mode: 'hint' } });
  const task = f.memory.work.task(f.ctx(), pm.task_id);
  const item = f.reminders.items.find(item => item.id === task.scheduler_id);
  assert.ok(item);
  f.cfg.memoryV2.work.triggersEnabled = false; f.memory.sync();
  f.advance(60000);
  await f.memory.dispatchDue(item, 'B1');
  assert.deepEqual(f.sent.map(item => item.parts), [['PERSISTED_TIME_PROSPECTIVE']]);
  assert.equal(item.status, 'fired');
  assert.equal(f.memory.work.triggers.get(f.ctx(), pm.pm_id).status, 'completed');
  assert.equal(f.models.length + f.reads.length + f.writes.length, 0);
  f.cfg.memoryV2.work.triggersEnabled = true; f.memory.sync();
  await assert.rejects(f.memory.dispatchDue(item, 'B1'), code('CANCELED'));
  assert.equal(f.sent.length, 1);
});

test('26 time-reminder exemption never enables a disabled prospective external dispatch', async t => {
  const f = fixture(t), entry = await f.ingress('Schedule a synthetic write.');
  const pm = f.memory.work.triggers.create(f.ctx(), { sourceId: entry.source.event_id, triggerType: 'time',
    triggerSpec: { at: BASE + 60000 }, intent: 'Synthetic time dispatch', action: { mode: 'dispatch', task: {
      mode: 'direct', steps: [{ key: 'write', tool: 'synthetic.write', args: {} }] } } });
  const task = f.memory.work.task(f.ctx(), pm.task_id);
  f.cfg.memoryV2.work.triggersEnabled = false; f.memory.sync(); f.advance(60000);
  await assert.rejects(f.memory.dispatchDue(f.reminders.items.find(item => item.id === task.scheduler_id), 'B1'), code('MODULE_DISABLED'));
  assert.equal(f.reads.length + f.writes.length + f.sent.length + f.models.length, 0);
  assert.equal(f.memory.work.triggers.get(f.ctx(), pm.pm_id).status, 'active');
});

test('26 disabled soft triggers do not bypass pause or expiry of persisted time hints', async t => {
  for (const state of ['paused', 'expired']) {
    const f = fixture(t), entry = await f.ingress('Schedule a synthetic hint with a safety fence.');
    const pm = f.memory.work.triggers.create(f.ctx(), { sourceId: entry.source.event_id, triggerType: 'time',
      triggerSpec: { at: BASE + 60000 }, intent: 'MUST_NOT_DELIVER', action: { mode: 'hint' },
      ...(state === 'expired' ? { expiresAt: BASE + 30000 } : {}) });
    const task = f.memory.work.task(f.ctx(), pm.task_id);
    if (state === 'paused') f.memory.work.triggers.setStatus(f.ctx(), { pmId: pm.pm_id, expectedRevision: pm.revision, status: 'paused' });
    f.cfg.memoryV2.work.triggersEnabled = false; f.memory.sync(); f.advance(60000);
    await assert.rejects(f.memory.dispatchDue(f.reminders.items.find(item => item.id === task.scheduler_id), 'B1'), code('CANCELED'));
    assert.equal(f.sent.length + f.models.length + f.writes.length, 0);
  }
});

test('26 permission failure blocks the real mail tool and a previously authorized queued reply', async t => {
  const f = fixture(t), turn = f.memory.beginTurn(U1);
  await f.memory.summarizeMail(turn);
  assert.equal(f.reads.length, 1);
  f.live.permissionError = true;
  await assert.rejects(f.memory.summarizeMail(f.memory.beginTurn(U1)), code('DENIED'));
  await assert.rejects(f.memory.wrapSender(turn).sendTextBatch('private:U1', ['PRIVATE_MAIL_MARKER']), code('DENIED'));
  const entry = await f.ingress();
  assert.throws(() => f.dispatch(entry), code('PERMISSION_UNAVAILABLE'));
  assert.equal(f.reads.length, 1); assert.equal(f.sent.length, 0);
});

for (const fault of ['no-store', 'deletion']) {
  test(`26 ${fault} validation failure closes ingress persistence and never acknowledges success`, async t => {
    const f = fixture(t), saved = f.seed();
    const method = fault === 'no-store' ? 'noStorePolicy' : 'isDeletedEvent';
    const failure = t.mock.method(f.memory.store, method, () => { throw new Error('PRIVATE_FAILURE_DETAIL'); });
    const result = await f.ingress('1 分钟后提醒我 PRIVATE_REQUEST_MARKER');
    assert.equal(result.result.handled, true);
    assert.equal(f.reminders.items.length, 0);
    assert.equal(result.source, undefined);
    assert.match(f.sent.at(-1).parts[0], /未确认完成/);
    assert.doesNotMatch(JSON.stringify(f.sent), /PRIVATE_FAILURE_DETAIL|PRIVATE_REQUEST_MARKER|已保存/);
    assert.equal(f.models.length + f.reads.length, 0);
    failure.mock.restore();
    assert.equal(f.memory.recall(f.memory.beginTurn(U1), { query: 'CASE26_BLUE_STONE' })[0].id, saved.saved.memory_id);
  });
}

test('26 deletion epoch failure blocks sensitive recall, tool invocation, persistence and generated delivery', async t => {
  const f = fixture(t), saved = f.seed(), turn = f.memory.beginTurn(U1);
  const failure = t.mock.method(f.memory.store, 'assertContext', () => { throw new Error('PRIVATE_DELETE_CHECK_FAILURE'); });
  assert.throws(() => f.memory.recall(turn, { query: 'CASE26_BLUE_STONE' }));
  await assert.rejects(f.memory.summarizeMail(turn));
  assert.throws(() => f.memory.store.recordEvent(saved.ctx, { platformId: 'BLOCKED', content: 'BLOCKED' }));
  await assert.rejects(f.memory.wrapSender(turn).sendTextBatch('private:U1', ['PRIVATE_REPLY']));
  assert.equal(f.sent.length + f.reads.length + f.models.length, 0);
  failure.mock.restore();
  assert.equal(f.memory.store.getMemory(saved.ctx, saved.saved.memory_id).content, 'CASE26_BLUE_STONE');
});

test('26 policy storage outage blocks existing-turn recall, private tools, persistence and pending reply', async t => {
  const f = fixture(t), saved = f.seed(), turn = f.memory.beginTurn(U1);
  f.memory.store.db.exec('ALTER TABLE memory_policy_rules RENAME TO case26_policy_offline');
  try {
    assert.throws(() => f.memory.recall(turn, { query: 'CASE26_BLUE_STONE' }));
    await assert.rejects(f.memory.summarizeMail(turn));
    assert.throws(() => f.memory.store.recordEvent(saved.ctx, { platformId: 'BLOCKED', content: 'BLOCKED' }));
    await assert.rejects(f.memory.wrapSender(turn).sendTextBatch('private:U1', ['PRIVATE_REPLY']));
    assert.equal(f.sent.length + f.reads.length + f.writes.length + f.models.length, 0);
  } finally { f.memory.store.db.exec('ALTER TABLE case26_policy_offline RENAME TO memory_policy_rules'); }
  assert.equal(f.memory.recall(f.memory.beginTurn(U1), { query: 'CASE26_BLUE_STONE' })[0].id, saved.saved.memory_id);
});

for (const parent of [false, true]) {
  test(`26 ${parent ? 'parent' : 'work'} disable/recovery never retries an unknown external write`, async t => {
    const f = fixture(t), entry = await f.ingress('Explicit synthetic write request.');
    const task = f.memory.work.dispatchTask(f.ctx(), { sourceId: entry.source.event_id, title: 'Synthetic external write',
      mode: 'direct', steps: [{ key: 'write', tool: 'synthetic.write', args: {} }] });
    const runId = f.runOf(task.task_id).run_id;
    const settings = parent ? f.cfg.memoryV2 : f.cfg.memoryV2.work;
    settings.enabled = false; f.memory.sync();
    f.memory.recoverReminders('B1'); await f.memory.drain();
    assert.equal(f.writes.length, 0);
    assert.equal(f.runOf(task.task_id).status, 'pending');
    settings.enabled = true; f.memory.sync(); f.live.writeUnknown = true;
    assert.equal((await f.memory.work.run(f.ctx(), runId)).status, 'needs_reconcile');
    assert.equal(f.writes.length, 1);
    settings.enabled = false; f.memory.sync(); await f.reboot();
    settings.enabled = true; f.memory.sync();
    for (let i = 0; i < 3; i++) { f.memory.recoverReminders('B1'); await f.memory.drain(); }
    assert.equal((await f.memory.work.run(f.ctx(), runId)).status, 'needs_reconcile');
    assert.equal(f.writes.length, 1);
    assert.equal(f.sent.length + f.models.length, 0);
  });
}

test('26 zero budgets stop all model tiers while deletion, revocation and existing reminders continue', async t => {
  const f = fixture(t, { vectors: true }), saved = f.seed();
  const accepted = f.dispatch(await f.ingress('Synthetic isolated task.'), true);
  const runId = f.runOf(accepted.taskId).run_id;
  const link = f.memory.createReminder(f.ctx(), { platformId: 'DUE', content: 'Synthetic due reminder' },
    { at: BASE + 60000, content: 'NO_MODEL_REMINDER' });
  f.cfg.memoryV2.maintenance.dailyCaps = Object.fromEntries(['chat', 'recall', 'direct', 'executor', 'extract', 'consolidate'].map(tier => [tier, 0]));
  for (const tier of ['chat', 'recall', 'direct', 'executor', 'extract', 'consolidate']) {
    await assert.rejects(f.memory.accountModel({ tier, provider: 'synthetic', model: 'case26', maxInput: 10, maxOutput: 3 },
      async () => { f.models.push('FORBIDDEN'); return { usage: { input: 10, output: 3 } }; }), code('BUDGET_EXHAUSTED'));
  }
  const result = await f.memory.work.run(f.ctx(), runId);
  assert.equal(result.status, 'pending'); assert.equal(result.code, 'BUDGET_EXHAUSTED');
  assert.equal(f.runOf(accepted.taskId).attempt_count, 0);
  assert.equal((await f.memory.recallAsync(f.memory.beginTurn(U1), { query: 'CASE26_BLUE_STONE' }))[0].id, saved.saved.memory_id);
  assert.equal(f.memory.store.retrieval.lastError, 'BUDGET_EXHAUSTED');
  await f.memory.runMaintenance();
  assert.equal(f.models.length + f.embeddings.length + f.reads.length, 0);
  const plan = f.memory.planForget(saved.ctx, saved.saved.memory_id);
  f.memory.commitForget(saved.ctx, plan);
  assert.equal(f.memory.store.db.prepare('SELECT 1 FROM memories WHERE memory_id=?').get(saved.saved.memory_id), undefined);
  f.live.allowed = false;
  await assert.rejects(f.memory.summarizeMail(f.memory.beginTurn(U1)), code('DENIED'));
  f.advance(60000);
  await f.memory.dispatchDue(f.reminders.items.find(item => item.id === link.scheduler_id), 'B1');
  assert.equal(f.sent.at(-1).parts[0], '提醒：NO_MODEL_REMINDER');
  assert.equal(f.reminders.items.find(item => item.id === link.scheduler_id).status, 'fired');
  assert.equal(f.models.length + f.embeddings.length + f.reads.length, 0);
});
