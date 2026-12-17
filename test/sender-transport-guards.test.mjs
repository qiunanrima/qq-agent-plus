// 真实 SendQueue + 内存协议端/台账；所有重试等待由 mock timers 推进。
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { SendQueue } from '../src/onebot/sender.js';
import { DEFAULT_CONFIG, setRuntimeConfig } from '../src/core/config.js';

const BASE = Date.parse('2026-12-07T12:00:00+08:00');
const flush = () => new Promise(resolve => setImmediate(resolve));
const refused = () => new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
const capture = promise => promise.then(value => ({ value }), error => ({ error }));
let cfg;

beforeEach(t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: BASE });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected real network'); });
  cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime.mode = 'active';
  cfg.runtime.paused = false;
  cfg.allow.groups = ['1'];
  cfg.allow.private = ['2'];
  cfg.allowAllWhenEmpty = false;
  cfg.timeControl.enabled = false;
  cfg.humanize.enabled = false;
  cfg.send.typingIndicator = false;
  setRuntimeConfig(cfg);
});

function fixture({ member = { role: 'member', shut_up_timestamp: 0 }, allShut = 0,
  transport = async () => ({ message_id: 9 }), onBegin = () => {} } = {}) {
  const rows = [], calls = [], appended = [], incidents = [], events = [];
  const store = {
    beginSend(chatKey, runId, payload) {
      rows.push({ chatKey, runId, payload, state: 'sending' });
      onBegin();
      return rows.length - 1;
    },
    finishSend(id, result) { Object.assign(rows[id], result, { state: result.outcome || 'sent' }); },
    hasUncertainEffects(runId) { return rows.some(row => row.runId === runId && row.state === 'unknown'); },
    appendSelf(...args) { appended.push(args); },
    findByMid() { return null; }
  };
  const send = async (...args) => {
    events.push('send');
    calls.push(args);
    return transport(calls.length);
  };
  const onebot = {
    selfId: '100',
    getGroupMemberInfo: async () => member,
    getGroupInfo: async () => ({ group_all_shut: allShut }),
    sendText: send,
    sendForwardMsg: send,
    call: send
  };
  const sender = new SendQueue({ onebot, store, onIncident: (error, info) => { incidents.push({ error, ...info }); } });
  return { sender, onebot, rows, calls, appended, incidents, events };
}

const revocations = [
  ['observe', () => { cfg.runtime.mode = 'observe'; }],
  ['paused', () => { cfg.runtime.paused = true; }],
  ['allow removed', () => { cfg.allow.groups = []; }],
  ['deny added', () => { cfg.deny.groups = ['1']; }]
];

for (const [name, revoke] of revocations) {
  test(`definite 重试等待期间 ${name}：不再次传输，outbox 保持 failed`, async t => {
    const f = fixture({ transport: async () => { throw refused(); } });
    const pending = capture(f.sender.sendTextBatch('group:1', ['hello'], { runId: 'r' }));
    await flush();
    assert.equal(f.calls.length, 1);
    revoke();
    t.mock.timers.tick(1499);
    await flush();
    assert.equal(f.calls.length, 1);
    t.mock.timers.tick(1);
    const { error } = await pending;
    assert.match(error.message, /Send blocked/);
    assert.equal(error.outcome, 'failed');
    assert.equal(f.calls.length, 1);
    assert.equal(f.rows.length, 1);
    assert.equal(f.rows[0].state, 'failed');
    assert.equal(f.incidents[0].outcome, 'failed');
    assert.equal(f.appended.length, 0);
  });

  test(`首次实际传输前 ${name}：beginSend 后仍重新检查`, async () => {
    const f = fixture({ onBegin: revoke });
    await assert.rejects(f.sender.sendForwardCard('group:1', []), { outcome: 'failed' });
    assert.equal(f.calls.length, 0);
    assert.equal(f.rows[0].state, 'failed');
  });
}

test('首次实际传输前取消：零传输，已创建 outbox 记 failed', async () => {
  const controller = new AbortController();
  const f = fixture({ onBegin: () => controller.abort(new Error('cancelled at boundary')) });
  await assert.rejects(f.sender.sendForwardCard('group:1', [], { signal: controller.signal }),
    { message: 'cancelled at boundary', outcome: 'failed' });
  assert.equal(f.calls.length, 0);
  assert.equal(f.rows[0].state, 'failed');
});

for (const abortAfterTimer of [false, true]) {
  test(`definite 后取消（${abortAfterTimer ? '定时器已触发' : '等待中'}）：不传输，保留 failed`, async t => {
    const controller = new AbortController();
    const f = fixture({ transport: async () => { throw refused(); } });
    const pending = capture(f.sender.sendTextBatch('group:1', ['hello'], { signal: controller.signal }));
    await flush();
    if (abortAfterTimer) t.mock.timers.tick(1500);
    controller.abort();
    const { error } = await pending;
    assert.equal(error.outcome, 'failed');
    assert.equal(f.calls.length, 1);
    assert.equal(f.rows[0].state, 'failed');
  });
}

test('beforeSend 每次传输前重新执行，重试时自定义撤权记 failed', async t => {
  const f = fixture({ transport: async () => { throw refused(); } });
  let guardsAfterFailure = 0;
  const pending = capture(f.sender.sendTextBatch('group:1', ['hello'], {
    beforeSend() {
      if (f.calls.length) {
        guardsAfterFailure++;
        throw new Error('custom guard: ECONNREFUSED');
      }
    },
    onTransportStart() { f.events.push('start'); }
  }));
  await flush();
  t.mock.timers.tick(1500);
  const { error } = await pending;
  assert.match(error.message, /custom guard/);
  assert.equal(guardsAfterFailure, 1);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.events, ['start', 'send']);
  assert.equal(f.rows[0].state, 'failed');
});

test('首次传输边界 beforeSend 拒绝即停止，即便错误文本像网络失败也不重试', async () => {
  const f = fixture();
  let outboxCreated = false;
  // 初始预检可通过；只有台账建好后的传输边界才拒绝。
  await assert.rejects(f.sender.sendForwardCard('group:1', [], {
    beforeSend() {
      if (f.rows.length) { outboxCreated = true; throw refused(); }
    }
  }), { outcome: 'failed' });
  assert.equal(outboxCreated, true);
  assert.equal(f.calls.length, 0);
  assert.equal(f.rows[0].state, 'failed');
});

test('definite 失败仍允许在 1.5 秒后成功重试，复用同一 outbox', async t => {
  const f = fixture({ transport: async attempt => {
    if (attempt === 1) throw refused();
    return { message_id: 42 };
  } });
  const pending = f.sender.sendTextBatch('group:1', ['hello'], {
    beforeSend() { f.events.push('guard'); },
    onTransportStart() { f.events.push('start'); }
  });
  await flush();
  assert.equal(f.calls.length, 1);
  t.mock.timers.tick(1500);
  const result = await pending;
  assert.equal(result.sent[0].messageId, 42);
  assert.equal(f.calls.length, 2);
  assert.equal(f.rows.length, 1);
  assert.equal(f.rows[0].state, 'sent');
  assert.equal(f.appended.length, 1);
  assert.deepEqual(f.events.slice(-6), ['guard', 'start', 'send', 'guard', 'start', 'send']);
});

test('连续 definite 失败只重试一次，最终 failed', async t => {
  const f = fixture({ transport: async () => { throw refused(); } });
  const pending = capture(f.sender.sendTextBatch('group:1', ['hello']));
  await flush();
  t.mock.timers.tick(1500);
  assert.equal((await pending).error.outcome, 'failed');
  assert.equal(f.calls.length, 2);
  assert.equal(f.rows[0].state, 'failed');
});

for (const [name, makeError] of [
  ['reset', () => new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })],
  ['timeout', () => new Error('Request timeout')],
  ['HTTP 502', () => new Error('HTTP 502 Bad Gateway')],
  ['explicit unknown', () => Object.assign(refused(), { outcome: 'unknown' })]
]) {
  test(`${name} 结果未知：不重试，保留 unknown 并阻止同 run 后续发送`, async t => {
    const f = fixture({ transport: async () => { throw makeError(); } });
    await assert.rejects(f.sender.sendTextBatch('group:1', ['hello'], { runId: 'r' }));
    t.mock.timers.tick(3000);
    await flush();
    assert.equal(f.calls.length, 1);
    assert.equal(f.rows[0].state, 'unknown');
    assert.equal(f.incidents[0].outcome, 'unknown');
    await assert.rejects(f.sender.sendForwardCard('group:1', [], { runId: 'r' }), /uncertain/);
    assert.equal(f.calls.length, 1);
    assert.equal(f.rows.length, 1);
  });
}

test('共享传输边界保留 gameScoped 私聊豁免，deny 撤权仍拦重试', async t => {
  cfg.allow.private = [];
  const f = fixture({ transport: async () => { throw refused(); } });
  const pending = capture(f.sender.sendTextBatch('private:2', ['hello'], { gameScoped: true }));
  await flush();
  assert.equal(f.calls.length, 1, 'gameScoped 首次发送仍通过');
  cfg.deny.private = ['2'];
  t.mock.timers.tick(1500);
  const { error } = await pending;
  assert.match(error.message, /deny/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.rows[0].state, 'failed');
});

test('重试等待跨越活跃时段结束：实际传输前重新检查时间权限', async t => {
  cfg.timeControl = {
    enabled: true,
    schedule: { mode: 'custom', windows: [{ days: [1], start: '12:00', end: '12:01' }] },
    overrides: {}
  };
  t.mock.timers.tick(59_000);
  const f = fixture({ transport: async () => { throw refused(); } });
  const pending = capture(f.sender.sendTextBatch('group:1', ['hello']));
  await flush();
  assert.equal(f.calls.length, 1);
  t.mock.timers.tick(1500);
  const { error } = await pending;
  assert.match(error.message, /非活跃时间/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.rows[0].state, 'failed');
});

for (const role of ['admin', 'owner']) {
  for (const allShut of [true, 1, '1', 'true', BASE / 1000 + 600]) {
    test(`${role} 豁免全员禁言 ${allShut}，允许合法传输`, async () => {
      const f = fixture({ member: { role, shut_up_timestamp: 0 }, allShut });
      const result = await f.sender.sendTextBatch('group:1', ['hello']);
      assert.equal(result.sent.length, 1);
      assert.equal(f.calls.length, 1);
      assert.equal(f.rows[0].state, 'sent');
    });
  }

  for (const allShut of [0, true, BASE / 1000 + 1200]) {
    test(`${role} 独立成员禁言仍拦截（全员禁言=${allShut}）`, async () => {
      const f = fixture({ member: { role, shut_up_timestamp: BASE / 1000 + 300 }, allShut });
      await assert.rejects(f.sender.sendTextBatch('group:1', ['hello']), { code: 'GROUP_MUTED' });
      assert.equal(f.calls.length, 0);
      assert.equal(f.rows.length, 0);
    });
  }
}

for (const role of ['member', undefined, 'unknown']) {
  for (const allShut of [true, BASE / 1000 + 600]) {
    test(`普通或未知角色 ${role} 全员禁言仍拦截 ${allShut}`, async () => {
      const f = fixture({ member: { role, shut_up_timestamp: 0 }, allShut });
      await assert.rejects(f.sender.sendTextBatch('group:1', ['hello']), { code: 'GROUP_MUTED' });
      assert.equal(f.calls.length, 0);
      assert.equal(f.rows.length, 0);
    });
  }
}

test('成员查询失败时仍尊重群信息全员禁言', async () => {
  const f = fixture({ allShut: true });
  f.onebot.getGroupMemberInfo = async () => { throw new Error('synthetic query failure'); };
  await assert.rejects(f.sender.sendTextBatch('group:1', ['hello']), { code: 'GROUP_MUTED' });
  assert.equal(f.calls.length, 0);
  assert.equal(f.rows.length, 0);
});

test('管理员独立禁言不因群信息查询失败而丢失', async () => {
  const f = fixture({ member: { role: 'admin', shut_up_timestamp: BASE / 1000 + 300 } });
  f.onebot.getGroupInfo = async () => { throw new Error('synthetic query failure'); };
  await assert.rejects(f.sender.sendTextBatch('group:1', ['hello']), { code: 'GROUP_MUTED' });
  assert.equal(f.calls.length, 0);
  assert.equal(f.rows.length, 0);
});

test('管理员全员禁言豁免继续使用 60 秒缓存，到期后按新角色重查', async t => {
  const member = { role: 'admin', shut_up_timestamp: 0 };
  const f = fixture({ member, allShut: true });
  let queries = 0;
  f.onebot.getGroupMemberInfo = async () => { queries++; return member; };
  await f.sender.sendTextBatch('group:1', ['first']);
  await f.sender.sendTextBatch('group:1', ['second']);
  assert.equal(queries, 1);
  member.role = 'member';
  t.mock.timers.tick(60_000);
  await assert.rejects(f.sender.sendTextBatch('group:1', ['third']), { code: 'GROUP_MUTED' });
  assert.equal(queries, 2);
  assert.equal(f.calls.length, 2);
  assert.equal(f.rows.length, 2);
});
