import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../examples/plugins/hot-topics/index.mjs', import.meta.url), 'utf8');
const ids = Array.from({ length: 25 }, (_, index) => index + 101);
const json = (value) => ({ status: 200, body: JSON.stringify(value) });
const item = (id) => ({ id, title: `Story ${id}`, score: id, descendants: 3, by: 'tester' });
const turn = () => new Promise((resolve) => setImmediate(resolve));
const codedError = (code) => Object.assign(new Error(`fake ${code}`), { code });

// 原插件在 VM 中运行，cap.http.request 完全由内存 fake 响应；不启动服务器或访问网络。
function fixture({ detail = (id) => json(item(id)), top = () => json(ids) } = {}) {
  const requests = [], completed = [];
  let active = 0, maxActive = 0, busy = 0, plugin;
  const http = async (params) => {
    requests.push(params);
    if (active >= 4) { busy++; throw codedError('E_BUSY'); }
    maxActive = Math.max(maxActive, ++active);
    try {
      assert.equal(params.method, 'GET');
      const url = new URL(params.url);
      assert.equal(url.origin, 'https://hn.invalid');
      if (url.pathname === '/v0/topstories.json') return await top();
      const match = /^\/v0\/item\/(\d+)\.json$/.exec(url.pathname);
      assert.ok(match, `unexpected fake HTTP URL: ${url}`);
      const id = Number(match[1]);
      // 每批靠后的详情先完成，验证汇总没有按响应先后重排榜单。
      for (let count = 0; count < 4 - (id - ids[0]) % 4; count++) await turn();
      const result = await detail(id);
      completed.push(id);
      return result;
    } finally { active--; }
  };
  const fakeProcess = {
    stdin: { on() {}, setEncoding() {} },
    stdout: { write(line) {
      const request = JSON.parse(line);
      assert.equal(request.method, 'cap.http.request');
      Promise.resolve().then(() => http(request.params)).then(
        (result) => plugin.reply(request.id, result),
        (error) => plugin.reply(request.id, null, error)
      );
      return true;
    } }
  };
  plugin = vm.runInNewContext(`${source}\n({
    list: tools.list,
    configure(value) { settings = value; },
    reply(id, result, error) {
      const entry = pending.get(id);
      pending.delete(id);
      if (error) entry.reject(error); else entry.resolve(result);
    }
  })`, { process: fakeProcess, Buffer });
  plugin.configure({ hnApiBase: 'https://hn.invalid/v0/' });
  return {
    ...plugin, requests, completed,
    get maxActive() { return maxActive; },
    get busy() { return busy; },
    get active() { return active; }
  };
}

for (const limit of [1, 5, 20]) {
  test(`HN ${limit} 条完整返回，详情并发不超过 4，乱序响应保持榜单顺序`, async () => {
    const fake = fixture();
    const result = await fake.list({ source: 'hn', limit });
    assert.equal(result.source, 'hn');
    assert.deepEqual(Array.from(result.items, (entry) => entry.title), ids.slice(0, limit).map((id) => `Story ${id}`));
    assert.equal(result.items[0].url, `https://news.ycombinator.com/item?id=${ids[0]}`);
    assert.equal(fake.requests.length, 1 + limit, '只请求榜单和前 limit 条详情，每条一次');
    assert.equal(new Set(fake.requests.map((request) => request.url)).size, 1 + limit);
    assert.equal(fake.maxActive, Math.min(4, limit));
    assert.equal(fake.busy, 0);
    assert.equal(fake.active, 0);
    if (limit > 1) assert.notDeepEqual(fake.completed, ids.slice(0, limit));
    assert.doesNotMatch(result.note, /失败/);
  });
}

test('HN 网络、HTTP、JSON 与空详情失败保留其余排序，明确部分失败且不补抓或重试', async () => {
  const failed = new Set([102, 103, 105, 106]);
  const fake = fixture({ detail(id) {
    if (id === 102) throw codedError('ETIMEDOUT');
    if (id === 103) return { status: 503, body: '' };
    if (id === 105) return { status: 200, body: '<html>' };
    return json(id === 106 ? null : item(id));
  } });
  const result = await fake.list({ source: 'hn', limit: 20 });
  assert.deepEqual(Array.from(result.items, (entry) => entry.title), ids.slice(0, 20)
    .filter((id) => !failed.has(id)).map((id) => `Story ${id}`));
  assert.match(result.note, /4 条详情获取失败/);
  assert.equal(fake.requests.length, 21);
  assert.equal(fake.maxActive, 4);
  assert.equal(fake.busy, 0);
});

test('HN 全部详情失败返回明确错误，请求次数仍有界', async () => {
  const fake = fixture({ detail() { throw codedError('ECONNRESET'); } });
  const result = await fake.list({ source: 'hn', limit: 20 });
  assert.match(result.error, /一条都没取到/);
  assert.equal(result.items, undefined);
  assert.equal(fake.requests.length, 21);
  assert.equal(fake.maxActive, 4);
});

for (const code of ['E_BUSY', 'E_RATE_LIMIT', 'E_CANCELLED', 'E_ABORTED', 'ABORT_ERR', 'RUN_CANCELLED', 'AbortError']) {
  test(`HN ${code} 原样失败，停止后续批次，不自动重试`, async () => {
    const error = code === 'AbortError' ? Object.assign(new Error('cancelled'), { name: code }) : codedError(code);
    const fake = fixture({ detail(id) { if (id === 104) throw error; return json(item(id)); } });
    await assert.rejects(() => fake.list({ source: 'hn', limit: 20 }), (actual) => actual === error);
    // 让已发出的同批请求全部结算，确认后台不会继续下一批。
    for (let count = 0; count < 6; count++) await turn();
    assert.equal(fake.requests.length, 5);
    assert.equal(fake.maxActive, 4);
    assert.equal(fake.active, 0);
  });
}

test('HN 榜单失败和坏 limit 都不发详情请求', async () => {
  const fake = fixture({ top: () => ({ status: 503, body: '' }) });
  assert.match((await fake.list({ source: 'hn', limit: 20 })).error, /HTTP 503/);
  assert.equal(fake.requests.length, 1);
  for (const limit of [0, 21, 1.5, 'invalid']) {
    assert.match((await fake.list({ source: 'hn', limit })).error, /limit/);
  }
  assert.equal(fake.requests.length, 1);
});
