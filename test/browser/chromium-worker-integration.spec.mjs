import { test, expect, chromium } from '@playwright/test';
import http from 'node:http';
import { once } from 'node:events';
import { createChromiumWorkerServer } from '../../src/web-fetch-browser/chromium-worker.js';

const cleanups = [];
test.afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function closeServer(server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

function createFixtureProxy(fixturePort, { holdRequests = false } = {}) {
  const incomingRequest = deferred();
  const sockets = new Set();
  const server = http.createServer((request, response) => {
    const target = new URL(request.url);
    if (target.hostname !== 'fixture.test' || Number(target.port) !== fixturePort) {
      response.writeHead(403).end();
      return;
    }
    incomingRequest.resolve();
    if (holdRequests) return;
    const upstream = http.request({
      hostname: '127.0.0.1',
      port: fixturePort,
      path: target.pathname + target.search,
      method: request.method,
      headers: { ...request.headers, host: `127.0.0.1:${fixturePort}` }
    }, incoming => {
      response.writeHead(incoming.statusCode, incoming.headers);
      incoming.pipe(response);
    });
    upstream.on('error', () => response.destroy());
    response.on('close', () => upstream.destroy());
    request.pipe(upstream);
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return {
    incomingRequest: incomingRequest.promise,
    async open() {
      const port = await listen(server);
      let closed = false;
      return {
        url: `http://127.0.0.1:${port}`,
        async close() {
          if (closed) return;
          closed = true;
          for (const socket of sockets) socket.destroy();
          await new Promise(resolve => server.close(resolve));
        }
      };
    }
  };
}

function makeRenderOptions(fixturePort, proxy, browserState) {
  return {
    validateTarget: async raw => {
      const url = new URL(raw);
      if (url.protocol !== 'http:' || url.hostname !== 'fixture.test' || Number(url.port) !== fixturePort) {
        throw new Error('Integration fixture URL rejected');
      }
      return { url };
    },
    createProxy: async () => {
      browserState.proxyCreated += 1;
      const instance = await proxy.open();
      const originalClose = instance.close;
      instance.close = async () => {
        await originalClose();
        browserState.proxyClosed += 1;
        browserState.proxyClosedSignal.resolve();
      };
      return instance;
    },
    launchBrowser: async options => {
      const browser = await chromium.launch({
        ...options,
        executablePath: chromium.executablePath(),
        chromiumSandbox: false
      });
      browserState.browserLaunched += 1;
      browser.on('disconnected', () => {
        browserState.browserClosed += 1;
        browserState.browserClosedSignal.resolve();
      });
      return browser;
    }
  };
}

async function startWorker(renderOptions, requestTimeoutMs) {
  const server = createChromiumWorkerServer({ renderOptions, requestTimeoutMs, idleTimeoutMs: 60_000 });
  const port = await listen(server);
  cleanups.push(() => closeServer(server));
  return `http://127.0.0.1:${port}`;
}

function requestWorker(url, body) {
  return new Promise((resolve, reject) => {
    const request = http.request(`${url}/browse`, { method: 'POST' }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ statusCode: response.statusCode, body: text }));
    });
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
}

function makeBrowserState() {
  return {
    browserLaunched: 0,
    browserClosed: 0,
    proxyCreated: 0,
    proxyClosed: 0,
    browserClosedSignal: deferred(),
    proxyClosedSignal: deferred()
  };
}

test('real Chromium worker completes a valid eight-step task after the former 15-second deadline', async () => {
  const fixture = http.createServer((_request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><main><button data-step="1">Step 1</button><p id="status">Ready</p></main><script>
      document.body.addEventListener('click', event => {
        const current = Number(event.target.dataset.step || 0);
        if (!current) return;
        document.querySelector('#status').textContent = current === 8 ? 'Completed step 8' : 'Completed step ' + current;
        if (current < 8) setTimeout(() => {
          const next = document.createElement('button');
          next.dataset.step = String(current + 1);
          next.textContent = 'Step ' + (current + 1);
          document.querySelector('main').append(next);
        }, 2100);
      });
    </script>`);
  });
  const fixturePort = await listen(fixture);
  cleanups.push(() => closeServer(fixture));
  const proxy = createFixtureProxy(fixturePort);
  const state = makeBrowserState();
  const workerUrl = await startWorker(makeRenderOptions(fixturePort, proxy, state));
  const startedAt = Date.now();
  const result = await requestWorker(workerUrl, {
    url: `http://fixture.test:${fixturePort}/`,
    steps: Array.from({ length: 8 }, (_, index) => ({
      role: 'button', name: `Step ${index + 1}`, action: 'click'
    }))
  });
  const elapsedMs = Date.now() - startedAt;
  expect(result.statusCode).toBe(200);
  expect(JSON.parse(result.body)).toMatchObject({ body: expect.stringContaining('Completed step 8') });
  expect(elapsedMs).toBeGreaterThan(15_000);
  expect(state).toMatchObject({ browserLaunched: 1, browserClosed: 1, proxyCreated: 1, proxyClosed: 1 });
});

test('cancelled real Chromium navigation closes the browser and proxy resources', async () => {
  const fixture = http.createServer(() => {});
  const fixturePort = await listen(fixture);
  cleanups.push(() => closeServer(fixture));
  const proxy = createFixtureProxy(fixturePort, { holdRequests: true });
  const state = makeBrowserState();
  const workerUrl = await startWorker(makeRenderOptions(fixturePort, proxy, state));

  let workerLog = '';
  const originalWarn = console.warn;
  console.warn = (...args) => { workerLog += args.join(' '); };
  try {
    const request = http.request(`${workerUrl}/browse`, { method: 'POST' });
    request.on('error', () => {});
    request.end(JSON.stringify({
      url: `http://fixture.test:${fixturePort}/`,
      owner: 'cancelled-task',
      steps: [{ role: 'button', name: 'Never reached', action: 'click' }]
    }));
    await proxy.incomingRequest;
    // Only the fixture navigation can release this signal; Chromium background
    // requests must not cancel the task during context/page creation.
    request.destroy();

    await Promise.all([state.browserClosedSignal.promise, state.proxyClosedSignal.promise]);
    expect(state).toMatchObject({ browserLaunched: 1, browserClosed: 1, proxyCreated: 1, proxyClosed: 1 });
    await expect.poll(() => workerLog).toContain('cancelled status=502 stage=navigate');
  } finally {
    console.warn = originalWarn;
  }
});

test('worker deadline returns 504 and closes real Chromium and proxy resources', async () => {
  const fixture = http.createServer(() => {});
  const fixturePort = await listen(fixture);
  cleanups.push(() => closeServer(fixture));
  const proxy = createFixtureProxy(fixturePort, { holdRequests: true });
  const state = makeBrowserState();
  const workerUrl = await startWorker(makeRenderOptions(fixturePort, proxy, state), 3_000);

  let workerLog = '';
  const originalWarn = console.warn;
  console.warn = (...args) => { workerLog += args.join(' '); };
  try {
    const result = await requestWorker(workerUrl, {
      url: `http://fixture.test:${fixturePort}/`,
      steps: [{ role: 'button', name: 'Never reached', action: 'click' }]
    });
    expect(result).toEqual({ statusCode: 504, body: 'Chromium request timed out' });
    await Promise.all([state.browserClosedSignal.promise, state.proxyClosedSignal.promise]);
    expect(state).toMatchObject({ browserLaunched: 1, browserClosed: 1, proxyCreated: 1, proxyClosed: 1 });
    expect(workerLog).toContain('timed-out status=504 stage=');
  } finally {
    console.warn = originalWarn;
  }
});
