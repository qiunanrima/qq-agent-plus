import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { removeTestDir } from './helpers/remove-test-dir.mjs';

const tempParent = process.platform === 'win32' ? path.join(os.tmpdir(), 'opencode') : os.tmpdir();
fs.mkdirSync(tempParent, { recursive: true });
const root = fs.mkdtempSync(path.join(tempParent, 'qq-pricing-generation-'));
const originalDataDir = process.env.QQ_AGENT_DATA_DIR;
process.env.QQ_AGENT_DATA_DIR = root;
const feed = await import('../src/pricing/price-feed.js');
const channel = await import('../src/pricing/channel-prices.js');
const prices = await import('../src/pricing/model-prices.js');
const config = await import('../src/core/config.js');
// Start with current defaults, avoiding an unrelated legacy migration's
// deferred config save outliving the response-generation fixtures.
config.setRuntimeConfig(structuredClone(config.DEFAULT_CONFIG));

after(async () => {
  feed.initPriceFeed('none');
  channel.initChannelPrices([]);
  await removeTestDir(root);
  if (originalDataDir === undefined) delete process.env.QQ_AGENT_DATA_DIR;
  else process.env.QQ_AGENT_DATA_DIR = originalDataDir;
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const payload = (amount) => ({ prices: { 'generation-model': { in: amount, out: amount * 2 } } });
const response = (amount) => ({ ok: true, json: async () => payload(amount) });
const fetchPrice = (amount) => async () => response(amount);
const readCache = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const setFeeds = (items) => config.updateConfig({ api: { channelPriceFeeds: items } });
const channelPrice = (vendor) => prices.resolveModelPrice('generation-model', {}, null, { vendor });
const probeResult = (amount, url = 'https://probe.example/api/pricing') => ({
  ok: true, prices: payload(amount).prices, sourceUrl: url, kind: 'table', skipped: 0
});

for (const phase of ['headers', 'body', 'failure']) {
  test(`全局价格源关闭后丢弃晚到的 ${phase}，保留磁盘缓存`, async () => {
    const url = `https://${phase}.example/prices.json`;
    await feed.refreshPriceFeed(url, { fetchImpl: fetchPrice(11) });
    const before = readCache('price-feed-cache.json');
    const gate = deferred();
    const started = deferred();
    const pending = feed.refreshPriceFeed(url, {
      fetchImpl: async () => {
        if (phase !== 'body') { started.resolve(); return gate.promise; }
        return { ok: true, json: () => { started.resolve(); return gate.promise; } };
      }
    });
    await started.promise;
    feed.initPriceFeed('none');
    const disabled = feed.priceFeedStatus();
    if (phase === 'failure') gate.reject(new Error('obsolete failure'));
    else gate.resolve(phase === 'body' ? payload(99) : response(99));
    await pending;
    assert.deepEqual(feed.priceFeedStatus(), disabled);
    assert.equal(prices.resolveOfficialPrice('generation-model'), null);
    assert.equal(readCache('price-feed-cache.json'), before);
    assert.equal(disabled.count, 0);
  });
}

test('全局同 URL 关闭再启用不复用旧请求，旧成功不写缓存', async () => {
  const url = 'https://reenable.example/prices.json';
  await feed.refreshPriceFeed(url, { fetchImpl: fetchPrice(12) });
  const before = readCache('price-feed-cache.json');
  const old = deferred();
  const first = feed.refreshPriceFeed(url, { fetchImpl: () => old.promise });
  feed.initPriceFeed('none');
  const next = deferred();
  const started = deferred();
  const second = feed.refreshPriceFeed(url, { fetchImpl: () => { started.resolve(); return next.promise; } });
  assert.notEqual(first, second);
  old.resolve(response(99));
  await started.promise;
  assert.equal(prices.resolveOfficialPrice('generation-model'), null);
  assert.equal(readCache('price-feed-cache.json'), before);
  next.resolve(response(13));
  await Promise.all([first, second]);
  assert.equal(prices.resolveOfficialPrice('generation-model').in, 13);
});

test('全局换 URL 后旧成功丢弃，新请求失败仍保留先前合法价目', async () => {
  await feed.refreshPriceFeed('https://cached.example/prices.json', { fetchImpl: fetchPrice(14) });
  const before = readCache('price-feed-cache.json');
  const gate = deferred();
  const old = feed.refreshPriceFeed('https://old.example/prices.json', { fetchImpl: () => gate.promise });
  const next = feed.refreshPriceFeed('https://new.example/prices.json', {
    fetchImpl: async () => { throw new Error('new source unavailable'); }
  });
  gate.resolve(response(99));
  await Promise.all([old, next]);
  assert.equal(prices.resolveOfficialPrice('generation-model').in, 14);
  assert.equal(feed.priceFeedStatus().ok, false);
  assert.equal(feed.priceFeedStatus().sourceUrl, 'https://cached.example/prices.json');
  assert.equal(feed.priceFeedStatus().sourceStale, true);
  assert.equal(readCache('price-feed-cache.json'), before);
});

test('关闭同时废弃队列中的全局刷新，不再请求候选兜底地址', async () => {
  const gate = deferred();
  let calls = 0;
  const old = feed.refreshPriceFeed('', { fetchImpl: () => { calls++; return gate.promise; } });
  const queued = feed.refreshPriceFeed('https://queued.example/prices.json', {
    fetchImpl: async () => { calls++; return response(99); }
  });
  await feed.refreshPriceFeed('none');
  const disabled = feed.priceFeedStatus();
  gate.reject(new Error('obsolete failure'));
  await Promise.all([old, queued]);
  assert.equal(calls, 1);
  assert.deepEqual(feed.priceFeedStatus(), disabled);
});

for (const phase of ['headers', 'body', 'probe', 'failure']) {
  test(`渠道换 URL 后晚到的 ${phase} 不覆盖新表、状态和磁盘`, async () => {
    const vendor = `switch-${phase}`;
    const oldUrl = 'https://old.example/prices.json';
    const newUrl = 'https://new.example/prices.json';
    setFeeds([{ vendor, url: oldUrl }]);
    const gate = deferred();
    const started = deferred();
    let probeCalls = 0;
    const old = channel.refreshChannelFeed(vendor, oldUrl, {
      fetchImpl: async () => {
        if (phase === 'probe') throw new Error('probe needed');
        if (phase === 'body') return { ok: true, json: () => { started.resolve(); return gate.promise; } };
        started.resolve();
        return gate.promise;
      },
      probeImpl: () => { probeCalls++; started.resolve(); return gate.promise; }
    });
    await started.promise;
    setFeeds([{ vendor, url: newUrl }]);
    await channel.refreshChannelFeed(vendor, newUrl, { fetchImpl: fetchPrice(21) });
    const status = channel.channelPriceStatus();
    const before = readCache('channel-prices.json');
    if (phase === 'failure') gate.reject(new Error('obsolete failure'));
    else gate.resolve(phase === 'probe' ? probeResult(99) : phase === 'body' ? payload(99) : response(99));
    await old;
    assert.equal(channelPrice(vendor).in, 21);
    assert.deepEqual(channel.channelPriceStatus(), status);
    assert.equal(readCache('channel-prices.json'), before);
    assert.equal(probeCalls, phase === 'probe' ? 1 : 0, '旧请求失败后不应再发起探测');
  });
}

test('渠道仅修改配置 URL 也使旧响应失效，先前合法缓存继续生效', async () => {
  const vendor = 'config-only';
  const url = 'https://config-only.example/prices.json';
  setFeeds([{ vendor, url }]);
  await channel.refreshChannelFeed(vendor, url, { fetchImpl: fetchPrice(22) });
  const before = readCache('channel-prices.json');
  const gate = deferred();
  const old = channel.refreshChannelFeed(vendor, url, { fetchImpl: () => gate.promise });
  setFeeds([{ vendor, url: 'https://changed.example/prices.json' }]);
  gate.resolve(response(99));
  await old;
  assert.equal(channelPrice(vendor).in, 22);
  assert.equal(readCache('channel-prices.json'), before);
});

test('同渠道同 URL 的后发刷新优先，当前失败也不清除合法缓存', async () => {
  const vendor = 'latest-request';
  const url = 'https://latest.example/prices.json';
  setFeeds([{ vendor, url }]);
  await channel.refreshChannelFeed(vendor, url, { fetchImpl: fetchPrice(23) });
  const gate = deferred();
  const old = channel.refreshChannelFeed(vendor, url, { fetchImpl: () => gate.promise });
  await channel.refreshChannelFeed(vendor, url, {
    fetchImpl: async () => { throw new Error('current failure'); },
    probeImpl: async () => ({ ok: false, error: 'current probe failure' })
  });
  const status = channel.channelPriceStatus();
  const before = readCache('channel-prices.json');
  gate.resolve(response(99));
  await old;
  assert.equal(channelPrice(vendor).in, 23);
  assert.deepEqual(channel.channelPriceStatus(), status);
  assert.equal(status.find((item) => item.vendor === vendor).ok, false);
  assert.equal(readCache('channel-prices.json'), before);
});

test('渠道同 URL 删除再添加后旧响应不被解禁', async () => {
  const vendor = 'delete-readd';
  const url = 'https://readd.example/prices.json';
  setFeeds([{ vendor, url }]);
  const gate = deferred();
  const old = channel.refreshChannelFeed(vendor, url, { fetchImpl: () => gate.promise });
  setFeeds([]);
  channel.removeChannelFeed(vendor);
  setFeeds([{ vendor, url }]);
  await channel.refreshChannelFeed(vendor, url, { fetchImpl: fetchPrice(24) });
  const before = readCache('channel-prices.json');
  gate.resolve(response(99));
  await old;
  assert.equal(channelPrice(vendor).in, 24);
  assert.equal(readCache('channel-prices.json'), before);
});

test('配置删除后同 URL 从缓存重加，不发新请求也不接受删除前回包', async () => {
  const vendor = 'config-delete-readd';
  const url = 'https://config-readd.example/prices.json';
  const items = [{ vendor, url }];
  setFeeds(items);
  await channel.refreshChannelFeed(vendor, url, { fetchImpl: fetchPrice(27) });
  channel.initChannelPrices(items); // 新鲜缓存，不启动网络请求。
  const gate = deferred();
  const old = channel.refreshChannelFeed(vendor, url, { fetchImpl: () => gate.promise });
  setFeeds([]);
  channel.initChannelPrices([]);
  setFeeds(items);
  channel.initChannelPrices(items);
  assert.equal(channelPrice(vendor).in, 27);
  const before = readCache('channel-prices.json');
  gate.resolve(response(99));
  await old;
  assert.equal(channelPrice(vendor).in, 27);
  assert.equal(readCache('channel-prices.json'), before);
});

test('初始化配置删除也废弃未登记渠道的在途请求', async () => {
  const vendor = 'init-remove';
  setFeeds([]);
  const gate = deferred();
  const old = channel.refreshChannelFeed(vendor, 'https://init.example/prices.json', { fetchImpl: () => gate.promise });
  channel.initChannelPrices([]);
  const before = readCache('channel-prices.json');
  gate.resolve(response(99));
  await old;
  assert.equal(channel.channelPriceCounts()[vendor], undefined);
  assert.notEqual(channelPrice(vendor).source, 'channel-table');
  assert.equal(readCache('channel-prices.json'), before);
});

for (const change of ['remove', 'readd', 'configure']) {
  test(`自动探测等待期间 ${change}，旧结果不登记、不注入、不落盘`, async () => {
    const vendor = `auto-${change}`;
    setFeeds([]);
    const gate = deferred();
    let writes = 0;
    const old = channel.maybeAutoProbeChannel({
      baseUrl: 'https://auto.example/v1', vendor,
      options: {
        probeImpl: () => gate.promise,
        getConfig: config.getConfig,
        updateConfig: () => { writes++; }
      }
    });
    if (change !== 'configure') channel.removeChannelFeed(vendor);
    if (change !== 'remove') {
      const url = 'https://manual.example/prices.json';
      setFeeds([{ vendor, url }]);
      await channel.refreshChannelFeed(vendor, url, { fetchImpl: fetchPrice(25) });
    }
    const before = readCache('channel-prices.json');
    const status = channel.channelPriceStatus();
    gate.resolve(probeResult(99));
    const result = await old;
    assert.equal(result.reason, 'superseded');
    assert.equal(writes, 0);
    assert.deepEqual(channel.channelPriceStatus(), status);
    assert.equal(readCache('channel-prices.json'), before);
    if (change === 'remove') assert.notEqual(channelPrice(vendor).source, 'channel-table');
    else assert.equal(channelPrice(vendor).in, 25);
  });
}

test('自动探测回包前仅手工登记也阻止旧探测覆盖，保留其他配置', async () => {
  const vendor = 'auto-config-only';
  setFeeds([{ vendor: 'unrelated', url: 'https://unrelated.example/prices.json' }]);
  const gate = deferred();
  let writes = 0;
  const old = channel.maybeAutoProbeChannel({
    baseUrl: 'https://auto.example/v1', vendor,
    options: { probeImpl: () => gate.promise, updateConfig: () => { writes++; } }
  });
  const manual = [...config.getConfig().api.channelPriceFeeds, { vendor, url: 'https://manual.example/prices.json' }];
  setFeeds(manual);
  const before = readCache('channel-prices.json');
  gate.resolve(probeResult(99));
  assert.equal((await old).reason, 'superseded');
  assert.equal(writes, 0);
  assert.equal(channel.channelPriceCounts()[vendor], undefined);
  assert.equal(readCache('channel-prices.json'), before);
  assert.deepEqual(config.getConfig().api.channelPriceFeeds, manual);
});

test('自动探测默认读取真实配置，登记时保留已有渠道与 API 设置', async () => {
  const vendor = 'auto-default-config';
  const existing = { vendor: 'unrelated', url: 'https://unrelated.example/prices.json' };
  config.updateConfig({ api: { channelPriceFeeds: [existing], baseUrl: 'https://preserved.example/v1' } });
  const result = await channel.maybeAutoProbeChannel({
    baseUrl: 'https://auto.example/v1', vendor,
    options: { probeImpl: async () => probeResult(26) }
  });
  assert.equal(result.ok, true);
  assert.equal(channelPrice(vendor).in, 26);
  assert.deepEqual(config.getConfig().api.channelPriceFeeds[0], existing);
  assert.equal(config.getConfig().api.channelPriceFeeds[1].vendor, vendor);
  assert.equal(config.getConfig().api.baseUrl, 'https://preserved.example/v1');
});
