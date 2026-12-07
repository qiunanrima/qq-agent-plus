// 纯内存子进程桩：能力异步完成跨越退出/重启时，不能污染下一代的回包或资源闸门。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { PluginHost } from '../src/plugins/host.js';
import { CAP_METHODS } from '../src/plugins/protocol.js';

const turn = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
};

function fixture(t, { methods, limits = {}, now, maxRestarts = 1, capabilities } = {}) {
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.replies = [];
    child.send = (message) => child.stdout.write(`${JSON.stringify(message)}\n`);
    child.exit = (code = 1, signal = null) => {
      child.exitCode = code;
      child.signalCode = signal;
      child.emit('exit', code, signal);
    };
    child.kill = () => child.exit(null, 'SIGKILL');
    child.stdin = new Writable({
      write(chunk, encoding, callback) {
        const message = JSON.parse(String(chunk));
        if (message.method === 'init') {
          queueMicrotask(() => child.send({ id: message.id, result: { ok: true } }));
        } else if (!message.method) {
          child.replies.push(message);
        }
        callback();
      }
    });
    children.push(child);
    return child;
  };
  const host = new PluginHost({
    manifest: {
      id: 'generation-test', name: 'generation-test', version: '1.0.0', apiVersion: 2,
      entry: 'synthetic.mjs', dir: process.cwd(), tools: [], schedule: [],
      capabilities: capabilities ?? ['storage', 'media', 'http', 'log']
    },
    spawn, spawnSyncImpl: () => ({ status: 0 }),
    capabilities: { methods, flush() {} },
    requireIsolation: false, networkIsolation: false,
    limits, now,
    timeouts: {
      heartbeatMs: 60_000, initTimeoutMs: 1000, shutdownGraceMs: 0,
      restartBackoffMs: [0], maxRestarts
    }
  });
  t.after(() => host.stop());
  return { host, children };
}

async function restart(host, oldChild) {
  oldChild.exit();
  const deadline = Date.now() + 2000;
  while (host.child === oldChild || host.state !== 'running') {
    assert.ok(Date.now() < deadline, `自动重启未完成：${host.state} ${host.lastError}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return host.child;
}

for (const outcome of ['success', 'error']) {
  test(`旧代能力${outcome}回包丢弃，复用编号不串结果且 finally 不释放新代并发位`, async (t) => {
    const oldCall = deferred();
    const newCall = deferred();
    let calls = 0;
    const { host } = fixture(t, {
      methods: { [CAP_METHODS.storageGet]: () => (++calls === 1 ? oldCall.promise : newCall.promise) },
      limits: { concurrency: 1 }
    });
    assert.equal(await host.start(), true, host.lastError);
    const oldChild = host.child;
    oldChild.send({ id: 1, method: CAP_METHODS.storageGet });
    assert.equal(host.capInFlight, 1);

    const child = await restart(host, oldChild);
    child.send({ id: 1, method: CAP_METHODS.storageGet });
    assert.equal(host.capInFlight, 1);
    if (outcome === 'success') oldCall.resolve('old-result');
    else oldCall.reject(Object.assign(new Error('old-error'), { code: 'E_OLD' }));
    await turn();

    assert.deepEqual(oldChild.replies, [], '已退出进程也不能收到迟到回包');
    assert.deepEqual(child.replies, [], '新进程不能收到旧代同编号回包');
    assert.equal(host.capInFlight, 1, '旧 finally 不得释放新代在途调用');
    child.send({ id: 2, method: CAP_METHODS.storageGet });
    assert.equal(child.replies.at(-1).error.code, 'E_BUSY');
    assert.equal(calls, 2, '并发被拒的请求不得执行能力');

    newCall.resolve('new-result');
    await turn();
    assert.deepEqual(child.replies.find((message) => message.id === 1), { id: 1, result: 'new-result' });
    assert.equal(host.capInFlight, 0);
  });
}

test('每代解码器独立，旧 stdout 请求/应答与迟到 exit 不影响新代', async (t) => {
  let calls = 0;
  const { host } = fixture(t, {
    methods: { [CAP_METHODS.storageGet]: async () => ++calls }
  });
  assert.equal(await host.start(), true, host.lastError);
  const oldChild = host.child;
  oldChild.stdout.write('{"id":99,"method":');
  const child = await restart(host, oldChild);
  const generation = host.generation;
  oldChild.send({ id: 99, method: CAP_METHODS.storageGet });
  oldChild.send({ id: 99, result: 'stale' });
  oldChild.emit('exit', 1, null);
  child.send({ id: 99, method: CAP_METHODS.storageGet });
  await turn();
  assert.equal(calls, 1, '只执行新代请求');
  assert.deepEqual(child.replies, [{ id: 99, result: 1 }]);
  assert.deepEqual(oldChild.replies, []);
  assert.equal(host.stats.protocolErrors, 0, '旧半行不得污染新代首条消息');
  assert.equal(host.generation, generation, '旧 exit 不得作废当前代次');
  assert.equal(host.state, 'running');
});

test('退出后尚未重启时丢弃旧能力回包，手动 start 恢复独立计数', async (t) => {
  const pending = deferred();
  const { host } = fixture(t, {
    maxRestarts: 0,
    methods: { [CAP_METHODS.storageGet]: () => pending.promise }
  });
  assert.equal(await host.start(), true, host.lastError);
  const oldChild = host.child;
  oldChild.send({ id: 7, method: CAP_METHODS.storageGet });
  oldChild.exit();
  assert.equal(host.state, 'failed');
  assert.equal(host.capInFlight, 0);
  pending.resolve('late');
  await turn();
  assert.deepEqual(oldChild.replies, []);
  assert.equal(host.capInFlight, 0);
  assert.equal(await host.start(), true, host.lastError);
  host.child.send({ id: 7, method: CAP_METHODS.storageGet });
  await turn();
  assert.deepEqual(host.child.replies, [{ id: 7, result: 'late' }]);
  assert.equal(host.capInFlight, 0);
});

test('旧媒体 finally 不释放新代媒体槽，当前媒体完成后闸门恢复', async (t) => {
  const oldCall = deferred();
  const newCall = deferred();
  let calls = 0;
  const { host } = fixture(t, {
    methods: { [CAP_METHODS.mediaDownload]: () => (++calls === 1 ? oldCall.promise : newCall.promise) },
    limits: { concurrency: 4 }
  });
  assert.equal(await host.start(), true, host.lastError);
  const oldChild = host.child;
  oldChild.send({ id: 1, method: CAP_METHODS.mediaDownload });
  assert.equal(host.mediaInFlight, 1);
  const child = await restart(host, oldChild);
  assert.equal(host.mediaInFlight, 0);
  child.send({ id: 1, method: CAP_METHODS.mediaDownload });
  oldCall.resolve('old-media');
  await turn();
  assert.equal(host.mediaInFlight, 1);
  assert.equal(host.capInFlight, 1);
  child.send({ id: 2, method: CAP_METHODS.mediaDownload });
  assert.equal(child.replies.at(-1).error.code, 'E_BUSY');
  assert.equal(calls, 2);
  newCall.resolve('new-media');
  await turn();
  assert.equal(host.mediaInFlight, 0);
  assert.equal(host.capInFlight, 0);
  child.send({ id: 3, method: CAP_METHODS.mediaDownload });
  await turn();
  assert.deepEqual(child.replies.at(-1), { id: 3, result: 'new-media' });
});

for (const method of [CAP_METHODS.mediaDownload, CAP_METHODS.httpRequest, CAP_METHODS.logWrite]) {
  test(`${method} 限频、窗口过期及重启重置仍生效，storage 不占限频窗口`, async (t) => {
    let clock = 100_000;
    let calls = 0;
    const { host } = fixture(t, {
      methods: {
        [method]: async () => ++calls,
        [CAP_METHODS.storageGet]: async () => 'storage'
      },
      limits: { callsPerMinute: 1 }, now: () => clock
    });
    assert.equal(await host.start(), true, host.lastError);
    const child = host.child;
    child.send({ id: 1, method });
    await turn();
    assert.deepEqual(child.replies.at(-1), { id: 1, result: 1 });
    child.send({ id: 2, method });
    assert.equal(child.replies.at(-1).error.code, 'E_RATE_LIMIT');
    child.send({ id: 3, method: CAP_METHODS.storageGet });
    await turn();
    assert.deepEqual(child.replies.at(-1), { id: 3, result: 'storage' });
    assert.equal(calls, 1);
    clock += 60_001;
    child.send({ id: 4, method });
    await turn();
    assert.deepEqual(child.replies.at(-1), { id: 4, result: 2 });
    const next = await restart(host, child);
    next.send({ id: 1, method });
    await turn();
    assert.deepEqual(next.replies, [{ id: 1, result: 3 }]);
  });
}
