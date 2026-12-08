/* global location */
import { test, expect } from '@playwright/test';
import http from 'node:http';
import { once } from 'node:events';
import { interactWithPage, restrictBrowserRequests } from '../../src/web-fetch-browser/browser-interaction.js';
import { createChromiumWorkerServer } from '../../src/web-fetch-browser/chromium-worker.js';

test('browser task submits a GET search and returns its destination', async ({ context }) => {
  const received = [];
  const server = http.createServer((request, response) => {
    received.push(request.method + ' ' + request.url);
    response.setHeader('Content-Type', 'text/html');
    response.end(request.url === '/' ? '<form action="/results"><label>Query<input name="q"></label><button>Search</button></form>' : '<h1>Search results</h1>');
  });
  server.on('upgrade', (_request, socket) => {
    received.push('upgrade');
    socket.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await restrictBrowserRequests(context);
    const page = await context.newPage();
    const base = 'http://127.0.0.1:' + server.address().port;
    await page.goto(base);
    expect(await page.evaluate(() => fetch('/write', { method: 'POST' }).then(() => true, () => false))).toBe(false);
    await page.evaluate(() => new Promise(resolve => {
      const socket = new WebSocket(location.origin.replace('http:', 'ws:'));
      socket.onclose = () => resolve(true);
    }));
    const result = await interactWithPage(page, [
      { role: 'textbox', name: 'Query', action: 'fill', value: 'example' },
      { role: 'button', name: 'Search', action: 'click' }
    ], new AbortController().signal);
    expect(result.url).toBe(base + '/results?q=example');
    expect(result.body).toContain('Search results');
    expect(received).toContain('GET /results?q=example');
    expect(received).not.toContain('POST /write');
    expect(received).not.toContain('upgrade');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('same task continues from a newly revealed control', async ({ page, browser }) => {
  const { retainSession, resumeSession, closeSession, hasSession } = await import('../../src/web-fetch-browser/browser-session.js');
  await page.setContent('<button onclick="document.querySelector(\'label\').hidden=false">Filters</button><label hidden>Keyword<input></label>');
  const signal = new AbortController().signal;
  const first = await interactWithPage(page, [{ role: 'button', name: 'Filters', action: 'click' }], signal);
  expect(first.body).toContain('Keyword');
  retainSession({ owner: 'chat-a/task-a', page, browser, dispose: () => page.close() });
  try {
    await expect(resumeSession('chat-b/task-b', [], signal)).rejects.toThrow('unavailable');
    await expect(resumeSession('chat-a/task-a', [{ role: 'textbox', name: 'Keyword', action: 'fill', value: 'wrong' }], signal, undefined, 'https://wrong.example/')).rejects.toThrow(/URL does not match/);
    expect(hasSession()).toBe(true);
    const second = await resumeSession('chat-a/task-a', [{ role: 'textbox', name: 'Keyword', action: 'fill', value: 'example' }], signal);
    expect(second.body).toContain('example');
    await expect(resumeSession('chat-a/task-a', [{ role: 'button', name: 'Missing', action: 'click' }], signal)).rejects.toThrow(/Timeout/);
    expect(hasSession()).toBe(true);
    const afterFailedStep = await resumeSession('chat-a/task-a', [], signal, undefined, 'https://previous.example/');
    expect(afterFailedStep.body).toContain('example');
    expect(afterFailedStep.url).toBe(page.url());
  } finally {
    await closeSession();
  }
  await expect(resumeSession('chat-a/task-a', [], signal)).rejects.toThrow('unavailable');
});

test('worker reports a real browser close during ariaSnapshot as a staged timeout', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.setContent('<main>Local fixture</main>');
  const server = createChromiumWorkerServer({
    requestTimeoutMs: 150,
    renderRequest: async (_input, signal, setStage) => {
      let closePromise;
      const closeBrowser = () => { closePromise = context.close(); };
      signal.addEventListener('abort', closeBrowser, { once: true });
      try {
        setStage('snapshot');
        await new Promise(resolve => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', resolve, { once: true });
        });
        await closePromise;
        return await interactWithPage(page, [], new AbortController().signal, setStage);
      } finally {
        signal.removeEventListener('abort', closeBrowser);
      }
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const originalWarn = console.warn;
  let workerLog = '';
  console.warn = (...args) => { workerLog += args.join(' '); };
  try {
    const response = await new Promise((resolve, reject) => {
      const request = http.request(`http://127.0.0.1:${server.address().port}/render`, { method: 'POST' }, result => {
        let body = '';
        result.setEncoding('utf8');
        result.on('data', chunk => { body += chunk; });
        result.on('end', () => resolve({ statusCode: result.statusCode, body }));
      });
      request.on('error', reject);
      request.end('https://example.invalid/');
    });
    expect(response).toEqual({ statusCode: 504, body: 'Chromium request timed out' });
    expect(workerLog).toContain('stage=snapshot');
    expect(workerLog).toContain('summary=browser-closed');
  } finally {
    console.warn = originalWarn;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await context.close().catch(() => {});
  }
});
