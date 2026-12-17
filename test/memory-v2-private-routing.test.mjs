import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { selectCompletionBackend, completionDescriptor } from '../src/llm/backend-selection.js';

// Routing tests use transport doubles. cli-text-completion.test.mjs separately
// exercises the actual CLI implementations and authenticated MCP IPC protocol.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-private-routing-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const transports = Symbol.for('qq-test-private-routing-transports');
const cliUrls = new Map([
  [new URL('../src/codex-cli/index.js', import.meta.url).href, ['codex', 'codexCompletion']],
  [new URL('../src/antigravity-cli/index.js', import.meta.url).href, ['agy', 'antigravityCompletion']]
]);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    const cli = cliUrls.get(result.url);
    if (!cli) return result;
    const [backend, exported] = cli;
    const source = `export async function ${exported}(args) {
      return globalThis[Symbol.for('qq-test-private-routing-transports')].${backend}(args);
    }`;
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  }
});
let llm, config;
try {
  llm = await import('../src/llm/llm.js');
  config = await import('../src/core/config.js');
} finally { hooks.deregister(); }
const { chatCompletion, chatCompletionWithRetry, isRetryableError, setResourceAccountant } = llm;
const { DEFAULT_CONFIG, setRuntimeConfig } = config;
const toolNames = ['recall_memory', 'summarize_mail', 'dispatch_task', 'future_memory_tool', 'send_message', 'finish'];
const tools = toolNames.map(name => ({
  type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } }
}));
const names = list => list.map(tool => tool.function.name);
const success = () => Response.json({ choices: [{ message: { role: 'assistant', content: 'synthetic' } }] });

function fixture(t, backend = 'agy') {
  const cfg = structuredClone(DEFAULT_CONFIG);
  Object.assign(cfg.api, { baseUrl: 'https://primary.invalid/v1', model: 'primary', apiKey: 'synthetic', thinking: 'on' });
  cfg.codexCli = { ...cfg.codexCli, enabled: backend === 'codex', model: 'chosen-codex', workspace: root };
  cfg.antigravityCli = { ...cfg.antigravityCli, enabled: backend === 'agy', model: 'chosen-agy', workspace: root };
  cfg.modelFallback = { enabled: false, graduated: false, order: ['codex', 'agy', 'api'] };
  cfg.api.fallback = { enabled: true, baseUrl: 'https://backup.invalid/v1', model: 'backup', apiKey: 'synthetic-backup' };
  const http = [], cli = [], executions = [];
  let handler = success;
  const cliHandlers = {};
  globalThis[transports] = Object.fromEntries(['codex', 'agy'].map(backend => [backend, async args => {
    cli.push({ backend, args });
    if (cliHandlers[backend]) return cliHandlers[backend](args);
    return { message: { role: 'assistant', content: 'synthetic' } };
  }]));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(['https://primary.invalid/v1/chat/completions', 'https://backup.invalid/v1/chat/completions',
      'https://dedicated.invalid/v1/chat/completions'].includes(String(url)), 'Only mocked synthetic API addresses are allowed');
    const request = { url: String(url), body: JSON.parse(options.body), headers: options.headers };
    http.push(request);
    return handler(request);
  });
  t.after(() => { delete globalThis[transports]; setRuntimeConfig(structuredClone(DEFAULT_CONFIG)); });
  const mcpRun = { chatKey: 'private:synthetic', runId: 'synthetic', allowed: () => true,
    execute: async name => { executions.push(name); return { content: 'synthetic host tool result' }; } };
  const args = { purpose: 'chat', messages: [{ role: 'user', content: 'synthetic' }], tools, mcpRun };
  const apply = () => setRuntimeConfig(cfg);
  apply();
  return { cfg, args, http, cli, executions, cliHandlers, apply, respond: fn => { handler = fn; } };
}

test('pure completion selection uses one backend for all purposes and preserves explicit overrides', () => {
  const cfg = { api: { provider: 'provider', baseUrl: 'https://api.invalid/v1', model: 'api-model' },
    antigravityCli: { enabled: true, model: 'agy-model' }, codexCli: { enabled: false, model: 'codex-model' } };
  for (const purpose of ['', 'chat', 'memory', 'judge', 'maintenance', 'prompt', 'topic']) {
    const args = { purpose, privateContext: true, overrides: { baseUrl: 'https://dedicated.invalid/v1', model: 'dedicated' } };
    assert.equal(selectCompletionBackend(cfg, args), 'agy');
    assert.deepEqual(completionDescriptor(cfg, args), { provider: 'antigravityCli', model: 'agy-model', baseUrl: '' });
    assert.equal(selectCompletionBackend(cfg, { ...args, completionBackend: 'api' }), 'api');
    assert.deepEqual(completionDescriptor(cfg, { ...args, completionBackend: 'api' }),
      { provider: 'api', model: 'dedicated', baseUrl: 'https://dedicated.invalid/v1' });
  }
  cfg.codexCli.enabled = true;
  assert.equal(selectCompletionBackend(cfg), 'codex');
  assert.deepEqual(completionDescriptor(cfg), { provider: 'codexCli', model: 'codex-model', baseUrl: '' });
  cfg.codexCli.enabled = cfg.antigravityCli.enabled = false;
  assert.equal(selectCompletionBackend(cfg), 'api');
  assert.deepEqual(completionDescriptor(cfg), { provider: 'provider', model: 'api-model', baseUrl: 'https://api.invalid/v1' });
});

for (const backend of ['codex', 'agy']) {
  for (const complete of [chatCompletion, chatCompletionWithRetry]) {
    test(`${complete.name}: private ${backend} keeps its full tool catalog and selected backend`, async t => {
      const f = fixture(t, backend);
      f.cfg.api.baseUrl = ''; f.cfg.api.model = ''; f.apply();
      f.cliHandlers[backend] = async args => {
        assert.deepEqual(names(args.tools), toolNames);
        for (const name of toolNames) await args.mcpRun.execute(name, {});
        return { message: { role: 'assistant', content: 'synthetic' } };
      };
      await complete({ ...f.args, privateContext: true, completionBackend: backend,
        toolChoice: { type: 'function', function: { name: 'recall_memory' } },
        overrides: { baseUrl: 'https://dedicated.invalid/v1', model: 'dedicated' } }, 0);
      assert.equal(f.http.length, 0);
      assert.equal(f.cli.length, 1);
      assert.equal(f.cli[0].backend, backend);
      assert.deepEqual(f.executions, toolNames);
    });

    test(`${complete.name}: every ordinary text purpose uses ${backend} despite dedicated API overrides`, async t => {
      const f = fixture(t, backend);
      for (const purpose of ['', 'chat', 'memory', 'judge', 'maintenance', 'prompt', 'topic', 'reply-guard', 'personal-mail-triage']) {
        await complete({ ...f.args, purpose, privateContext: true,
          overrides: { baseUrl: 'https://dedicated.invalid/v1', model: 'dedicated' } }, 0);
      }
      assert.equal(f.cli.length, 9);
      assert.ok(f.cli.every(call => call.backend === backend));
      assert.equal(f.http.length, 0);
    });
  }

  test(`${backend} failure never inherits api.fallback when backend fallback is disabled`, async t => {
    const f = fixture(t, backend);
    f.cliHandlers[backend] = async () => { throw new Error('HTTP 503 network quota unauthorized synthetic outage'); };
    for (const purpose of ['chat', 'memory', 'maintenance']) {
      await assert.rejects(chatCompletionWithRetry({ ...f.args, purpose, privateContext: true }, 0), /synthetic outage/);
    }
    assert.equal(f.http.length, 0);
    assert.equal(f.cli.length, 3);
  });

  test(`${backend} auxiliary completion without a host run captures proposals without invoking real host tools`, async t => {
    const f = fixture(t, backend);
    let capturedRun;
    f.cliHandlers[backend] = async args => {
      capturedRun = args.mcpRun;
      assert.match(capturedRun.chatKey, /^completion:/);
      assert.equal(capturedRun.approvalAllowed('native'), false);
      assert.equal(capturedRun.approvalAllowed('qq'), false);
      await capturedRun.execute('recall_memory', { query: 'synthetic' });
      await capturedRun.execute('send_message', { messages: ['proposal only'] });
      return { message: { role: 'assistant', content: '' }, toolsExecutedViaMcp: true };
    };
    const result = await chatCompletionWithRetry({ ...f.args, mcpRun: null, purpose: 'personal-mail-triage', privateContext: true }, 0);
    assert.equal(result.toolsExecutedViaMcp, false);
    assert.equal(result.finishReason, 'tool_calls');
    assert.deepEqual(names(result.message.tool_calls), ['recall_memory', 'send_message']);
    assert.deepEqual(JSON.parse(result.message.tool_calls[1].function.arguments), { messages: ['proposal only'] });
    assert.equal(f.executions.length, 0);
    assert.equal(f.http.length, 0);
    await assert.rejects(capturedRun.execute('send_message', {}), /not authorized/);
  });

  test(`${backend} private completion accounts against the actual selected CLI descriptor`, async t => {
    const f = fixture(t, backend), reservations = [];
    const release = setResourceAccountant(async (request, complete) => { reservations.push(request); return complete(); });
    t.after(release);
    await chatCompletion({ ...f.args, purpose: 'memory', privateContext: true,
      overrides: { baseUrl: 'https://dedicated.invalid/v1', model: 'dedicated' }, resourceTier: 'recall' });
    assert.equal(reservations.length, 1);
    assert.deepEqual({ provider: reservations[0].provider, model: reservations[0].model, baseUrl: reservations[0].baseUrl },
      completionDescriptor(f.cfg));
    assert.equal(reservations[0].tier, 'recall');
  });
}

test('private API request respects explicit backend and dedicated overrides while suppressing caching and storage', async t => {
  const f = fixture(t);
  f.cfg.api.extraBody = { store: true, prompt_cache_key: 'forbidden', prompt_cache_retention: '24h',
    cache_control: { type: 'ephemeral' }, cached_content: 'forbidden' };
  f.apply();
  await chatCompletionWithRetry({ ...f.args, privateContext: true, completionBackend: 'api', cacheKey: 'must-not-cache',
    overrides: { baseUrl: 'https://dedicated.invalid/v1', model: 'dedicated' } }, 0);
  assert.equal(f.cli.length, 0);
  assert.equal(f.http.length, 1);
  assert.equal(f.http[0].url, 'https://dedicated.invalid/v1/chat/completions');
  assert.deepEqual(names(f.http[0].body.tools), toolNames);
  assert.equal(f.http[0].body.store, false);
  for (const key of ['prompt_cache_key', 'prompt_cache_retention', 'cache_control', 'cached_content']) {
    assert.equal(Object.hasOwn(f.http[0].body, key), false, key);
  }
});

test('explicit backend fallback remains available to private requests with all Memory tools', async t => {
  const f = fixture(t, 'codex');
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  f.cfg.antigravityCli.enabled = true;
  f.cfg.modelFallback.enabled = true;
  f.apply();
  for (const backend of ['codex', 'agy']) f.cliHandlers[backend] = async () => { throw new Error('synthetic private secret: timeout'); };
  const result = await chatCompletionWithRetry({ ...f.args, privateContext: true }, 0);
  assert.equal(result.backend, 'api');
  assert.deepEqual(f.cli.map(call => call.backend), ['codex', 'agy']);
  for (const call of f.cli) assert.deepEqual(names(call.args.tools), toolNames);
  assert.deepEqual(names(f.http[0].body.tools), toolNames);
  assert.equal(f.http[0].body.store, false);
  assert.equal(warnings.length, 2);
  assert.ok(warnings.every(message => !message.includes('synthetic private secret')));
});

for (const backend of ['api', 'agy', 'codex']) for (const code of ['BUDGET_EXHAUSTED', 'ACCOUNTING_UNAVAILABLE', 'INVALID_WORKLOAD']) {
  test(`${backend}: ${code} is terminal even with transient-looking messages and enabled fallbacks`, async t => {
    const f = fixture(t, backend);
    f.cfg.modelFallback.enabled = true; f.apply();
    const failure = Object.assign(new Error('HTTP 503 network quota unauthorized'), { code });
    assert.equal(isRetryableError(failure), false);
    let admitted = 0;
    const release = setResourceAccountant(() => { admitted++; throw failure; });
    t.after(release);
    await assert.rejects(chatCompletionWithRetry({ ...f.args, completionBackend: backend }, 3), error => error === failure);
    assert.equal(admitted, 1);
    assert.equal(f.http.length, 0);
    assert.equal(f.cli.length, 0);
  });
}
