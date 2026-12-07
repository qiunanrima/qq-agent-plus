import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { createCapabilities } from '../src/plugins/capabilities.js';
import { CAP_METHODS } from '../src/plugins/protocol.js';

// 只注入 fake sender；这些能力调用不读写数据目录、不访问网络或模型。
function setup(reply) {
  const calls = [];
  const logs = [];
  const cap = createCapabilities({
    pluginId: 'send-partial-test', dataDir: path.resolve('unused-plugin-send-data'),
    now: () => 1_700_000_000_000,
    log: (line) => logs.push(line),
    getSender: () => ({ sendTextBatch: async (...args) => {
      calls.push(args);
      if (reply instanceof Error) throw reply;
      return reply;
    } })
  });
  return { cap, calls, logs, send: (text = '甲乙丙丁') => cap.methods[CAP_METHODS.sendText]({ chatKey: 'group:123', text }) };
}

test('cap.sendText 全成功保留原返回契约，计数按实际送达段数', async () => {
  const { cap, calls, send } = setup({ sent: [{ text: '甲乙', messageId: '1' }, { text: '丙丁', messageId: '2' }], failed: [] });
  assert.deepEqual(await send(), { ok: true, chatKey: 'group:123', chars: 4 });
  assert.equal(cap.stats.sends, 2);
  assert.deepEqual(calls, [['group:123', ['甲乙丙丁'], {}]]);
});

test('cap.sendText 兼容旧 void sender 的全成功返回', async () => {
  const { cap, send } = setup(undefined);
  assert.deepEqual(await send(), { ok: true, chatKey: 'group:123', chars: 4 });
  assert.equal(cap.stats.sends, 1);
});

test('cap.sendText 部分失败只统计已送达文字并保留失败定位，不重发整篇', async () => {
  const sent = [{ text: '甲乙', messageId: '1', at: '12:00' }];
  const failed = [{ index: 1, text: '丙丁', error: 'rejected', code: 'REJECTED', outcome: 'failed' }];
  const { cap, calls, logs, send } = setup({ sent, failed });
  const result = await send();
  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'partial');
  assert.equal(result.partialFailure, true);
  assert.equal(result.chars, 2);
  assert.equal(cap.stats.sends, 1);
  assert.deepEqual(result.sent, sent);
  assert.deepEqual(result.failed, failed);
  assert.equal(result.unknown, 0);
  assert.equal(result.retryable, false);
  assert.match(result.note, /禁止全文重试/);
  assert.equal(calls.length, 1);
  assert.equal(logs.some(line => line.includes('说了一句')), false);
});

test('cap.sendText 部分 unknown 保留已送达证据，旧回执缺少 outcome 也按 unknown', async () => {
  for (const outcome of ['unknown', undefined]) {
    const { cap, calls, send } = setup({
      sent: [{ text: '甲', messageId: '1' }],
      failed: [{ index: 1, text: '乙丙丁', error: 'timeout', ...(outcome ? { outcome } : {}) }]
    });
    const result = await send();
    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'unknown');
    assert.equal(result.partialFailure, true);
    assert.equal(result.unknown, 1);
    assert.equal(result.failed[0].outcome, 'unknown');
    assert.equal(result.chars, 1);
    assert.equal(cap.stats.sends, 1);
    assert.equal(result.retryable, false);
    assert.match(result.note, /不得自动重试/);
    assert.equal(calls.length, 1);
  }
});

test('cap.sendText 混合失败与 unknown 分别报告，不能把 unknown 算作确定失败', async () => {
  const { send, cap } = setup({
    sent: [{ text: '甲', messageId: '1' }],
    failed: [
      { index: 1, text: '乙', error: 'rejected', outcome: 'failed' },
      { index: 2, text: '丙丁', error: 'timeout', outcome: 'unknown' }
    ]
  });
  const result = await send();
  assert.equal(result.outcome, 'unknown');
  assert.equal(result.unknown, 1);
  assert.deepEqual(result.failed.map(part => part.outcome), ['failed', 'unknown']);
  assert.equal(result.chars, 1);
  assert.equal(cap.stats.sends, 1);
});

test('cap.sendText 返回全失败回执时不计成功', async () => {
  const { cap, send } = setup({ sent: [], failed: [{ index: 0, text: '甲乙丙丁', error: 'rejected', outcome: 'failed' }] });
  const result = await send();
  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.partialFailure, false);
  assert.equal(result.chars, 0);
  assert.equal(cap.stats.sends, 0);
});

test('cap.sendText 发送器抛错时明确区分 failed 和 unknown 并禁止全文重试', async () => {
  for (const outcome of ['failed', 'unknown', undefined]) {
    const error = Object.assign(new Error('delivery error'), { code: 'DELIVERY_ERROR', ...(outcome ? { outcome } : {}) });
    const { cap, calls, send } = setup(error);
    const result = await send();
    assert.equal(result.ok, false);
    assert.equal(result.outcome, outcome === 'failed' ? 'failed' : 'unknown');
    assert.equal(result.failed[0].code, 'DELIVERY_ERROR');
    assert.equal(result.failed[0].error, 'delivery error');
    assert.equal(result.chars, 0);
    assert.equal(cap.stats.sends, 0);
    assert.equal(result.retryable, false);
    assert.equal(calls.length, 1);
  }
});

test('cap.sendText 空或不完整回执按 unknown 处理，保留可用已送达证据', async () => {
  for (const reply of [{ sent: [], failed: [] }, {}, { sent: [{ text: '甲', messageId: '1' }] }]) {
    const { send, cap } = setup(reply);
    const result = await send();
    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'unknown');
    assert.equal(result.unknown, 1);
    assert.equal(result.chars, reply.sent?.length ? 1 : 0);
    assert.equal(cap.stats.sends, reply.sent?.length || 0);
  }
});

test('cap.sendText 失败仍占限频额度且不会隐式重试', async () => {
  const { cap, calls, send } = setup({ sent: [], failed: [{ index: 0, text: '甲乙丙丁', outcome: 'unknown' }] });
  for (let i = 0; i < 6; i += 1) assert.equal((await send()).outcome, 'unknown');
  await assert.rejects(send, { code: 'E_RATE' });
  assert.equal(calls.length, 6);
  assert.equal(cap.stats.sends, 0);
});
