/* global document */
import http from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { validateFetchUrl } from '../llm/safe-fetch.js';
import { openChromiumProxy } from './chromium-proxy.js';
import { interactWithPage, restrictBrowserRequests } from './browser-interaction.js';
import { validateBrowserSteps } from './browser-steps.js';
import { CHROMIUM_REQUEST_TIMEOUT_MS } from './timeouts.js';

import { BrowserSessionUnavailableError, closeSession, hasSession, retainSession, resumeSession } from './browser-session.js';

const DOCUMENT_LIMIT = 20_001;

async function render(url, signal, steps, owner, resume, setStage, {
  validateTarget = validateFetchUrl,
  createProxy = openChromiumProxy,
  launchBrowser = options => chromium.launch(options)
} = {}) {
  setStage('validate-steps');
  if (steps !== undefined) validateBrowserSteps(steps);
  if (resume) {
    setStage('resume-session');
    return resumeSession(owner, steps, signal, setStage, url);
  }
  setStage('validate-url');
  const { url: target } = await validateTarget(url, { allowFakeIpDns: false });
  signal.throwIfAborted();
  // The worker is memory-capped and owns one resumable page. Close that page
  // before starting any different browser task, including render-only calls.
  await closeSession();
  const lifetime = new AbortController();
  setStage('start-proxy');
  const proxy = await createProxy(lifetime.signal);
  let retained = false;
  let browser;
  const dispose = async () => {
    lifetime.abort();
    await browser?.close().catch(() => {});
    await proxy.close();
  };
  const close = () => { void browser?.close().catch(() => {}); };
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    setStage('launch-browser');
    browser = await launchBrowser({
      executablePath: process.env.QQ_AGENT_CHROMIUM_BIN || '/usr/bin/chromium-headless-shell',
      chromiumSandbox: true,
      proxy: { server: proxy.url, bypass: '<-loopback>' },
      args: [
        '--disable-quic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
      ],
      timeout: 5_000
    });
    signal.throwIfAborted();
    setStage('create-page');
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
    if (steps) {
      await restrictBrowserRequests(context);
    }
    const page = await context.newPage();
    setStage('navigate');
    const response = await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 8_000 });
    if (!response?.ok()) throw new Error('Chromium navigation failed');
    setStage('settle-page');
    await delay(2_500, undefined, { signal });
    if (steps) {
      const result = await interactWithPage(page, steps, signal, setStage);
      signal.throwIfAborted();
      if (owner) {
        retainSession({ owner, browser, page, dispose });
        retained = true;
      }
      return result;
    }
    setStage('extract-content');
    return await page.evaluate(limit => {
      const main = document.querySelector('main, article, [role="main"]');
      return (main?.innerText?.trim() || document.body?.innerText?.trim() || '').slice(0, limit);
    }, DOCUMENT_LIMIT);
  } finally {
    signal.removeEventListener('abort', close);
    if (!retained) await dispose();
  }
}

async function readRequestBody(request, signal) {
  signal.throwIfAborted();
  const abortRead = () => request.destroy(signal.reason instanceof Error ? signal.reason : new Error('Chromium request cancelled'));
  signal.addEventListener('abort', abortRead, { once: true });
  try {
    let body = '';
    request.setEncoding('utf8');
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 150_000) throw new Error('Chromium request body exceeds the length limit');
    }
    return body;
  } finally {
    signal.removeEventListener('abort', abortRead);
  }
}

function summarizeWorkerError(error) {
  if (error instanceof BrowserSessionUnavailableError) return 'session-unavailable';
  const message = String(error?.message ?? error).split('\n')[0];
  if (/target page, context or browser has been closed/i.test(message)) return 'browser-closed';
  if (/timeout|timed out/i.test(message)) return 'operation-timeout';
  const chromiumError = message.match(/\bnet::(ERR_[A-Z0-9_]+)\b/);
  return chromiumError ? `chromium-${chromiumError[1].toLowerCase()}` : 'operation-failed';
}

export function createChromiumWorkerServer({
  renderOptions,
  renderRequest = (input, signal, setStage) => render(input.url, signal, input.steps, input.owner, input.resume, setStage, renderOptions),
  requestTimeoutMs = CHROMIUM_REQUEST_TIMEOUT_MS,
  idleTimeoutMs = 5_000
} = {}) {
  let busy = false;
  let idle;
  const server = http.createServer(async (request, response) => {
    if (request.method !== 'POST' || !['/render', '/browse'].includes(request.url)) {
      response.writeHead(404).end();
      return;
    }
    if (busy) {
      response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }).end('Chromium worker busy');
      return;
    }
    clearTimeout(idle);
    busy = true;
    const startedAt = Date.now();
    const progress = { stage: 'read-request' };
    const cancel = new AbortController();
    response.on('close', () => cancel.abort());
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(requestTimeoutMs)]);
    try {
      const body = await readRequestBody(request, signal);
      const input = request.url === '/browse' ? JSON.parse(body) : { url: body };
      const result = await renderRequest(input, signal, stage => { progress.stage = stage; });
      response.writeHead(200, { 'content-type': input.steps ? 'application/json' : 'text/plain; charset=utf-8', connection: 'close' }).end(input.steps ? JSON.stringify(result) : result);
    } catch (error) {
      const timedOut = signal.aborted && signal.reason?.name === 'TimeoutError';
      const disconnected = cancel.signal.aborted && !timedOut;
      const sessionUnavailable = error instanceof BrowserSessionUnavailableError;
      const statusCode = timedOut ? 504 : sessionUnavailable ? 409 : 502;
      const message = timedOut ? 'Chromium request timed out' : sessionUnavailable
        ? 'Browser session unavailable for this request; open a fresh snapshot with resume=false and steps=[]'
        : 'Chromium request failed';
      const outcome = timedOut ? 'timed-out' : disconnected ? 'cancelled' : 'failed';
      const errorName = String(error?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
      console.warn(`Chromium request ${outcome} status=${statusCode} stage=${progress.stage} elapsedMs=${Date.now() - startedAt} error=${errorName} summary=${summarizeWorkerError(error)}`);
      if (!response.destroyed) response.writeHead(statusCode, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }).end(message);
    } finally {
      busy = false;
      waitForIdle();
    }
  });

  function waitForIdle() {
    idle = setTimeout(() => server.close(() => { void closeSession(); }), hasSession() ? 60_000 : idleTimeoutMs);
    idle.unref?.();
  }
  server.on('close', () => clearTimeout(idle));
  server.on('listening', waitForIdle);
  return server;
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== '1') {
    throw new Error('Chromium worker requires its systemd socket');
  }
  createChromiumWorkerServer().listen({ fd: 3 });
}
