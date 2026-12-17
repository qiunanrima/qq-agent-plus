import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { createChromiumWorkerServer } from '../src/web-fetch-browser/chromium-worker.js';
import { closeSession, hasSession, retainSession } from '../src/web-fetch-browser/browser-session.js';

async function startWorker(t, options) {
  const server = createChromiumWorkerServer(options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function post(url, path, body = 'https://example.invalid/') {
  return new Promise((resolve, reject) => {
    const request = http.request(url + path, { method: 'POST' }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ statusCode: response.statusCode, body: text }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

test('Chromium worker reports request timeout and its current stage', async t => {
  const url = await startWorker(t, {
    requestTimeoutMs: 25,
    renderRequest: (_input, signal, setStage) => {
      setStage('snapshot');
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
  });
  const result = await post(url, '/render');
  assert.equal(result.statusCode, 504);
  assert.equal(result.body, 'Chromium request timed out');
});

test('Chromium worker releases its busy slot when a request body stalls past the deadline', async t => {
  let renderCalls = 0;
  const url = await startWorker(t, {
    requestTimeoutMs: 25,
    renderRequest: async () => {
      renderCalls += 1;
      return 'unexpected';
    }
  });
  const partial = http.request(url + '/render', { method: 'POST' });
  partial.on('error', () => {});
  partial.write('https://');
  await new Promise(resolve => setTimeout(resolve, 50));
  const result = await post(url, '/render');
  assert.deepEqual(result, { statusCode: 200, body: 'unexpected' });
  assert.equal(renderCalls, 1);
});

test('Chromium worker exposes a busy response instead of an empty generic error', async t => {
  let markStarted;
  let releaseRender;
  const started = new Promise(resolve => { markStarted = resolve; });
  const waiting = new Promise(resolve => { releaseRender = resolve; });
  const url = await startWorker(t, {
    requestTimeoutMs: 1000,
    renderRequest: async () => {
      markStarted();
      await waiting;
      return 'ok';
    }
  });
  const firstRequest = post(url, '/render');
  await started;
  const second = await post(url, '/render');
  assert.equal(second.statusCode, 503);
  assert.equal(second.body, 'Chromium worker busy');
  releaseRender();
  assert.deepEqual(await firstRequest, { statusCode: 200, body: 'ok' });
});

test('Chromium worker returns a non-sensitive error response for internal failures', async t => {
  const url = await startWorker(t, {
    renderRequest: async (_input, _signal, setStage) => {
      setStage('navigate');
      throw new Error('navigation failed at https://example.invalid/private-path');
    }
  });
  const result = await post(url, '/render');
  assert.equal(result.statusCode, 502);
  assert.equal(result.body, 'Chromium request failed');
});

test('resume failures request a fresh snapshot without exposing or evicting another task', async t => {
  const url = await startWorker(t, {});
  const pageUrl = 'https://example.invalid/private-path';
  const owner = 'local-fixture-owner';
  const resume = (who, target = pageUrl, steps = []) => post(url, '/browse', JSON.stringify({
    url: target, owner: who, steps, resume: true
  }));
  const recovery = {
    statusCode: 409,
    body: 'Browser session unavailable for this request; open a fresh snapshot with resume=false and steps=[]'
  };
  assert.deepEqual(await resume(owner), recovery);
  let closed = false;
  let disposals = 0;
  retainSession({
    owner, browser: { isConnected: () => true },
    page: { url: () => pageUrl, isClosed: () => closed,
      locator: () => ({ ariaSnapshot: async () => 'redirected snapshot' }) },
    dispose: async () => { disposals++; }
  });
  t.after(closeSession);
  assert.deepEqual(await resume('another-owner'), recovery);
  const otherUrl = 'https://example.invalid/other-path';
  const snapshot = await resume(owner, otherUrl);
  assert.equal(snapshot.statusCode, 200, 'a read-only snapshot can discover the current URL after a redirect');
  assert.equal(JSON.parse(snapshot.body).url, pageUrl);
  assert.deepEqual(await resume(owner, otherUrl, [{ role: 'button', name: 'unused', action: 'click' }]), recovery);
  assert.equal(disposals, 0);
  assert.equal(hasSession(), true);
  closed = true;
  assert.deepEqual(await resume(owner), recovery);
  assert.equal(disposals, 1);
  assert.equal(hasSession(), false);

  // A tab can also disappear after the resume check while a snapshot is pending.
  closed = false;
  retainSession({
    owner, browser: { isConnected: () => true },
    page: {
      url: () => pageUrl, isClosed: () => closed,
      locator: () => ({ ariaSnapshot: async () => {
        closed = true;
        throw new Error('fixture: page closed during snapshot');
      } })
    },
    dispose: async () => { disposals++; }
  });
  assert.deepEqual(await resume(owner), recovery);
  assert.equal(disposals, 2);
  assert.equal(hasSession(), false);
});
