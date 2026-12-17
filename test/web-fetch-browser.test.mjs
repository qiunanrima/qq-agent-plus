import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import http from 'node:http';
import { createServer, request as httpRequest } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-browser-fetch-'));
process.env.QQ_AGENT_DATA_DIR = dataDir;
process.on('exit', () => fs.rmSync(dataDir, { recursive: true, force: true }));
const { getConfig, setRuntimeConfig } = await import('../src/core/config.js');
const { webFetch } = await import('../src/llm/web-search.js');
const { renderObscuraDocument } = await import('../src/web-fetch-browser/index.js');
const { openChromiumProxy } = await import('../src/web-fetch-browser/chromium-proxy.js');
const {
  normalizeWebFetchBrowserConfig, syncWebFetchBrowser, tryStartWebFetchBrowser
} = await import('../src/web-fetch-browser/config.js');

const { buildToolDefs } = await import('../src/tools/tools-core.js');

test('browser fetch is opt-in and its slot is released separately from graduation', () => {
  assert.deepEqual(normalizeWebFetchBrowserConfig(), { enabled: false, graduated: false });
  assert.deepEqual(normalizeWebFetchBrowserConfig({ enabled: 'true', graduated: true }), {
    enabled: false, graduated: true
  });
  assert.equal(tryStartWebFetchBrowser({ webFetchBrowser: { enabled: false, graduated: true } }), null);
  const enabled = { webFetchBrowser: { enabled: true, graduated: false } };
  const active = tryStartWebFetchBrowser(enabled);
  try {
    assert.equal(tryStartWebFetchBrowser(enabled), null);
    syncWebFetchBrowser({ ...enabled, webSearch: { enabled: false } });
    assert.equal(active.signal.aborted, true);
    assert.equal(tryStartWebFetchBrowser(enabled), null);
  } finally {
    active.release();
  }
  tryStartWebFetchBrowser(enabled).release();
});

test('fetch_url advertises render only while enabled and rejects private targets', async () => {
  const original = structuredClone(getConfig());
  try {
    const tool = () => buildToolDefs().find(def => def.name === 'fetch_url');
    setRuntimeConfig({ ...structuredClone(original), webFetchBrowser: { enabled: false } });
    assert.equal(tool().parameters.properties.render, undefined);
    setRuntimeConfig({ ...structuredClone(original), webFetchBrowser: { enabled: true } });
    assert.equal(tool().parameters.properties.render.type, 'boolean');
    await assert.rejects(webFetch('http://127.0.0.1/', { render: true }), /禁止访问内网/);
  } finally {
    setRuntimeConfig(original);
  }
});

test('browser resume without steps fails explicitly instead of silently fetching static HTML', async () => {
  await assert.rejects(webFetch('https://example.invalid/', { resume: true }), /Browser resume requires steps/);
});

test('interactive Chromium applies the 52s client deadline and keeps earlier caller cancellation', async (t) => {
  const original = structuredClone(getConfig());
  const oldSocket = process.env.QQ_AGENT_CHROMIUM_SOCKET;
  t.after(() => {
    setRuntimeConfig(original);
    if (oldSocket === undefined) delete process.env.QQ_AGENT_CHROMIUM_SOCKET;
    else process.env.QQ_AGENT_CHROMIUM_SOCKET = oldSocket;
  });
  setRuntimeConfig({ ...structuredClone(original), webFetchBrowser: { enabled: true } });
  process.env.QQ_AGENT_CHROMIUM_SOCKET = path.join(dataDir, 'unused.sock');
  const timers = new Map();
  t.mock.method(AbortSignal, 'timeout', ms => {
    const clock = new AbortController();
    timers.set(ms, clock);
    return clock.signal;
  });
  let expire, requests = 0;
  t.mock.method(http, 'request', ({ path: requestPath, signal }) => {
    assert.equal(requestPath, '/browse');
    requests++;
    const request = new EventEmitter();
    request.end = () => {
      signal.addEventListener('abort', () => request.emit('error', signal.reason), { once: true });
      // A fake stalled worker, with deterministic virtual time; no network or real wait.
      expire();
      if (!signal.aborted) request.emit('error', new Error('missing deadline'));
    };
    return request;
  });
  for (const source of ['renderer', 'caller', 'total']) {
    const caller = new AbortController();
    const reason = new Error(source + ' deadline');
    expire = () => (source === 'renderer' ? timers.get(52_000)
      : source === 'total' ? timers.get(80_000) : caller)?.abort(reason);
    await assert.rejects(webFetch('https://example.invalid/', { steps: [], signal: caller.signal }),
      error => error === reason);
    timers.clear();
  }
  assert.equal(requests, 3);
});

const binary = process.env.QQ_AGENT_OBSCURA_BIN;
test('Obscura renders JavaScript while the browser blocks loopback requests', {
  skip: !binary && '需要 QQ_AGENT_OBSCURA_BIN 指向官方 Obscura 二进制'
}, async (t) => {
  let loopbackRequests = 0;
  const fixture = createServer((_request, response) => {
    loopbackRequests += 1;
    response.end('local fixture');
  });
  fixture.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => fixture.close(resolve)));
  await once(fixture, 'listening');

  const localUrl = 'http://127.0.0.1:' + fixture.address().port + '/fixture';
  const html = `<!doctype html><main>加载中</main><script>
    const show = text => { document.querySelector('main').textContent = text; };
    fetch(${JSON.stringify(localUrl)}).then(() => show('unexpected'), () => show('Obscura 动态正文'));
  </script>`;
  const url = 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
  const rendered = await renderObscuraDocument(url, { binary, signal: AbortSignal.timeout(8_000) });
  assert.equal(rendered, 'Obscura 动态正文');
  assert.equal(loopbackRequests, 0);
});

test('Obscura rejects a cancelled render', {
  skip: !binary && '需要 QQ_AGENT_OBSCURA_BIN 指向官方 Obscura 二进制'
}, async () => {
  const signal = AbortSignal.timeout(200);
  await assert.rejects(renderObscuraDocument('about:blank', { binary, signal }));
  assert.equal(signal.aborted, true);
});

test('Chromium proxy rejects both an HTTP request and a CONNECT to loopback', async (t) => {
  let requests = 0;
  const target = createServer((_request, response) => { requests += 1; response.end(); });
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  t.after(() => new Promise(resolve => target.close(resolve)));
  const proxy = await openChromiumProxy(AbortSignal.timeout(3_000));
  t.after(() => proxy.close());
  const address = '127.0.0.1:' + target.address().port;
  for (const [method, path] of [['GET', 'http://' + address + '/'], ['CONNECT', address]]) {
    const status = await new Promise((resolve, reject) => {
      const outgoing = httpRequest(proxy.url, { method, path });
      outgoing.on('response', response => { response.resume(); resolve(response.statusCode); });
      outgoing.on('connect', (response, socket) => { socket.destroy(); resolve(response.statusCode); });
      outgoing.on('error', reject);
      outgoing.end();
    });
    assert.equal(status, 403);
  }
  assert.equal(requests, 0);
});
