import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createInbox } from '../examples/plugins/bilibili-lite/inbox.mjs';

const range = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => String(BigInt(first) + BigInt(i)));

// 全部接口、存储和投递均为进程内假实现，不启动服务器或请求外网。
function fixture({ baseline = '100', initialized = true } = {}) {
  let time = 1_800_000_000_000;
  let saved = initialized ? { initialized: true, cursors: { '7': baseline } } : null;
  let latest = baseline;
  let history = [];
  let historyReply = null;
  let failStorage = false;
  const requests = [], delivered = new Map();
  const settings = { receiveEnabled: true, receiveUids: '7' };
  const inbox = createInbox({
    now: () => time,
    getSettings: () => settings,
    navIdentity: async () => ({ isLogin: true, mid: '42' }),
    callHost: async (method, params) => {
      if (method === 'cap.storage.get') return { value: structuredClone(saved) };
      assert.equal(method, 'cap.storage.set');
      if (failStorage) throw new Error('fake storage failure');
      saved = structuredClone(params.value);
      return { ok: true };
    },
    httpJson: async (url, options) => {
      assert.equal(options.auth, true);
      const target = new URL(url);
      if (target.pathname.endsWith('/get_sessions')) return { data: { session_list: [
        { talker_id: '7', session_type: 1, last_msg: { msg_seqno: latest } }
      ] } };
      assert.ok(target.pathname.endsWith('/fetch_session_msgs'));
      const query = target.searchParams;
      assert.equal(query.get('talker_id'), '7');
      assert.equal(query.get('session_type'), '1');
      const begin = BigInt(query.get('begin_seqno') || 0);
      const end = query.has('end_seqno') ? BigInt(query.get('end_seqno')) : null;
      const remaining = history.filter(m => BigInt(m.msg_seqno) > begin && (end === null || BigInt(m.msg_seqno) < end))
        .sort((a, b) => BigInt(a.msg_seqno) > BigInt(b.msg_seqno) ? -1 : 1);
      const rows = remaining.slice(0, Number(query.get('size')));
      const normal = { data: { messages: rows, has_more: Number(rows.length < remaining.length),
        min_seqno: rows.at(-1)?.msg_seqno ?? '18446744073709551615', max_seqno: rows[0]?.msg_seqno ?? '0' } };
      requests.push(target);
      return historyReply ? historyReply({ target, normal, index: requests.length }) : normal;
    }
  });
  return {
    inbox, requests, delivered, settings,
    saved: () => structuredClone(saved),
    setReply: reply => { historyReply = reply; },
    failStorage: value => { failStorage = value; },
    setHistory: (seqs, transform = m => m) => {
      history = seqs.map(seq => transform({ msg_seqno: seq, sender_uid: '7', msg_type: 1, msg_status: 0,
        timestamp: time / 1000, content: JSON.stringify({ content: `消息${seq}` }) }));
      latest = seqs.at(-1) ?? baseline;
    },
    poll: async () => { time += 60000; return inbox.poll(); },
    deliver: async (batch, failAfter = Infinity) => {
      let count = 0;
      for (const event of batch.events) {
        if (count++ === failAfter) throw new Error('fake delivery failure');
        delivered.set(`${batch.account}:${event.mid}:${event.seqno}`, event.seqno);
      }
      await inbox.ack(batch.checkpoint);
    }
  };
}

test('两次轮询之间新增 101..160：回翻取全，按 20 条递增投递，ACK 不越过批次', async () => {
  const f = fixture({ initialized: false });
  assert.equal((await f.poll()).initialized, true);
  assert.equal(f.saved().cursors['7'], '100');
  assert.equal(f.requests.length, 0, '初始化只设基线，不拉取历史');
  f.setHistory(range(101, 160));
  for (const start of [101, 121, 141]) {
    const before = f.saved();
    const batch = await f.poll();
    assert.deepEqual(batch.events.map(e => e.seqno), range(start, start + 19));
    assert.deepEqual(f.saved(), before, '投递及 ACK 前不能提交游标');
    await f.deliver(batch);
    assert.equal(f.saved().cursors['7'], String(start + 19));
  }
  assert.deepEqual([...f.delivered.values()], range(101, 160));
  assert.equal(f.requests[0].searchParams.get('begin_seqno'), '100');
  assert.equal(f.requests[1].searchParams.get('end_seqno'), '111');
  assert.equal(f.requests[1].searchParams.get('begin_seqno'), '100');
  const count = f.requests.length;
  assert.deepEqual((await f.poll()).events, []);
  assert.equal(f.requests.length, count, '游标追平后不再抓历史');
});

for (const count of [1, 20, 21, 49, 50, 51, 100]) {
  test(`分页/投递边界 ${count} 条没有遗漏或重复`, async () => {
    const f = fixture();
    f.setHistory(range(101, 100 + count));
    for (let i = 0; i < Math.ceil(count / 20); i += 1) {
      const batch = await f.poll();
      assert.ok(batch.events.length <= 20);
      assert.equal(batch.events[0].seqno, String(101 + i * 20));
      await f.deliver(batch);
    }
    assert.deepEqual([...f.delivered.values()], range(101, 100 + count));
    assert.equal(f.saved().cursors['7'], String(100 + count));
  });
}

test('超过安全整数的序号用字符串分页和 checkpoint，不发生舍入', async () => {
  const baseline = 18446744073709551000n;
  const seqs = Array.from({ length: 60 }, (_, i) => String(baseline + BigInt(i + 1)));
  const f = fixture({ baseline: String(baseline) });
  f.setHistory(seqs);
  for (let i = 0; i < 3; i += 1) await f.deliver(await f.poll());
  assert.deepEqual([...f.delivered.values()], seqs);
  assert.equal(f.requests[1].searchParams.get('end_seqno'), String(baseline + 11n));
  assert.equal(f.saved().cursors['7'], String(baseline + 60n));
});

test('页边界重叠、页内重复和乱序仍按 seq 去重递增投递', async () => {
  const f = fixture();
  f.setHistory(range(101, 160));
  let boundary;
  f.setReply(({ target, normal }) => {
    if (!target.searchParams.has('end_seqno')) {
      boundary = normal.data.messages.at(-1);
      return normal;
    }
    normal.data.messages.reverse();
    normal.data.messages.push(boundary, normal.data.messages[0]);
    return normal;
  });
  for (let i = 0; i < 3; i += 1) await f.deliver(await f.poll());
  assert.deepEqual([...f.delivered.values()], range(101, 160));
});

test('不用错误的 min_seqno 跳页，以实际返回的最早 seq 回翻', async () => {
  const f = fixture();
  f.setHistory(range(101, 160));
  f.setReply(({ normal }) => ({ data: { ...normal.data, min_seqno: '1' } }));
  const batch = await f.poll();
  assert.deepEqual(batch.events.map(e => e.seqno), range(101, 120));
  assert.equal(f.requests[1].searchParams.get('end_seqno'), '111');
});

test('第二页故障不生成部分投递或改 checkpoint，恢复后从 101 开始', async () => {
  const f = fixture();
  f.setHistory(range(101, 160));
  f.setReply(({ target, normal }) => {
    if (target.searchParams.has('end_seqno')) throw new Error('fake HTTP failure');
    return normal;
  });
  await assert.rejects(() => f.poll(), /fake HTTP failure/);
  assert.equal(f.saved().cursors['7'], '100');
  assert.equal(f.delivered.size, 0);
  await assert.rejects(() => f.inbox.ack('invented'), /无效/);
  f.setReply(null);
  const batch = await f.poll();
  assert.deepEqual(batch.events.map(e => e.seqno), range(101, 120));
  await f.deliver(batch);
  assert.equal(f.saved().cursors['7'], '120');
});

for (const fault of ['repeated', 'empty', 'missing', 'invalid', 'unsafe', 'bad-more']) {
  test(`分页异常 ${fault} 有限终止且 checkpoint 保持 100`, async () => {
    const f = fixture();
    f.setHistory(range(101, 160));
    let first;
    f.setReply(({ normal, index }) => {
      if (index === 1) { first = structuredClone(normal); return normal; }
      if (fault === 'repeated') return first;
      if (fault === 'empty') return { data: { messages: [], has_more: 0 } };
      if (fault === 'missing') return { data: { has_more: 0 } };
      if (fault === 'invalid') normal.data.messages[0] = { msg_seqno: 'broken' };
      if (fault === 'unsafe') normal.data.messages[0] = { msg_seqno: Number.MAX_SAFE_INTEGER + 1 };
      if (fault === 'bad-more') normal.data.has_more = 'unknown';
      return normal;
    });
    await assert.rejects(() => f.poll(), /自动收信/);
    assert.equal(f.requests.length, 2);
    assert.equal(f.saved().cursors['7'], '100');
    assert.equal(f.delivered.size, 0);
  });
}

test('20 页上限不跨过还没取到的最早消息，也不会无限请求', async () => {
  const f = fixture();
  f.setHistory(range(101, 1101));
  await assert.rejects(() => f.poll(), /分页达到上限/);
  assert.equal(f.requests.length, 20);
  assert.equal(f.saved().cursors['7'], '100');
  assert.equal(f.delivered.size, 0);
});

test('恰好 20 页可完成读取，但 ACK 仍只推进已投递的 20 条', async () => {
  const f = fixture();
  f.setHistory(range(101, 1100));
  const batch = await f.poll();
  assert.equal(f.requests.length, 20);
  assert.deepEqual(batch.events.map(e => e.seqno), range(101, 120));
  await f.deliver(batch);
  assert.equal(f.saved().cursors['7'], '120');
});

test('短页但 has_more=1 时继续回翻，不能按条数提前停止', async () => {
  const f = fixture();
  f.setHistory(range(101, 160));
  f.setReply(({ normal }) => {
    normal.data.messages = normal.data.messages.slice(0, 7);
    normal.data.has_more = Number(BigInt(normal.data.messages.at(-1).msg_seqno) > 101n);
    return normal;
  });
  const batch = await f.poll();
  assert.equal(f.requests.length, 9);
  assert.deepEqual(batch.events.map(e => e.seqno), range(101, 120));
});

test('缺少 has_more 时满页继续回翻，不能把满 50 条误当完整结果', async () => {
  const f = fixture();
  f.setHistory(range(101, 160));
  f.setReply(({ normal }) => {
    delete normal.data.has_more;
    return normal;
  });
  const batch = await f.poll();
  assert.equal(f.requests.length, 2);
  assert.deepEqual(batch.events.map(e => e.seqno), range(101, 120));
});

test('投递中途失败不 ACK：重投后按 ID 去重，最终收全 101..160', async () => {
  const f = fixture();
  f.setHistory(range(101, 160));
  const first = await f.poll();
  await assert.rejects(() => f.deliver(first, 5), /fake delivery failure/);
  assert.equal(f.saved().cursors['7'], '100');
  for (let i = 0; i < 3; i += 1) await f.deliver(await f.poll());
  assert.deepEqual([...f.delivered.values()], range(101, 160));
  assert.equal(f.saved().cursors['7'], '160');
  await assert.rejects(() => f.inbox.ack(first.checkpoint), /无效/);
});

test('ACK 存储故障保留同一 checkpoint 供重试，后续分页故障也不破坏已有提案', async () => {
  const f = fixture();
  f.setHistory(range(101, 160));
  const batch = await f.poll();
  f.failStorage(true);
  await assert.rejects(() => f.inbox.ack(batch.checkpoint), /fake storage failure/);
  assert.equal(f.saved().cursors['7'], '100');
  f.setReply(() => { throw new Error('fake HTTP failure'); });
  await assert.rejects(() => f.poll(), /fake HTTP failure/);
  assert.equal(f.saved().cursors['7'], '100');
  f.failStorage(false);
  await f.inbox.ack(batch.checkpoint);
  assert.equal(f.saved().cursors['7'], '120');
  await assert.rejects(() => f.inbox.ack(batch.checkpoint), /无效/);
});

test('过滤撤回/自身/非文字后，每批上限仍保留下一条待投递消息', async () => {
  const f = fixture();
  f.setHistory(range(101, 160), m => {
    if (m.msg_seqno === '102') m.msg_status = 1;
    if (m.msg_seqno === '103') m.sender_uid = '42';
    if (m.msg_seqno === '104') m.msg_type = 2;
    return m;
  });
  const first = await f.poll();
  assert.deepEqual(first.events.map(e => e.seqno), ['101', ...range(105, 123)]);
  await f.deliver(first);
  assert.equal(f.saved().cursors['7'], '123');
  for (let i = 0; i < 2; i += 1) await f.deliver(await f.poll());
  assert.deepEqual([...f.delivered.values()], ['101', ...range(105, 160)]);
  assert.equal(f.saved().cursors['7'], '160');
});
