// Synthetic MCP transports and SQLite state only; no third-party service/model/network listener.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-mcp-outcome-'));
process.env.QQ_AGENT_DATA_DIR = root;
const { ChatStore } = await import('../src/core/store.js');
const { EffectLedger } = await import('../src/core/effects.js');
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { McpManager } = await import('../src/mcp/manager.js');
const { McpRequestError, McpStdioClient } = await import('../src/mcp/client.js');
const { MCP_EFFECT_KIND, mcpToolSafety, snapshotMcpCall } = await import('../src/mcp/call-safety.js');
const fixture = fileURLToPath(new URL('./fixtures/fake-mcp-server.mjs', import.meta.url));
const result = () => ({ content: [{ type: 'text', text: 'synthetic success' }] });
const quiet = { info() {}, warn() {} };
after(() => fs.rmSync(root, { recursive: true, force: true }));

function database() {
  const dataDir = fs.mkdtempSync(path.join(root, 'state-'));
  const store = new ChatStore(0, { dataDir });
  return { dataDir, store, effects: new EffectLedger(store.db) };
}

async function managerFor({ effects = null, annotations, callTool = async () => result(), client, mounting = 'direct', server = 'synthetic' } = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.server.token = 'synthetic-console-token';
  const config = { id: server, command: 'synthetic-no-spawn', toolMounting: mounting, maxCallsPerMinute: 100 };
  cfg.mcp = { enabled: true, servers: [config] };
  setRuntimeConfig(cfg);
  const tools = [{ name: 'write', annotations, inputSchema: { type: 'object' } }];
  const transport = client || { running: true, ready: true, callTool, stop() {} };
  const manager = new McpManager({ effects, log: quiet });
  manager.clients.set(server, { client: transport, config, hasConsoleToken: true, tools, calls: [] });
  await manager.start(); // Retains the matching synthetic transport and builds real definitions.
  const def = manager.toolDefsFor()[0];
  return {
    manager, cfg,
    execute: (args = {}, ctx = {}) => def.execute(ctx, mounting === 'meta' ? { server, tool: 'write', arguments: args } : args)
  };
}

function fakeTransport(write = () => {}) {
  const client = new McpStdioClient({ id: 'synthetic', command: 'unused', log: quiet });
  client.timeoutMs = 10;
  client.ready = true;
  client.proc = { stdin: { writable: true, write }, killed: false, exitCode: null, kill() {} };
  return client;
}

test('readOnlyHint is explicit; idempotent and missing hints remain external writes', () => {
  assert.equal(mcpToolSafety({ annotations: { readOnlyHint: true } }), 'read-only');
  assert.equal(mcpToolSafety({ annotations: { idempotentHint: true } }), 'idempotent-write');
  assert.equal(mcpToolSafety({ annotations: { readOnlyHint: 'true', destructiveHint: false } }), 'write');
  assert.equal(mcpToolSafety({}), 'write');
});

test('call fingerprint ignores object key order, preserves array order and scopes native server/tool names', () => {
  const a = snapshotMcpCall('a/b', 'x/y', { z: [{ b: 2, a: 1 }], a: 'secret' });
  assert.equal(a.key, snapshotMcpCall('a/b', 'x/y', { a: 'secret', z: [{ a: 1, b: 2 }] }).key);
  assert.notEqual(a.key, snapshotMcpCall('a_b', 'x/y', a.args).key);
  assert.notEqual(a.key, snapshotMcpCall('a/b', 'x_y', a.args).key);
  assert.notEqual(snapshotMcpCall('s', 't', { x: [1, 2] }).key, snapshotMcpCall('s', 't', { x: [2, 1] }).key);
});

test('client distinguishes pre-submit abort/unavailable from post-submit abort/partial write/stop', async () => {
  const before = new AbortController();
  before.abort();
  let writes = 0;
  const client = fakeTransport(() => { writes++; });
  await assert.rejects(client.callTool('write', {}, { signal: before.signal }), { outcome: 'not-sent' });
  assert.equal(writes, 0);
  client.proc.stdin.writable = false;
  await assert.rejects(client.callTool('write'), { outcome: 'not-sent' });
  client.proc.stdin.writable = true;
  const after = new AbortController();
  const pending = client.callTool('write', {}, { signal: after.signal });
  after.abort();
  await assert.rejects(pending, { outcome: 'unknown', code: 'E_MCP_OUTCOME_UNKNOWN' });
  const stopped = client.callTool('write');
  client.stop();
  await assert.rejects(stopped, { outcome: 'unknown' });
  assert.equal(client.pending.size, 0);
  const partial = fakeTransport(() => { throw new Error('synthetic partial write'); });
  await assert.rejects(partial.callTool('write'), { outcome: 'unknown' });
  assert.equal(partial.pending.size, 0);
});

test('timeout after submission is unknown and leaves no pending request', async () => {
  const client = fakeTransport();
  // Keep a referenced handle alive because production request timers intentionally unref().
  const [error] = await Promise.all([
    client.callTool('write').catch(error => error),
    new Promise(resolve => setTimeout(resolve, 25))
  ]);
  assert.equal(error.outcome, 'unknown');
  assert.equal(error.code, 'E_MCP_OUTCOME_UNKNOWN');
  assert.match(error.message, /超时/);
  assert.equal(client.pending.size, 0);
  client.stop();
});

test('JSON-RPC validation rejection is definite; ordinary server error remains unknown', async () => {
  for (const [code, outcome] of [[-32602, 'rejected'], [-32000, 'unknown'], [-32603, 'unknown']]) {
    const client = new McpStdioClient({ id: 'fake', command: process.execPath, args: [fixture],
      env: { MCP_FAKE_RPC_ERROR_CODE: String(code) }, log: quiet });
    try {
      await client.start();
      await assert.rejects(client.callTool('echo', {}), error => error.outcome === outcome && error.rpcCode === code);
    } finally { client.stop(); }
  }
});

test('missing/broken durable ledger fails closed for all non-read-only hints; readonly can repeat', async () => {
  for (const annotations of [undefined, { destructiveHint: false }, { idempotentHint: true }]) {
    let calls = 0;
    const { execute, manager } = await managerFor({ annotations, callTool: async () => { calls++; return result(); } });
    const response = await execute();
    assert.equal(response.outcome, 'not-sent');
    assert.match(response.content, /持久副作用账本/);
    assert.equal(calls, 0);
    manager.stop();
  }
  let calls = 0;
  const { execute, manager } = await managerFor({ annotations: { readOnlyHint: true }, callTool: async () => { calls++; return result(); } });
  assert.equal((await execute()).isError, false);
  assert.equal((await execute()).isError, false);
  assert.equal(calls, 2);
  manager.stop();
  const broken = await managerFor({ effects: { get() { throw new Error('synthetic DB failure'); } }, callTool: async () => { calls++; } });
  assert.equal((await broken.execute()).outcome, 'not-sent');
  assert.equal(calls, 2);
  broken.manager.stop();
});

test('submitted timeout persists unknown before response, and canonical duplicate is blocked after DB reopen', async () => {
  const { dataDir, store, effects } = database();
  let writes = 0;
  const client = fakeTransport(() => { writes++; });
  const first = await managerFor({ effects, client });
  const args = { b: 2, a: { secret: 'credential-must-not-be-persisted' } };
  const [response] = await Promise.all([first.execute(args, { session: { leaseId: 'run-before-restart' } }), new Promise(resolve => setTimeout(resolve, 25))]);
  assert.equal(response.outcome, 'unknown');
  assert.equal(response.retryable, false);
  assert.match(response.content, /effects resolve/);
  assert.equal(effects.list({ state: 'unknown' })[0].id, response.effectId);
  assert.ok(!JSON.stringify(effects.list({ state: 'unknown' })).includes(args.a.secret));
  first.manager.stop();
  store.close();
  const reopened = new ChatStore(0, { dataDir });
  try {
    const second = await managerFor({ effects: new EffectLedger(reopened.db), callTool: async () => { writes++; return result(); }, mounting: 'meta' });
    const blocked = await second.execute({ a: args.a, b: 2 }, { session: { leaseId: 'new-run-after-restart' } });
    assert.equal(blocked.outcome, 'unknown');
    assert.equal(blocked.effectId, response.effectId);
    assert.equal(writes, 1);
    second.manager.stop();
  } finally { reopened.close(); }
});

test('idempotent hint never automatically replays unknown writes; changing hints cannot bypass a guard', async () => {
  const { store, effects } = database();
  let calls = 0;
  try {
    const first = await managerFor({ effects, annotations: { idempotentHint: true }, callTool: async () => { calls++; throw new Error('synthetic transport loss'); } });
    const unknown = await first.execute({ n: 1 });
    assert.equal(unknown.outcome, 'unknown');
    assert.equal((await first.execute({ n: 1 })).outcome, 'unknown');
    assert.equal(effects.list()[0].detail.safety, 'idempotent-write');
    first.manager.stop();
    const changed = await managerFor({ effects, annotations: { readOnlyHint: true }, callTool: async () => { calls++; return result(); } });
    assert.equal((await changed.execute({ n: 1 })).outcome, 'unknown');
    assert.equal(calls, 1);
    changed.manager.stop();
  } finally { store.close(); }
});

test('in-flight duplicate never submits; crash-left planned becomes unknown on ledger recovery', async () => {
  const { dataDir, store, effects } = database();
  const call = snapshotMcpCall('synthetic', 'write', { n: 2 });
  const planned = effects.begin({ kind: MCP_EFFECT_KIND, idemKey: call.key });
  let calls = 0;
  const first = await managerFor({ effects, callTool: async () => { calls++; } });
  assert.equal((await first.execute({ n: 2 })).outcome, 'in-flight');
  first.manager.stop();
  store.close();
  const reopened = new ChatStore(0, { dataDir });
  try {
    const recovered = new EffectLedger(reopened.db, { now: () => Date.now() + 1 });
    assert.equal(recovered.get(MCP_EFFECT_KIND, call.key).state, 'unknown');
    const next = await managerFor({ effects: recovered, callTool: async () => { calls++; } });
    assert.equal((await next.execute({ n: 2 })).effectId, planned.id);
    assert.equal(calls, 0);
    next.manager.stop();
  } finally { reopened.close(); }
});

test('definite rejection and pre-submit cancellation permit a later requested attempt; post-submit cancellation quarantines', async () => {
  const { store, effects } = database();
  let calls = 0;
  try {
    const rejection = await managerFor({ effects, callTool: async () => {
      calls++;
      if (calls === 1) throw new McpRequestError('synthetic invalid arguments', { outcome: 'rejected' });
      return result();
    } });
    const rejected = await rejection.execute({ n: 1 });
    assert.equal(rejected.outcome, 'rejected');
    assert.equal(effects.list()[0].state, 'failed');
    assert.equal((await rejection.execute({ n: 1 })).isError, false);
    assert.equal(calls, 2);
    rejection.manager.stop();
    const abort = new AbortController();
    let abortWrites = 0;
    const client = fakeTransport(() => { abortWrites++; abort.abort(); });
    const cancellation = await managerFor({ effects, client });
    const before = new AbortController();
    before.abort();
    assert.equal((await cancellation.execute({ n: 2 }, { signal: before.signal })).outcome, 'not-sent');
    assert.equal(abortWrites, 0);
    const cancelled = await cancellation.execute({ n: 2 }, { signal: abort.signal });
    assert.equal(cancelled.outcome, 'unknown');
    assert.equal((await cancellation.execute({ n: 2 })).effectId, cancelled.effectId);
    assert.equal(abortWrites, 1);
    cancellation.manager.stop();
  } finally { store.close(); }
});

test('ordinary tool isError does not prove no side effect; manual resolve never replays by itself', async () => {
  for (const resolved of ['failed', 'sent']) {
    const { store, effects } = database();
    let calls = 0;
    try {
      const h = await managerFor({ effects, callTool: async () => { calls++; return calls === 1 ? { ...result(), isError: true } : result(); } });
      const unknown = await h.execute({ n: 1 });
      assert.equal(unknown.outcome, 'unknown');
      assert.equal((await h.execute({ n: 1 })).outcome, 'unknown');
      assert.equal(effects.resolve(unknown.effectId, resolved, { reason: 'synthetic operator verification' }), true);
      assert.equal(calls, 1, 'resolve must not execute anything');
      const requested = await h.execute({ n: 1 });
      assert.equal(requested.isError, false);
      assert.equal(calls, resolved === 'failed' ? 2 : 1);
      if (resolved === 'sent') assert.equal(requested.deduplicated, true);
      h.manager.stop();
    } finally { store.close(); }
  }
});

test('settlement failure preserves the pre-write guard and prevents the next submission', async () => {
  const { store, effects } = database();
  let calls = 0;
  try {
    const broken = { get: effects.get.bind(effects), begin: effects.begin.bind(effects), beginOperation: effects.beginOperation.bind(effects), settle() { throw new Error('synthetic disk failure'); } };
    const h = await managerFor({ effects: broken, callTool: async () => { calls++; return result(); } });
    assert.equal((await h.execute()).outcome, 'unknown');
    assert.equal((await h.execute()).outcome, 'in-flight');
    assert.equal(calls, 1);
    assert.equal(effects.list()[0].state, 'planned');
    h.manager.stop();
  } finally { store.close(); }
});

test('concurrent duplicate is blocked while another parameter set/server remains independent; transmitted args use a snapshot', async () => {
  const { store, effects } = database();
  let release;
  let calls = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const sent = [];
  try {
    const h = await managerFor({ effects, callTool: async (_name, args) => {
      calls++;
      sent.push(args);
      if (calls === 1) await pending;
      return result();
    } });
    const args = { nested: { value: 'original' } };
    const first = h.execute(args);
    args.nested.value = 'changed';
    assert.equal((await h.execute({ nested: { value: 'original' } })).outcome, 'in-flight');
    assert.equal((await h.execute({ nested: { value: 'different' } })).isError, false);
    assert.equal(calls, 2);
    release();
    assert.equal((await first).isError, false);
    assert.equal(sent[0].nested.value, 'original');
    h.manager.stop();
    const other = await managerFor({ effects, server: 'another-account', callTool: async () => { calls++; return result(); } });
    assert.equal((await other.execute({ nested: { value: 'original' } })).isError, false);
    assert.equal(calls, 3);
    other.manager.stop();
  } finally { release(); store.close(); }
});

test('abort between durable registration and transport submission is failed and permits a later explicit request', async () => {
  const { store, effects } = database();
  let calls = 0;
  const abort = new AbortController();
  try {
    const client = fakeTransport(() => { calls++; });
    const wrapper = {
      get: effects.get.bind(effects), settle: effects.settle.bind(effects),
      beginOperation(input) { const begun = effects.beginOperation(input); abort.abort(); return begun; }
    };
    const h = await managerFor({ effects: wrapper, client });
    const aborted = await h.execute({ n: 1 }, { signal: abort.signal });
    assert.equal(aborted.outcome, 'not-sent');
    assert.equal(calls, 0);
    assert.equal(effects.list()[0].state, 'failed');
    h.manager.stop();
    const retry = await managerFor({ effects, callTool: async () => { calls++; return result(); } });
    assert.equal((await retry.execute({ n: 1 })).isError, false);
    assert.equal(calls, 1);
    retry.manager.stop();
  } finally { store.close(); }
});

test('readonly timeouts remain safe to request again and create no effect records', async () => {
  const { store, effects } = database();
  let calls = 0;
  try {
    const h = await managerFor({ effects, annotations: { readOnlyHint: true }, callTool: async () => {
      calls++;
      throw new McpRequestError('synthetic readonly timeout');
    } });
    assert.equal((await h.execute()).outcome, 'failed');
    assert.equal((await h.execute()).outcome, 'failed');
    assert.equal(calls, 2);
    assert.equal(effects.list().length, 0);
    h.manager.stop();
  } finally { store.close(); }
});

test('successful calls deduplicate within a run but can repeat in a new run, retaining old-run audit/dedup after restart', async () => {
  const { dataDir, store, effects } = database();
  let calls = 0;
  const args = { message: 'same requested message' };
  const run = leaseId => ({ session: { leaseId } });
  const h = await managerFor({ effects, callTool: async () => { calls++; return result(); } });
  const a = await h.execute(args, run('run-A'));
  const repeatA = await h.execute(args, run('run-A'));
  assert.equal(repeatA.deduplicated, true);
  assert.equal(repeatA.effectId, a.effectId);
  assert.equal(calls, 1);
  const b = await h.execute(args, run('run-B'));
  assert.equal(b.isError, false);
  assert.notEqual(b.effectId, a.effectId);
  assert.equal(calls, 2);
  assert.equal((await h.execute(args, run('run-A'))).effectId, a.effectId);
  assert.equal((await h.execute(args, run('run-B'))).effectId, b.effectId);
  assert.equal(calls, 2);
  assert.equal(effects.list().length, 2);
  assert.ok(effects.list().every(row => row.state === 'sent'));
  h.manager.stop();
  store.close();
  const reopened = new ChatStore(0, { dataDir });
  try {
    const second = await managerFor({ effects: new EffectLedger(reopened.db), mounting: 'meta', callTool: async () => { calls++; return result(); } });
    assert.equal((await second.execute(args, run('run-A'))).deduplicated, true);
    assert.equal((await second.execute(args, run('run-B'))).deduplicated, true);
    assert.equal(calls, 2);
    assert.equal((await second.execute(args, run('run-C'))).isError, false);
    assert.equal(calls, 3);
    second.manager.stop();
  } finally { reopened.close(); }
});

test('unknown/planned block every run, including previously successful runs and failed recovery attempts', async () => {
  const { store, effects } = database();
  const run = runId => ({ runId });
  let calls = 0;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  try {
    const h = await managerFor({ effects, callTool: async () => {
      calls++;
      if (calls === 2) { await pending; throw new Error('synthetic unknown after commit'); }
      return result();
    } });
    assert.equal((await h.execute({}, run('run-A'))).isError, false);
    const activeB = h.execute({}, run('run-B'));
    assert.equal((await h.execute({}, run('run-A'))).outcome, 'in-flight');
    assert.equal((await h.execute({}, run('run-C'))).outcome, 'in-flight');
    release();
    const unknown = await activeB;
    assert.equal(unknown.outcome, 'unknown');
    assert.equal((await h.execute({}, run('run-A'))).outcome, 'unknown');
    assert.equal((await h.execute({}, run('run-C'))).outcome, 'unknown');
    assert.equal(calls, 2);
    // Archiving a confirmed row and inserting its successor must roll back together.
    assert.equal(effects.resolve(unknown.effectId, 'sent', { reason: 'synthetic manual verification' }), true);
    store.db.exec(`CREATE TRIGGER synthetic_registration_failure BEFORE INSERT ON effects
      WHEN NEW.kind='mcp-tool-call' BEGIN SELECT RAISE(ABORT, 'synthetic disk failure'); END;`);
    assert.equal((await h.execute({}, run('run-C'))).outcome, 'not-sent');
    assert.equal(calls, 2);
    store.db.exec('DROP TRIGGER synthetic_registration_failure');
    assert.equal((await h.execute({}, run('run-C'))).isError, false);
    assert.equal(calls, 3);
    assert.equal((await h.execute({}, run('run-B'))).deduplicated, true);
    h.manager.stop();
  } finally { release(); store.close(); }
});

test('disabled/closed manager rejects saved definitions without submitting a write', async () => {
  const { store, effects } = database();
  let calls = 0;
  try {
    const h = await managerFor({ effects, callTool: async () => { calls++; return result(); } });
    h.cfg.mcp.enabled = false;
    setRuntimeConfig(h.cfg);
    assert.equal((await h.execute()).outcome, 'not-sent');
    await h.manager.close();
    h.cfg.mcp.enabled = true;
    setRuntimeConfig(h.cfg);
    assert.equal((await h.execute()).outcome, 'not-sent');
    assert.equal(calls, 0);
    assert.equal(effects.list().length, 0);
  } finally { store.close(); }
});
