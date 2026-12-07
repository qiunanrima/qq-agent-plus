import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { AgentWechatChannel, wechatChatKey } from '../src/agent-wechat/runtime.js';
import { channelForChat } from '../src/channels/registry.js';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(t, { blocked = false, offline = false, enabled = true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  syncBuiltinESMExports();
  const tempRoot = process.platform === 'win32' ? path.join(os.tmpdir(), 'opencode') : os.tmpdir();
  fs.mkdirSync(tempRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tempRoot, 'qq-wechat-lifecycle-'));
  const cfg = { agentWechat: { enabled, endpoint: 'http://127.0.0.1:6174', accountId: 'initial', tokenFile: '/fake/token', allow: ['wxid_test'] } };
  const gate = deferred(), entered = deferred(), calls = [], runs = [];
  const qq = new AbortController(), wx = new AbortController();
  const key = wechatChatKey('initial', 'wxid_test');
  const orchestrator = { controllers: new Map([['private:12345', qq], [key, wx]]) };
  const api = { request: async (route, { signal }) => {
    signal.throwIfAborted();
    calls.push({ route, signal, accountId: cfg.agentWechat.accountId, endpoint: cfg.agentWechat.endpoint });
    if (blocked && calls.length === 1) {
      entered.resolve();
      // Simulate an API still cleaning up after cancellation: stop must await it.
      await gate.promise;
      signal.throwIfAborted();
    }
    if (offline) throw new Error('synthetic offline API');
    if (route === '') return { authenticated: true, connection: 'online' };
    assert.match(route, /^\/events\?/);
    return { items: [], nextCursor: '1' };
  } };
  const runtime = new AgentWechatChannel({ dataDir: dir, getConfig: () => cfg, store: {}, orchestrator, api });
  const loop = runtime.loop.bind(runtime);
  let maxActive = 0;
  runtime.loop = signal => {
    const run = { signal, controller: runtime.controller, config: runtime.config(), finished: false };
    runs.push(run);
    maxActive = Math.max(maxActive, runs.filter(row => !row.finished).length);
    run.task = loop(signal).finally(() => { run.finished = true; });
    return run.task;
  };
  t.after(async () => {
    gate.resolve();
    for (const run of runs) run.controller.abort();
    await runtime.dispose();
    await Promise.allSettled(runs.map(run => run.task));
    fs.rmSync(dir, { recursive: true, force: true });
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  return { cfg, runtime, calls, runs, gate, entered, qq, wx, key, maxActive: () => maxActive };
}

test('simultaneous initial sync calls create one owned loop', { timeout: 2000 }, async t => {
  const f = fixture(t);
  await Promise.all([f.runtime.sync(), f.runtime.sync(), f.runtime.sync()]);
  await nextTurn();
  assert.equal(f.runs.length, 1);
  assert.equal(f.maxActive(), 1);
  await f.runtime.dispose();
  assert.ok(f.runs.every(run => run.finished && run.signal.aborted));
  assert.equal(f.runtime.controller, null);
  assert.equal(channelForChat(f.key), null);
});

test('overlapping reloads await the old loop and start only the latest configuration', { timeout: 2000 }, async t => {
  const f = fixture(t, { blocked: true });
  await f.runtime.sync();
  await f.entered.promise;
  f.cfg.agentWechat.accountId = 'intermediate';
  const first = f.runtime.sync();
  f.cfg.agentWechat.accountId = 'latest';
  f.cfg.agentWechat.endpoint = 'http://127.0.0.1:6175';
  const second = f.runtime.sync();
  let settled = false;
  const pending = Promise.all([first, second]).then(() => { settled = true; });
  await nextTurn();
  assert.equal(f.runs[0].signal.aborted, true);
  assert.equal(settled, false, 'reload must wait for old request cleanup');
  assert.equal(f.runs.length, 1);
  f.gate.resolve();
  await pending;
  await nextTurn();
  assert.equal(f.runs.length, 2, 'superseded reload must not start another loop');
  assert.equal(f.maxActive(), 1);
  assert.equal(f.runs[1].config.accountId, 'latest');
  assert.equal(f.runs[1].config.endpoint, 'http://127.0.0.1:6175');
  assert.ok(f.calls.slice(1).every(call => call.signal === f.runs[1].signal && call.accountId === 'latest'));
  assert.equal(f.runtime.online, true);
  assert.equal(channelForChat(f.key), f.runtime);
  await f.runtime.stop();
  assert.ok(f.runs.every(run => run.finished));
});

test('stop supersedes pending reloads and waits for every owned polling task', { timeout: 2000 }, async t => {
  const f = fixture(t, { blocked: true });
  await f.runtime.sync();
  await f.entered.promise;
  const reloads = [f.runtime.sync(), f.runtime.sync()];
  let stopped = false;
  const stop = f.runtime.stop().then(() => { stopped = true; });
  const secondStop = f.runtime.stop();
  await nextTurn();
  assert.equal(stopped, false);
  f.gate.resolve();
  await Promise.all([...reloads, stop, secondStop]);
  assert.equal(f.runs.length, 1, 'stop must suppress queued starts even while config is enabled');
  assert.ok(f.runs.every(run => run.finished && run.signal.aborted));
  assert.equal(f.runtime.controller, null);
  assert.equal(f.runtime.task, null);
  assert.equal(f.runtime.online, false);
  assert.equal(channelForChat(f.key), null);
  const count = f.calls.length;
  t.mock.timers.tick(60000);
  await nextTurn();
  assert.equal(f.calls.length, count);
  assert.equal(f.qq.signal.aborted, false);
  assert.equal(f.wx.signal.aborted, true);
});

test('a later sync can restart after a queued stop without deadlocking', { timeout: 2000 }, async t => {
  const f = fixture(t, { blocked: true });
  await f.runtime.sync();
  await f.entered.promise;
  const reload = f.runtime.sync();
  const stop = f.runtime.stop();
  f.cfg.agentWechat.accountId = 'restart';
  const restart = f.runtime.sync();
  f.gate.resolve();
  await Promise.all([reload, stop, restart]);
  await nextTurn();
  assert.equal(f.runs.length, 2);
  assert.equal(f.maxActive(), 1);
  assert.equal(f.runs[1].config.accountId, 'restart');
  assert.equal(f.runs[1].signal.aborted, false);
  assert.equal(channelForChat(f.key), f.runtime);
  await f.runtime.stop();
  assert.ok(f.runs.every(run => run.finished));
});

test('disabled reload cancels pending starts and preserves the ingress journal', { timeout: 2000 }, async t => {
  const f = fixture(t);
  await f.runtime.sync();
  await nextTurn();
  const saved = fs.readFileSync(f.runtime.file, 'utf8');
  const reload = f.runtime.sync();
  f.cfg.agentWechat.enabled = false;
  const disable = f.runtime.sync();
  await Promise.all([reload, disable]);
  const count = f.calls.length;
  t.mock.timers.tick(60000);
  await nextTurn();
  assert.equal(f.runs.length, 1);
  assert.ok(f.runs.every(run => run.finished && run.signal.aborted));
  assert.equal(f.calls.length, count);
  assert.equal(f.runtime.controller, null);
  assert.equal(channelForChat(f.key), null);
  assert.equal(fs.readFileSync(f.runtime.file, 'utf8'), saved);
});

for (const offline of [false, true]) {
  test(`stop cancels the ${offline ? 'retry' : 'polling'} timer with no subsequent API requests`, { timeout: 2000 }, async t => {
    const f = fixture(t, { offline });
    await f.runtime.sync();
    await nextTurn();
    const before = f.calls.length;
    t.mock.timers.tick(offline ? 5000 : 2000);
    await nextTurn();
    assert.ok(f.calls.length > before, 'the synthetic clock must drive the runtime timer');
    await Promise.all([f.runtime.stop(), f.runtime.stop()]);
    assert.ok(f.runs.every(run => run.finished));
    const after = f.calls.length;
    t.mock.timers.tick(60000);
    await nextTurn();
    assert.equal(f.calls.length, after);
    assert.equal(f.runtime.controller, null);
    assert.equal(f.runtime.online, false);
    assert.equal(f.qq.signal.aborted, false);
  });
}

test('a rejected configuration does not poison later lifecycle operations', { timeout: 2000 }, async t => {
  const f = fixture(t, { enabled: false });
  await f.runtime.sync();
  assert.equal(fs.existsSync(path.dirname(f.runtime.file)), false);
  assert.equal(f.calls.length, 0);
  f.cfg.agentWechat.endpoint = 'http://invalid.example';
  await assert.rejects(f.runtime.sync(), /本机 HTTP/);
  f.cfg.agentWechat.endpoint = 'http://127.0.0.1:6174';
  f.cfg.agentWechat.enabled = true;
  await f.runtime.sync();
  await nextTurn();
  assert.equal(f.runs.length, 1);
  assert.equal(f.runtime.online, true);
  await f.runtime.dispose();
  assert.equal(f.runtime.controller, null);
  assert.equal(channelForChat(f.key), null);
});
