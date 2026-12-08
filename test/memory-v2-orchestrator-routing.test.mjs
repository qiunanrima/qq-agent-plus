import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';

// Exercise the real host, memory database, tool executor and LLM router. Only
// CLI transports and HTTP are replaced; no executable or model is contacted.
const tempBase = process.platform === 'win32' && process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir();
fs.mkdirSync(tempBase, { recursive: true });
const root = fs.mkdtempSync(path.join(tempBase, 'qq-memory-orchestrator-routing-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

const transportKey = 'qq-test-memory-orchestrator-transports';
const cliModules = new Map([
  [new URL('../src/antigravity-cli/index.js', import.meta.url).href, ['agy', 'antigravityCompletion']],
  [new URL('../src/codex-cli/index.js', import.meta.url).href, ['codex', 'codexCompletion']]
]);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    const cli = cliModules.get(resolved.url);
    if (!cli) return resolved;
    const [backend, exported] = cli;
    const source = `export async function ${exported}(args) {
      return globalThis[Symbol.for('${transportKey}')].${backend}(args);
    }`;
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  }
});
let MemoryV2, ChatStore, Orchestrator, SessionRegistry, DEFAULT_CONFIG, setRuntimeConfig;
try {
  ({ MemoryV2 } = await import('../src/memory-v2/index.js'));
  ({ Orchestrator } = await import('../src/core/orchestrator.js'));
  ({ ChatStore } = await import('../src/core/store.js'));
  ({ SessionRegistry } = await import('../src/core/sessions.js'));
  ({ DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js'));
} finally { hooks.deregister(); }

const identity = { botId: '88888', kind: 'private', peerId: '10001', actorId: '10001' };
const chatKey = 'private:10001';
const names = tools => (tools || []).map(tool => tool.function.name);
const call = (name, args = {}) => ({ id: `synthetic-${name}`, type: 'function',
  function: { name, arguments: JSON.stringify(args) } });
const usage = { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 };
let serial = 0;

function fixture(t, { backend = 'agy', automaticEnabled = false, evolution = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(root, 'case-'));
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime.mode = 'active'; cfg.runtime.paused = false;
  cfg.allow.private = [identity.peerId];
  Object.assign(cfg.api, { provider: '', baseUrl: 'https://primary.invalid/v1',
    apiKey: 'synthetic-key', model: 'synthetic-primary', thinking: 'on',
    extraBody: { store: true, prompt_cache_key: 'must-be-removed' } });
  cfg.api.fallback = { enabled: true, baseUrl: 'https://backup.invalid/v1', model: 'synthetic-backup' };
  cfg.antigravityCli = { ...cfg.antigravityCli, enabled: backend === 'agy', workspace: dataDir, model: 'synthetic-agy', transport: 'mcp' };
  cfg.codexCli = { ...cfg.codexCli, enabled: backend === 'codex', workspace: dataDir, model: 'synthetic-codex' };
  cfg.modelFallback = { enabled: false, graduated: false, order: [backend, backend === 'agy' ? 'codex' : 'agy', 'api'] };
  cfg.memoryV2 = { enabled: true, graduated: false, retrieval: { automaticEnabled, vectorsEnabled: false },
    evolution: { enabled: evolution, maxContextChars: 800 } };
  for (const key of ['sticker', 'pacing', 'humanize', 'proactive', 'plugins', 'groupGame']) cfg[key].enabled = false;
  cfg.conversation.replyGuardEnabled = false;
  cfg.conversation.mode = 'lifecycle';
  cfg.send.typingIndicator = false;
  setRuntimeConfig(cfg);

  let now = Date.now(), runner;
  const administrator = Object.freeze({ session: 'synthetic-administrator' });
  const sent = [], http = [], cli = [];
  const completeHostRun = async args => {
    assert.equal(args.mcpRun.runId, runner.activeRuns.get(chatKey),
      'Normal CLI completion must receive the actual Orchestrator host run');
    for (const [name, argsValue] of [['send_message', { messages: ['CLI 合成回复'] }],
      ['finish', { summary: 'Synthetic CLI completion' }]]) {
      const result = await args.mcpRun.execute(name, argsValue, args.signal);
      assert.equal(Boolean(result.isError), false, `${name}: ${result.content}`);
    }
    return { message: { role: 'assistant', content: 'Synthetic CLI completion' }, model: `synthetic-${backend}`,
      backend, usage, toolsExecutedViaMcp: true };
  };
  let cliHandler = completeHostRun;
  globalThis[Symbol.for(transportKey)] = Object.fromEntries(['agy', 'codex'].map(backend => [backend, async args => {
    cli.push({ backend, tools: structuredClone(args.tools), messages: structuredClone(args.messages),
      runId: args.mcpRun?.runId });
    return cliHandler(args);
  }]));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    http.push({ url: String(url), body: options?.body });
    assert.fail('The selected CLI must handle this request without any HTTP transport');
  });
  const sender = { async sendTextBatch(key, parts, options = {}) {
    options.beforeSend?.();
    const delivered = parts.map(text => ({ text, at: Date.now(), messageId: `OUT-${++serial}` }));
    sent.push({ chatKey: key, parts, privateContext: options.privateContext });
    return { sent: delivered, failed: [] };
  } };
  const memory = new MemoryV2({ dataDir, config: () => cfg, sender, now: () => now,
    temporaryReply: args => runner.temporaryReply(args),
    authorizeConsole: request => request === administrator ? 'synthetic-administrator' : null });
  memory.sync();
  const store = new ChatStore(0, { dataDir: path.join(dataDir, 'chat') });
  const sessions = new SessionRegistry();
  runner = new Orchestrator({ store, sessions, memoryV2: memory, sender, stickers: {},
    onebot: { selfId: identity.botId, selfNickname: 'Synthetic bot' } });
  t.after(async () => {
    await runner.abortAll(); memory.stop(); await memory.drain();
    await sessions.drain(); memory.close(); store.close();
    delete globalThis[Symbol.for(transportKey)];
    setRuntimeConfig(structuredClone(DEFAULT_CONFIG));
  });
  const ingress = async (content, { append = true } = {}) => {
    const platformId = `IN-${++serial}`;
    const result = await memory.handleIngress({ ...identity, platformId, content, occurredAt: now });
    if (append && !result?.handled) store.appendIncoming(chatKey, {
      mid: platformId, text: content, senderId: identity.actorId, senderName: 'Synthetic actor' });
    return { result, platformId };
  };
  const seed = content => {
    const ctx = memory.context(identity);
    const source = memory.store.recordEvent(ctx, { platformId: `SEED-${++serial}`, content, occurredAt: now });
    return memory.store.reviseMemory(ctx, { sourceId: source.event_id, content });
  };
  const wake = async text => {
    const previous = new Set(sessions.index.map(item => item.id));
    await ingress(text); await runner.wake(chatKey);
    const entry = sessions.index.find(item => !previous.has(item.id));
    assert.ok(entry, 'A real Orchestrator session must complete');
    return sessions.get(entry.id);
  };
  return { cfg, memory, store, sessions, runner, sent, http, cli, ingress, seed, wake, administrator, completeHostRun,
    cliRespond: handler => { cliHandler = handler; },
    advance: ms => { now += ms; }, apply: () => setRuntimeConfig(cfg) };
}

function assertCliRoute(f, session, backend, rounds = 1) {
  assert.equal(session.error, null);
  assert.equal(session.vendor, backend === 'agy' ? 'Antigravity CLI' : 'Codex CLI');
  assert.equal(session.model, `synthetic-${backend}`);
  assert.deepEqual(f.cli.map(item => item.backend), Array(rounds).fill(backend));
  assert.equal(f.http.length, 0);
  assert.equal(globalThis.fetch.mock.callCount(), 0, 'No API transport may be contacted');
  assert.ok(f.cli.every(item => item.runId === session.id));
  assert.deepEqual(f.sent.map(item => item.parts), [['CLI 合成回复']]);
}

function assertRecalled(result, saved) {
  assert.equal(Boolean(result.isError), false, String(result.content));
  const recalled = JSON.parse(result.content).memories;
  assert.equal(recalled.length, 1);
  assert.equal(recalled[0].id, saved.memory_id);
  assert.equal(recalled[0].content, '海边捡到蓝石头 SYNTHETIC_RECALL_RESULT');
}

// These are real host runs. The separate temporaryReply tests below exercise
// the LLM adapter's isolated text completion without granting a real send capability.
for (const backend of ['agy', 'codex']) {
  test(`${backend}: enabled MemoryV2 keeps ordinary chat and its memory catalog on the selected CLI`, async t => {
    const f = fixture(t, { backend });
    const memoryNames = f.memory.toolDefs(f.memory.beginTurn(identity)).map(tool => tool.name);
    assert.ok(memoryNames.includes('recall_memory'));
    f.cliRespond(async args => {
      const available = new Set(names(args.tools));
      assert.ok(available.has('recall_memory'));
      assert.equal(available.has('summarize_mail'), false);
      const discovery = args.tools.find(tool => tool.function.name === 'discover_tools');
      for (const group of discovery.function.parameters.properties.group.enum) {
        const result = await args.mcpRun.execute('discover_tools', { group }, args.signal);
        assert.equal(Boolean(result.isError), false);
        for (const tool of JSON.parse(result.content).tools) available.add(tool.name);
      }
      for (const name of memoryNames) assert.ok(available.has(name), name);
      return f.completeHostRun(args);
    });
    const session = await f.wake('普通合成聊天');
    assertCliRoute(f, session, backend);
    assert.notEqual(session.privateContext, true);
    assert.equal(f.memory.store.db.prepare("SELECT count(*) AS n FROM raw_events WHERE kind='user'").get().n, 1);
  });

  test(`${backend}: automatic association injects real memory into the selected CLI`, async t => {
    const f = fixture(t, { backend, automaticEnabled: true });
    const saved = f.seed('星河灯塔是在雨夜一起修好的蓝色灯');
    const session = await f.wake('星河灯塔');
    assertCliRoute(f, session, backend);
    assert.equal(session.privateContext, true);
    assert.match(JSON.stringify(f.cli[0].messages), /星河灯塔是在雨夜一起修好的蓝色灯/u);
    assert.equal(f.sent[0].privateContext, true);
    assert.ok(f.memory.store.db.prepare("SELECT 1 FROM memory_association_events WHERE memory_id=? AND stage='injected'")
      .get(saved.memory_id));
  });

  test(`${backend}: mature growth from verified ingress is injected into the selected CLI`, async t => {
    const f = fixture(t, { backend, evolution: true });
    const ctx = f.memory.context(identity);
    const operate = (action, input) => f.memory.evolution.operate(f.administrator, ctx, action, input);
    const baseline = operate('defineBaseline', { name: 'synthetic-baseline', text: 'Administrator owned core.', tendencies: { patience: 0 } });
    let growth;
    for (let i = 0; i < 3; i++) {
      if (i) f.advance(7 * 86400000);
      const { platformId } = await f.ingress('Independent synthetic drawing practice.', { append: false });
      const source = f.memory.store.db.prepare('SELECT event_id FROM raw_events WHERE platform_id=?').get(platformId);
      growth = operate('recordGrowth', { ...(growth ? { familyId: growth.familyId }
        : { name: 'drawing', domain: 'knowledge', baselineId: baseline.id }),
      behavior: 'SYNTHETIC_GROWTH: compare large shapes before detail.',
      source: { type: 'event', id: source.event_id }, expectedVersion: growth?.version || 0 });
    }
    assert.equal(growth.status, 'active');
    const session = await f.wake('请继续普通合成聊天');
    assertCliRoute(f, session, backend);
    assert.equal(session.privateContext, true);
    assert.match(JSON.stringify(f.cli[0].messages), /SYNTHETIC_GROWTH/);
    assert.equal(f.sent[0].privateContext, true);
  });

  test(`${backend}: real CLI MCP recall executes the MemoryV2 tool and permits a private reply`, async t => {
    const f = fixture(t, { backend });
    const saved = f.seed('海边捡到蓝石头 SYNTHETIC_RECALL_RESULT');
    let recalled = false;
    f.cliRespond(async args => {
      assert.ok(names(args.tools).includes('recall_memory'));
      assert.equal(names(args.tools).includes('summarize_mail'), false);
      const catalog = await args.mcpRun.execute('discover_tools', { group: 'office' }, args.signal);
      assert.ok(JSON.parse(catalog.content).tools.some(tool => tool.name === 'summarize_mail'));
      const result = await args.mcpRun.execute('recall_memory', { query: '蓝石头' }, args.signal);
      assertRecalled(result, saved);
      recalled = true;
      return f.completeHostRun(args);
    });
    const session = await f.wake('请按线索回忆合成经历');
    assertCliRoute(f, session, backend);
    assert.equal(recalled, true);
    assert.equal(session.privateContext, true);
    assert.equal(f.sent[0].privateContext, true);
  });

  test(`${backend}: real recall tool proposal keeps the following private round on the selected CLI`, async t => {
    const f = fixture(t, { backend });
    f.cfg.modelFallback.enabled = true; f.apply();
    const saved = f.seed('海边捡到蓝石头 SYNTHETIC_RECALL_RESULT');
    f.cliRespond(async args => {
      assert.ok(names(args.tools).includes('recall_memory'));
      if (f.cli.length === 1) return { message: { role: 'assistant', content: null,
        tool_calls: [call('recall_memory', { query: '蓝石头' })] }, backend, model: `synthetic-${backend}`, usage };
      const result = args.messages.find(message => message.role === 'tool' && message.name === 'recall_memory');
      assert.ok(result, 'The real host must feed the recall result into the next CLI round');
      assertRecalled(result, saved);
      return f.completeHostRun(args);
    });
    const session = await f.wake('请按线索回忆合成经历');
    assertCliRoute(f, session, backend, 2);
    assert.equal(session.privateContext, true);
    assert.equal(session.rounds, 2);
    assert.equal(f.sent[0].privateContext, true);
  });

  for (const missingApi of [false, true]) {
    test(`${backend}: temporary and no-store ingress capture CLI text without history or durable content${missingApi ? ', even without a primary API' : ''}`, async t => {
      const f = fixture(t, { backend });
      if (missingApi) {
        Object.assign(f.cfg.api, { baseUrl: '', model: '' });
        f.cfg.modelFallback.enabled = true; f.apply();
      }
      const sessionCount = f.sessions.index.length;
      f.cliRespond(async args => {
        assert.ok(args.mcpRun?.execute, 'The LLM adapter must supply a text-only local run');
        assert.equal(f.runner.activeRuns.size, 0, 'Temporary input must not create a host run');
        assert.deepEqual(names(args.tools), []);
        assert.ok(args.messages.every(message => message.role === 'system' || message.role === 'user'));
        assert.equal(args.messages.filter(message => message.role === 'user').length, 1);
        const sentBefore = f.sent.length;
        await assert.rejects(async () => args.mcpRun.execute('send_message',
          { messages: ['UNAUTHORIZED_TEMPORARY_SEND'] }, args.signal));
        await assert.rejects(async () => args.mcpRun.execute('finish', { summary: 'Temporary completion' }, args.signal));
        assert.equal(f.sent.length, sentBefore, 'Text capture must never invoke the real sender');
        return { message: { role: 'assistant', content: 'TEMPORARY_SYNTHETIC_OUTPUT' },
          backend, model: `synthetic-${backend}`, usage, toolsExecutedViaMcp: false };
      });
      const first = await f.ingress('这条不要记：TEMPORARY_SYNTHETIC_INPUT');
      assert.deepEqual(first.result, { handled: true });
      f.memory.store.setNoStore(f.memory.context(identity));
      const second = await f.ingress('NOSTORE_SYNTHETIC_INPUT');
      assert.deepEqual(second.result, { handled: true });
      assert.deepEqual(f.cli.map(item => item.backend), [backend, backend]);
      assert.equal(f.http.length, 0);
      assert.equal(globalThis.fetch.mock.callCount(), 0);
      assert.match(JSON.stringify(f.cli[0].messages), /TEMPORARY_SYNTHETIC_INPUT/);
      assert.doesNotMatch(JSON.stringify(f.cli[0].messages), /NOSTORE_SYNTHETIC_INPUT/);
      assert.match(JSON.stringify(f.cli[1].messages), /NOSTORE_SYNTHETIC_INPUT/);
      assert.doesNotMatch(JSON.stringify(f.cli[1].messages), /TEMPORARY_SYNTHETIC_INPUT/);
      assert.equal(f.sent.length, 2, 'MemoryV2 must send each captured reply exactly once');
      assert.ok(f.sent.every(item => item.privateContext === true && item.parts[0] === 'TEMPORARY_SYNTHETIC_OUTPUT'));
      assert.equal(f.store.recent(chatKey, { limit: 20 }).length, 0);
      assert.equal(f.sessions.index.length, sessionCount);
      for (const table of ['raw_events', 'memories', 'ingress_receipts', 'topic_slots', 'async_jobs']) {
        assert.equal(f.memory.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, table);
      }
      await f.sessions.drain();
      for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const file = path.join(entry.parentPath, entry.name);
        const bytes = fs.readFileSync(file);
        for (const marker of ['TEMPORARY_SYNTHETIC_INPUT', 'TEMPORARY_SYNTHETIC_OUTPUT', 'NOSTORE_SYNTHETIC_INPUT',
          'UNAUTHORIZED_TEMPORARY_SEND']) {
          assert.equal(bytes.includes(Buffer.from(marker)), false, `${marker} must not be persisted in ${file}`);
        }
      }
    });
  }

  test(`${backend}: private automatic association completes without any primary API configuration`, async t => {
    const f = fixture(t, { backend, automaticEnabled: true });
    f.seed('星河灯塔是在雨夜一起修好的蓝色灯 NO_API_PRIVATE_MEMORY');
    Object.assign(f.cfg.api, { baseUrl: '', model: '' });
    f.cfg.modelFallback.enabled = true; f.apply();
    const session = await f.wake('星河灯塔');
    assertCliRoute(f, session, backend);
    assert.equal(session.privateContext, true);
    assert.match(JSON.stringify(f.cli[0].messages), /NO_API_PRIVATE_MEMORY/);
    assert.equal(f.sent[0].privateContext, true);
  });

  test(`${backend}: sensitive CLI failure preserves only a safe diagnostic in archived sessions and incidents`, async t => {
    const f = fixture(t, { backend, automaticEnabled: true });
    f.seed('星河灯塔是在雨夜一起修好的蓝色灯 PRIVATE_DIAGNOSTIC_MEMORY');
    const incidents = [];
    f.runner.getIncidentPilot = () => ({ active: false, capture: (error, context) => {
      incidents.push({ message: error.message, stack: error.stack, context });
    } });
    f.cliRespond(async args => {
      assert.match(JSON.stringify(args.messages), /PRIVATE_DIAGNOSTIC_MEMORY/);
      throw Object.assign(new Error('PRIVATE_CLI_ERROR_SECRET 星河灯塔 PRIVATE_DIAGNOSTIC_MEMORY'),
        { code: backend === 'agy' ? 'ANTIGRAVITY_NO_RETRY' : 'CODEX_NO_RETRY' });
    });
    const session = await f.wake('星河灯塔');
    assert.equal(session.privateContext, true);
    assert.equal(session.status, 'error');
    assert.equal(session.error, 'PRIVATE_CONTEXT_ERROR');
    assert.deepEqual(f.cli.map(item => item.backend), [backend]);
    assert.equal(f.http.length, 0);
    assert.equal(globalThis.fetch.mock.callCount(), 0);
    assert.equal(f.sent.length, 0);
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0].message, 'PRIVATE_CONTEXT_ERROR');
    assert.equal(incidents[0].context.source, 'orchestrator');
    await f.sessions.drain();
    const archived = JSON.parse(fs.readFileSync(path.join(root, 'sessions', `${session.id}.json`), 'utf8'));
    assert.equal(archived.error, 'PRIVATE_CONTEXT_ERROR');
    assert.doesNotMatch(JSON.stringify({ session, archived, incidents }),
      /PRIVATE_DIAGNOSTIC_MEMORY|星河灯塔|PRIVATE_CLI_ERROR_SECRET/u,
      'Session and incident records must omit sensitive context and the original CLI error');
  });
}
