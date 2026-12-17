import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MemoryV2Store } from '../src/memory-v2/store.js';
import { MaintenanceBudget } from '../src/memory-v2/maintenance-budget.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-maintenance-llm-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { chatCompletion, chatCompletionWithRetry, setResourceAccountant } = await import('../src/llm/llm.js');

function fixture(t, maintenance = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  Object.assign(cfg.api, { baseUrl: 'https://accounting.invalid/v1', apiKey: '', model: 'requested', thinking: 'on' });
  setRuntimeConfig(cfg);
  const store = new MemoryV2Store({ filename: ':memory:' });
  const budget = new MaintenanceBudget(store, { config: () => maintenance });
  const release = setResourceAccountant((request, complete) => budget.runModel(request, complete));
  t.after(() => { release(); store.close(); });
  let handler = () => { throw new Error('Unexpected external request forbidden'); };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(['https://accounting.invalid/', 'https://fallback.invalid/'].some(base => String(url).startsWith(base)),
      'Only synthetic model endpoints are permitted');
    const body = JSON.parse(options.body); calls.push({ url: String(url), body });
    return handler(body, String(url));
  });
  return { cfg, budget, calls, respond: fn => { handler = fn; }, apply: () => setRuntimeConfig(cfg) };
}
const success = (extra = {}) => Response.json({ model: 'reported', choices: [{ message: { content: 'synthetic' } }],
  usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } }, ...extra });
const rows = f => f.budget.status().workloads.find(row => row.tier === 'chat').buckets;

test('internal thinking-parameter retry reserves each HTTP attempt and retains unknown first-attempt usage', async t => {
  const f = fixture(t);
  f.cfg.api.thinking = 'off'; f.cfg.api.thinkingParams = { off: { enable_thinking: false } }; f.apply();
  f.respond(body => Object.hasOwn(body, 'enable_thinking')
    ? new Response('unsupported enable_thinking', { status: 400 }) : success());
  await chatCompletion({ messages: [], maxTokens: 128 });
  assert.equal(f.calls.length, 2);
  assert.equal(rows(f).reduce((n, row) => n + row.calls, 0), 2);
  const unknown = rows(f).find(row => row.model === 'requested');
  assert.equal(unknown.unsettled, 1); assert.ok(unknown.reserved > 0);
  const measured = rows(f).find(row => row.model === 'reported');
  assert.deepEqual([measured.input, measured.cached, measured.output, measured.reserved], [12, 8, 3, 0]);
});

test('provider usage settles even if a successful HTTP response has invalid choices', async t => {
  const f = fixture(t); f.respond(() => success({ choices: [] }));
  await assert.rejects(chatCompletion({ messages: [], maxTokens: 128 }), /choices/);
  assert.deepEqual([rows(f)[0].input, rows(f)[0].cached, rows(f)[0].output, rows(f)[0].unsettled], [12, 8, 3, 0]);
});

test('admission sees the final provider body and denies oversized extraBody without network or fallback', async t => {
  const f = fixture(t, { dailyCaps: { chat: 1000 } });
  f.cfg.api.extraBody = { model: 'actual-body-model', max_completion_tokens: 2000 };
  f.cfg.api.fallback = { enabled: true, baseUrl: 'https://fallback.invalid/v1', model: 'backup', apiKey: 'synthetic' };
  f.apply(); f.respond(() => success());
  await assert.rejects(chatCompletionWithRetry({ messages: [], maxTokens: 128 }), { code: 'BUDGET_EXHAUSTED' });
  assert.equal(f.calls.length, 0); assert.equal(rows(f).length, 0);
});

test('fallback endpoints settle separately and preserve the failed primary reservation', async t => {
  const f = fixture(t);
  f.cfg.api.fallback = { enabled: true, baseUrl: 'https://fallback.invalid/v1', model: 'backup', apiKey: 'synthetic' };
  f.apply();
  f.respond((_body, url) => url.startsWith('https://accounting.invalid/')
    ? new Response('synthetic outage', { status: 503 }) : success({ model: 'reported-backup' }));
  const result = await chatCompletionWithRetry({ messages: [], maxTokens: 128 }, 0);
  assert.equal(result.model, 'reported-backup'); assert.equal(f.calls.length, 2);
  const primary = rows(f).find(row => row.provider === 'accounting.invalid');
  const backup = rows(f).find(row => row.provider === 'fallback.invalid');
  assert.equal(primary.unsettled, 1); assert.ok(primary.reserved > 0);
  assert.equal(backup.model, 'reported-backup'); assert.equal(backup.unsettled, 0); assert.equal(backup.input, 12);
});

test('maintenance can disable the hidden parameter retry so one leased attempt makes one model request', async t => {
  const f = fixture(t); f.cfg.api.thinking = 'off';
  f.cfg.api.thinkingParams = { off: { enable_thinking: false } }; f.apply();
  f.respond(() => new Response('unsupported enable_thinking', { status: 400 }));
  await assert.rejects(chatCompletion({ messages: [], privateContext: true,
    resourceAccounting: false, retryThinkingParams: false }), /400/);
  assert.equal(f.calls.length, 1); assert.equal(rows(f).length, 0);
});

test('settlement failure keeps the reservation and returns the paid response without a model retry', async t => {
  const f = fixture(t); f.respond(() => success());
  t.mock.method(f.budget.ledger, 'settle', () => { throw new Error('PRIVATE_SQLITE_MARKER'); });
  const result = await chatCompletionWithRetry({ messages: [], maxTokens: 128 });
  assert.equal(result.message.content, 'synthetic'); assert.equal(f.calls.length, 1);
  assert.equal(rows(f)[0].unsettled, 1); assert.ok(rows(f)[0].reserved > 0);
  assert.equal(f.budget.status().errorCode, 'ACCOUNTING_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(f.budget.status()), /PRIVATE_SQLITE_MARKER/);
});

test('failed admission never reaches the provider or fallback and cannot block a deterministic operation', async t => {
  const f = fixture(t);
  f.cfg.api.fallback = { enabled: true, baseUrl: 'https://fallback.invalid/v1', model: 'backup', apiKey: 'synthetic' };
  f.apply(); f.respond(() => success());
  t.mock.method(f.budget.ledger, 'reserve', () => { throw new Error('PRIVATE_SQLITE_MARKER'); });
  await assert.rejects(chatCompletionWithRetry({ messages: [], maxTokens: 128 }), { code: 'ACCOUNTING_UNAVAILABLE' });
  assert.equal(f.calls.length, 0);
  assert.doesNotThrow(() => f.budget.operation('direct'));
  assert.doesNotMatch(JSON.stringify(f.budget.status()), /PRIVATE_SQLITE_MARKER/);
});
