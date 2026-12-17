import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { EventEmitter, getEventListeners } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import { removeTestDir } from './helpers/remove-test-dir.mjs';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-cold-cancel-'));
const originalDataDir = process.env.QQ_AGENT_DATA_DIR;
process.env.QQ_AGENT_DATA_DIR = sandbox;
after(async () => {
  await removeTestDir(sandbox);
  if (originalDataDir === undefined) delete process.env.QQ_AGENT_DATA_DIR;
  else process.env.QQ_AGENT_DATA_DIR = originalDataDir;
});

const { PluginRegistry } = await import('../src/plugins/registry.js');
const { PluginHost } = await import('../src/plugins/host.js');
const { executeTool } = await import('../src/tools/tools-core.js');
const { hashManifest } = await import('../src/plugins/manifest-diff.js');
const {
  grantApproval, checkApproval, grantsStatus, listPendingApprovals, listPluginWrites
} = await import('../src/plugins/grants.js');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

let fixtureId = 0;
function fixture(t, { mounting = 'meta', id = 'cancel-demo', behavior = null } = {}) {
  const dataDir = path.join(sandbox, String(++fixtureId));
  const starting = deferred();
  const startup = deferred();
  const calls = [];
  let starts = 0;
  const tool = {
    name: id === 'xiaomi-health' ? 'query' : 'write', description: 'Synthetic write',
    parameters: { type: 'object', properties: {} },
    action: 'write', actionTarget: ['target'], actionPreview: 'text'
  };
  const manifest = {
    id, name: 'Synthetic plugin', version: '1.0.0', apiVersion: 2,
    capabilities: ['tools'], tools: [tool], schedule: [],
    approvals: [{ action: 'write', label: 'Write' }], quotas: { write: 5 }
  };
  const config = {
    admin: { ownerUin: '10001' },
    plugins: {
      enabled: true, enabledIds: [id], toolMounting: mounting, lazy: true,
      switches: { [id]: { write: true } },
      settings: { [id]: { acceptUnofficial: true, allowAgentRead: true } }
    }
  };
  const host = {
    id, manifest, state: 'idle',
    async start() {
      starts += 1;
      starting.resolve();
      await startup.promise;
      this.state = 'running';
      return true;
    },
    async stop() { this.state = 'stopped'; },
    async callTool(name, args, options) {
      calls.push({ name, args, options });
      return behavior ? behavior(options) : { ok: true, verified: true };
    }
  };
  const registry = new PluginRegistry({ dataDir, getConfig: () => config });
  registry.hosts.set(id, host);
  registry.discovered = [{ id, manifest }];
  const args = { target: 'synthetic-target', text: 'Synthetic body' };
  const approvalOptions = { target: args.target, preview: args.text, manifestHash: hashManifest(manifest) };
  grantApproval(dataDir, id, 'write', { ...approvalOptions, uses: 1 });
  const ctx = { chatKey: 'private:10001' };
  const defs = registry.toolDefsFor(ctx);
  assert.equal(defs.length, 1);
  const callArgs = mounting === 'meta' ? { tool: `${id}__${tool.name}`, args } : args;
  const invoke = (context = {}) => defs[0].execute({ ...ctx, ...context }, callArgs);
  const approvalLeft = () => checkApproval(dataDir, id, 'write', approvalOptions).approved;
  const quotaUsed = () => grantsStatus(dataDir, id, manifest).quota.write.used;
  t.after(async () => {
    startup.resolve();
    await registry.stop();
  });
  return {
    registry, config, host, calls, starting, startup, defs, callArgs, ctx, invoke,
    approvalLeft, quotaUsed, dataDir, id, starts: () => starts
  };
}

for (const mounting of ['meta', 'direct']) {
  test(`${mounting}: outer cancellation during cold start never dispatches an approved write`, async (t) => {
    const f = fixture(t, { mounting });
    const controller = new AbortController();
    let inner;
    const defs = f.defs.map((def) => ({
      ...def,
      execute(ctx, args) { inner = def.execute(ctx, args); return inner; }
    }));
    const outer = executeTool(defs, { ...f.ctx, signal: controller.signal }, defs[0].name, JSON.stringify(f.callArgs));
    await f.starting.promise;
    const reason = Object.assign(new Error('Run cancelled'), { code: 'E_CANCELLED' });
    controller.abort(reason);
    assert.equal((await outer).isError, true);
    assert.equal(f.calls.length, 0, 'outer returns while startup is still pending');
    const rejected = assert.rejects(inner, (error) => error === reason);
    f.startup.resolve();
    await rejected;
    assert.equal(f.calls.length, 0, 'startup completion must not resume the cancelled write');
    assert.equal(f.approvalLeft(), true);
    assert.equal(f.quotaUsed(), 0);
    assert.equal(listPendingApprovals(f.dataDir).length, 0);
    assert.equal(listPluginWrites(f.dataDir, f.id).length, 0);
  });

  test(`${mounting}: normal cold and warm calls preserve approval, signal and quota semantics`, async (t) => {
    const f = fixture(t, { mounting });
    const controller = new AbortController();
    const task = f.invoke({ signal: controller.signal });
    await f.starting.promise;
    f.startup.resolve();
    assert.equal(JSON.parse((await task).content).ok, true);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].options.signal, controller.signal);
    assert.deepEqual(f.calls[0].options.context.approved, { action: 'write', target: 'synthetic-target' });
    assert.equal(f.approvalLeft(), false);
    assert.equal(f.quotaUsed(), 1);
    assert.equal(listPluginWrites(f.dataDir, f.id)[0].outcome, 'ok');
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(f.invoke({ signal: cancelled.signal }), { name: 'AbortError' });
    assert.equal(f.calls.length, 1, 'warm hosts must also reject cancelled calls');
  });
}

test('already cancelled calls never start a host', async (t) => {
  const f = fixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.invoke({ signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.starts(), 0);
  assert.equal(f.calls.length, 0);
  assert.equal(f.approvalLeft(), true);
});

for (const [name, change] of [
  ['disabled globally', (f) => { f.config.plugins.enabled = false; }],
  ['disabled plugin', (f) => { f.config.plugins.enabledIds = []; }],
  ['revoked plugin', (f) => { f.config.plugins.revoked = [f.id]; }],
  ['write switch off', (f) => { f.config.plugins.switches[f.id].write = false; }],
  ['host replaced', (f) => { f.registry.hosts.set(f.id, { ...f.host }); }],
  ['host removed', (f) => { f.registry.hosts.delete(f.id); }],
  ['registry stopped', (f) => { f.registry.stopped = true; }],
  ['chat access revoked', (f) => { f.config.plugins.settings[f.id].allowAgentRead = false; }]
]) {
  test(`cold start rechecks authorization: ${name}`, async (t) => {
    const f = fixture(t, { id: name === 'chat access revoked' ? 'xiaomi-health' : 'cancel-demo' });
    const task = f.invoke();
    await f.starting.promise;
    change(f);
    f.startup.resolve();
    assert.equal((await task).isError, true);
    assert.equal(f.calls.length, 0);
    assert.equal(f.approvalLeft(), true);
    assert.equal(f.quotaUsed(), 0);
  });
}

test('cancelling one cold-start waiter leaves another waiter able to execute once', async (t) => {
  const f = fixture(t);
  const controller = new AbortController();
  const cancelled = f.invoke({ signal: controller.signal });
  const survivor = f.invoke();
  await f.starting.promise;
  controller.abort();
  const rejected = assert.rejects(cancelled, { name: 'AbortError' });
  f.startup.resolve();
  await rejected;
  assert.equal(JSON.parse((await survivor).content).ok, true);
  assert.equal(f.starts(), 1);
  assert.equal(f.calls.length, 1);
  assert.equal(f.quotaUsed(), 1);
});

test('cancellation while building context is checked before consuming write authorization', async (t) => {
  const f = fixture(t);
  f.host.state = 'running';
  const controller = new AbortController();
  const message = {
    self: false,
    get senderId() { controller.abort(); return '10001'; }
  };
  await assert.rejects(f.invoke({ signal: controller.signal, triggerEntries: [message] }), { name: 'AbortError' });
  assert.equal(f.calls.length, 0);
  assert.equal(f.approvalLeft(), true);
  assert.equal(f.quotaUsed(), 0);
});

test('abort after dispatch has unknown outcome and never refunds or retries the write', async (t) => {
  const dispatched = deferred();
  const result = deferred();
  const controller = new AbortController();
  const f = fixture(t, { behavior: async () => {
    dispatched.resolve();
    await result.promise;
    throw controller.signal.reason;
  } });
  const task = f.invoke({ signal: controller.signal });
  await f.starting.promise;
  f.startup.resolve();
  await dispatched.promise;
  controller.abort();
  result.resolve();
  const response = await task;
  const payload = JSON.parse(response.content);
  assert.equal(response.isError, true);
  assert.equal(payload.uncertain, true);
  assert.match(payload.error, /不要重试/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.approvalLeft(), false);
  assert.equal(f.quotaUsed(), 1);
  assert.equal(listPluginWrites(f.dataDir, f.id)[0].outcome, 'unknown');
});

test('host without signal support still settles a confirmed write after outer cancellation', async (t) => {
  const dispatched = deferred();
  const completed = deferred();
  const f = fixture(t, { behavior: async () => {
    dispatched.resolve();
    await completed.promise;
    return { ok: true, verified: true };
  } });
  const controller = new AbortController();
  const task = f.invoke({ signal: controller.signal });
  await f.starting.promise;
  f.startup.resolve();
  await dispatched.promise;
  controller.abort();
  completed.resolve();
  assert.equal(JSON.parse((await task).content).ok, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.approvalLeft(), false);
  assert.equal(f.quotaUsed(), 1);
  assert.equal(listPluginWrites(f.dataDir, f.id)[0].outcome, 'ok');
});

// 真 PluginHost + 内存 stdio；不启动实际进程，也不执行插件业务。
function hostFixture(t, { manifest, onTool, heartbeatMs = 60_000, onPing } = {}) {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new EventEmitter();
  child.stdin.writable = true;
  child.requests = [];
  child.reply = (id, result = { ok: true, verified: true }) => {
    child.stdout.write(`${JSON.stringify({ id, result })}\n`);
  };
  child.exit = () => {
    child.exitCode = 0;
    child.emit('exit', 0, null);
  };
  child.kill = child.exit;
  child.stdin.write = (line, callback) => {
    const message = JSON.parse(String(line));
    child.requests.push(message);
    if (message.method === 'shutdown') child.exit();
    else if (message.method === 'callTool' && onTool) return onTool(message, callback, child);
    else {
      if (message.method === 'ping') onPing?.();
      queueMicrotask(() => child.reply(message.id));
    }
    callback?.();
    return true;
  };
  const host = new PluginHost({
    manifest: {
      id: 'stdio-cancel', name: 'Synthetic host', version: '1.0.0', apiVersion: 2,
      capabilities: ['tools'], tools: [], schedule: [], ...manifest,
      entry: 'synthetic.mjs', dir: sandbox
    },
    dataDir: sandbox, capabilities: { methods: {}, flush() {} },
    spawn: () => child, spawnSyncImpl: () => ({ status: 0 }),
    requireIsolation: false, networkIsolation: false,
    timeouts: { heartbeatMs, initTimeoutMs: 1000, callTimeoutMs: 1000, shutdownGraceMs: 0, maxRestarts: 0 }
  });
  t.after(() => host.stop());
  return { host, child, toolRequests: () => child.requests.filter((item) => item.method === 'callTool') };
}

test('host: an already aborted call never reaches stdin or consumes a rate/concurrency slot', async (t) => {
  const f = hostFixture(t);
  assert.equal(await f.host.start(), true);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.host.callTool('write', {}, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.toolRequests().length, 0);
  assert.equal(f.host.pending.size, 0);
  assert.equal(f.host.inFlight, 0);
  assert.equal(f.host.callWindow.length, 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('host: cancellation during argument serialization is checked at the stdin boundary', async (t) => {
  const f = hostFixture(t);
  assert.equal(await f.host.start(), true);
  const controller = new AbortController();
  const args = { toJSON() { controller.abort('cancel during serialization'); return {}; } };
  await assert.rejects(f.host.callTool('write', args, { signal: controller.signal }), (error) => {
    assert.equal(error.code, 'E_CANCELLED');
    assert.equal(error.noEffect, true);
    assert.equal(error.cause, 'cancel during serialization');
    return true;
  });
  assert.equal(f.toolRequests().length, 0);
  assert.equal(f.host.pending.size, 0);
  assert.equal(f.host.inFlight, 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

for (const backpressure of [false, true]) {
  test(`host: abort after stdin submission is unknown (backpressure=${backpressure})`, async (t) => {
    let lateCallback;
    const f = hostFixture(t, { onTool(_message, callback) {
      lateCallback = callback;
      return !backpressure;
    } });
    assert.equal(await f.host.start(), true);
    const controller = new AbortController();
    const task = f.host.callTool('write', {}, { signal: controller.signal });
    assert.equal(f.toolRequests().length, 1);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
    controller.abort(new Error('user cancelled'));
    await assert.rejects(task, (error) => {
      assert.equal(error.code, 'E_WRITE_UNKNOWN');
      assert.equal(error.uncertain, true);
      assert.notEqual(error.noEffect, true);
      assert.match(error.message, /不要重试/);
      return true;
    });
    assert.equal(f.host.pending.size, 0);
    assert.equal(f.host.inFlight, 0);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    // 迟到回包和写回调不能恢复/重发旧请求，也不能影响后续无 signal 的 probe。
    f.child.reply(f.toolRequests()[0].id);
    lateCallback(Object.assign(new Error('late pipe failure'), { code: 'EPIPE' }));
    assert.equal((await f.host.probe()).ok, true);
    assert.equal(f.toolRequests().length, 1);
    assert.equal(f.host.pending.size, 0);
  });
}

test('host: reentrant abort inside stdin.write is already an unknown submitted request', async (t) => {
  const controller = new AbortController();
  const f = hostFixture(t, { onTool(_message, callback) {
    controller.abort();
    callback();
    return true;
  } });
  assert.equal(await f.host.start(), true);
  await assert.rejects(f.host.callTool('write', {}, { signal: controller.signal }), { code: 'E_WRITE_UNKNOWN' });
  assert.equal(f.toolRequests().length, 1);
  assert.equal(f.host.pending.size, 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

for (const outcome of ['success', 'plugin error', 'timeout', 'write callback error', 'write throws', 'serialize throws', 'exit']) {
  test(`host: ${outcome} cleans the signal listener and pending call`, async (t) => {
    const f = hostFixture(t, { onTool(message, callback, child) {
      if (outcome === 'success') queueMicrotask(() => child.reply(message.id));
      if (outcome === 'plugin error') queueMicrotask(() => child.stdout.write(`${JSON.stringify({
        id: message.id, error: { code: 'E_SYNTHETIC', message: 'Synthetic rejection' }
      })}\n`));
      if (outcome === 'write callback error') callback(Object.assign(new Error('synthetic pipe'), { code: 'EPIPE' }));
      if (outcome === 'write throws') throw new Error('synthetic synchronous write error');
      if (outcome === 'exit') child.exit();
      return true;
    } });
    assert.equal(await f.host.start(), true);
    const controller = new AbortController();
    const args = outcome === 'serialize throws' ? { toJSON() { throw new Error('synthetic serialization error'); } } : {};
    const task = f.host.callTool('write', args, { signal: controller.signal, timeoutMs: 10 });
    if (outcome === 'success') assert.equal((await task).ok, true);
    else await assert.rejects(task);
    assert.equal(f.host.pending.size, 0);
    assert.equal(f.host.inFlight, 0);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    controller.abort();
    assert.equal(f.host.pending.size, 0);
  });
}

test('host: cancelling one call leaves concurrent calls, init, probe and heartbeat independent', async (t) => {
  const ping = deferred();
  const f = hostFixture(t, { onTool() { return true; }, heartbeatMs: 10, onPing: () => ping.resolve() });
  assert.equal(await f.host.start(), true);
  const controller = new AbortController();
  const cancelled = f.host.callTool('first', {}, { signal: controller.signal });
  const survivor = f.host.callTool('second', {});
  controller.abort();
  await assert.rejects(cancelled, { code: 'E_WRITE_UNKNOWN' });
  assert.equal(f.host.pending.size, 1);
  f.child.reply(f.toolRequests()[1].id, { ok: true, survivor: true });
  assert.equal((await survivor).survivor, true);
  assert.equal((await f.host.probe()).ok, true);
  // 心跳 timer 是 unref：用短期有引用的截止 timer 保证测试等待有效。
  let deadline;
  try {
    await Promise.race([ping.promise, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error('synthetic heartbeat did not run')), 1000);
    })]);
  } finally { clearTimeout(deadline); }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.host.heartbeatMisses, 0);
  assert.equal(f.host.state, 'running');
  assert.equal(f.host.pending.size, 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('registry → real host → stdin cancellation retains write approval/quota and never retries', async (t) => {
  const f = fixture(t);
  const h = hostFixture(t, { manifest: f.host.manifest, onTool() { return true; } });
  assert.equal(await h.host.start(), true);
  f.registry.hosts.set(f.id, h.host);
  const controller = new AbortController();
  const def = f.registry.toolDefsFor(f.ctx)[0];
  const task = def.execute({ ...f.ctx, signal: controller.signal }, f.callArgs);
  assert.equal(h.toolRequests().length, 1);
  controller.abort();
  const response = await task;
  assert.equal(response.isError, true);
  assert.equal(JSON.parse(response.content).uncertain, true);
  assert.match(JSON.parse(response.content).error, /不要重试/);
  assert.equal(f.approvalLeft(), false);
  assert.equal(f.quotaUsed(), 1);
  assert.equal(listPluginWrites(f.dataDir, f.id)[0].outcome, 'unknown');
  assert.equal(h.toolRequests().length, 1);
  assert.equal(h.host.pending.size, 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});
