import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { renderChromiumDocument } from '../src/web-fetch-browser/chromium-client.js';
import {
  CHROMIUM_CLIENT_TIMEOUT_MS,
  CHROMIUM_REQUEST_TIMEOUT_MS,
  HTTP_FETCH_TOTAL_TIMEOUT_MS,
  WEB_FETCH_TOTAL_TIMEOUT_MS
} from '../src/web-fetch-browser/timeouts.js';

function mockRequest(statusCode, responseText) {
  let sentBody;
  const requestImpl = (_options, onResponse) => {
    const request = new EventEmitter();
    request.end = (body) => {
      sentBody = body;
      const response = new PassThrough();
      response.statusCode = statusCode;
      queueMicrotask(() => {
        onResponse(response);
        response.end(responseText);
      });
    };
    return request;
  };
  return { requestImpl, get sentBody() { return sentBody; } };
}

test('browser caller deadline leaves time for the Chromium worker to report its own timeout', () => {
  assert.ok(WEB_FETCH_TOTAL_TIMEOUT_MS > CHROMIUM_REQUEST_TIMEOUT_MS);
  assert.equal(HTTP_FETCH_TOTAL_TIMEOUT_MS, 20_000);
  assert.equal(CHROMIUM_REQUEST_TIMEOUT_MS, 45_000);
  assert.ok(CHROMIUM_CLIENT_TIMEOUT_MS > CHROMIUM_REQUEST_TIMEOUT_MS);
  assert.ok(WEB_FETCH_TOTAL_TIMEOUT_MS > HTTP_FETCH_TOTAL_TIMEOUT_MS + CHROMIUM_CLIENT_TIMEOUT_MS);
});

test('Chromium client preserves worker busy and timeout statuses', async () => {
  for (const [status, text, expected] of [
    [503, 'Chromium worker busy', /HTTP 503\): Chromium worker busy/],
    [504, 'Chromium request timed out', /HTTP 504\): Chromium request timed out/]
  ]) {
    const mock = mockRequest(status, text);
    await assert.rejects(renderChromiumDocument('https://example.invalid/', {
      socketPath: '/tmp/browser-worker.sock', signal: new AbortController().signal, requestImpl: mock.requestImpl
    }), expected);
    assert.equal(mock.sentBody, 'https://example.invalid/');
  }
});

test('Chromium client parses a successful browser interaction response', async () => {
  const result = { url: 'https://example.invalid/results', body: 'Search results' };
  const mock = mockRequest(200, JSON.stringify(result));
  const actual = await renderChromiumDocument('https://example.invalid/', {
    socketPath: '/tmp/browser-worker.sock',
    signal: new AbortController().signal,
    steps: [],
    owner: 'test-owner',
    requestImpl: mock.requestImpl
  });
  assert.deepEqual(actual, result);
  assert.deepEqual(JSON.parse(mock.sentBody), {
    url: 'https://example.invalid/', steps: [], owner: 'test-owner'
  });
});
