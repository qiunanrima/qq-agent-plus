import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-v2-backend-budget-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const transport = Symbol.for('qq-test-memory-backend-budget');
const transports = new Map([
  [new URL('../src/antigravity-cli/index.js', import.meta.url).href, ['agy', 'antigravityCompletion']],
  [new URL('../src/codex-cli/index.js', import.meta.url).href, ['codex', 'codexCompletion']]
]);
// Replace only completion transports. The real console composition, LLM text
// adapter, Memory workers and SQLite ledger execute without spawning any CLI.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (!/\/(?:llm|cli-text-completion)\.js$/u.test(context.parentURL || '') || !transports.has(result.url)) return result;
    const [backend, name] = transports.get(result.url);
    const source = `export async function ${name}(args) {
      return globalThis[Symbol.for('qq-test-memory-backend-budget')]('${backend}', args);
    }`;
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  }
});
let createApp, DEFAULT_CONFIG, setRuntimeConfig, chatCompletion;
try {
  ({ createApp } = await import('../src/console/app.js'));
  ({ DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js'));
  ({ chatCompletion } = await import('../src/llm/llm.js'));
} finally { hooks.deregister(); }
after(() => {
  delete globalThis[transport];
  for (const directory of [root, root + '.memory-v2-deletions', root + '.memory-v2-deletions-evolution', root + '.memory-v2-deletions-work']) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

for (const backend of ['agy', 'codex', 'api']) {
  for (const measured of backend === 'api' ? [true] : [true, false]) {
    test(`console Memory maintenance/work use ${backend} buckets with ${measured ? 'reported' : 'unknown'} usage`, async t => {
      const cfg = structuredClone(DEFAULT_CONFIG);
      cfg.runtime.mode = 'active'; cfg.runtime.paused = false;
      cfg.admin.ownerUin = '10001'; cfg.allow.private = ['10001'];
      cfg.antigravityCli.enabled = backend === 'agy'; cfg.antigravityCli.model = '';
      cfg.codexCli.enabled = backend === 'codex'; cfg.codexCli.model = '';
      Object.assign(cfg.api, { baseUrl: backend === 'api' ? 'https://memory-synthetic.invalid/v1' : '',
        model: backend === 'api' ? 'api-requested' : '', apiKey: '', thinking: 'on' });
      cfg.memoryV2 = { enabled: true, maintenance: { intervalMs: 300000 }, work: { enabled: true } };
      if (backend !== 'api') cfg.memoryV2.maintenance.dailyCaps = Object.fromEntries(
        ['chat', 'recall', 'direct', 'executor', 'extract', 'consolidate'].map(tier => [tier, 0]));
      cfg.plugins.enabled = false; cfg.autoUpdate.enabled = false;
      cfg.proactive.enabled = false; cfg.pacing.enabled = false;
      setRuntimeConfig(cfg);
      const provider = backend === 'agy' ? 'antigravityCli' : backend === 'codex' ? 'codexCli' : 'memory-synthetic.invalid';
      const model = backend === 'agy' ? 'antigravity-default' : backend === 'codex' ? 'codex-default' : 'api-reported';
      const cli = [], http = []; let reads = 0, workTurns = 0;
      const response = message => ({ message, model,
        originBaseUrl: backend === 'api' ? cfg.api.baseUrl : `${backend === 'agy' ? 'antigravity' : 'codex'}-cli://local`,
        usage: backend === 'codex' ? { input: 30, cached: 20, output: 8 }
          : { prompt_tokens: 30, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 20 } },
        ...(!measured ? { raw: { usageUnavailable: true } } : {}) });
      const next = async args => {
        if (args.messages.some(message => message.content === 'Synthetic foreground completion')) {
          return response({ role: 'assistant', content: 'Synthetic foreground result' });
        }
        const maintenance = args.messages.find(message => /^You propose /u.test(message.content || ''));
        if (maintenance) {
          assert.equal(args.tools?.length || 0, 0);
          const sources = JSON.parse(args.messages.at(-1).content).sources;
          const candidates = maintenance.content.includes('incremental memories')
            ? [{ sourceIds: [sources[0].id], kind: 'semantic', factKey: `synthetic.${backend}.${measured}`, content: 'Synthetic preference' }] : [];
          return response({ role: 'assistant', content: JSON.stringify({ candidates }) });
        }
        workTurns++;
        assert.equal(args.tools.length, 1);
        assert.doesNotMatch(JSON.stringify(args.messages), /old chat history/);
        if (workTurns === 1) {
          const name = args.tools[0].function.name;
          if (args.mcpRun) {
            await args.mcpRun.execute(name, {});
            assert.equal(reads, 0, 'CLI tool calls only propose work until the worker validates the plan');
            return response({ role: 'assistant', content: 'Proposal recorded' });
          }
          return response({ role: 'assistant', content: null,
            tool_calls: [{ id: 'synthetic-call', type: 'function', function: { name, arguments: '{}' } }] });
        }
        assert.equal(reads, 1);
        return response({ role: 'assistant', content: 'Synthetic completion' });
      };
      globalThis[transport] = async (selected, args) => {
        assert.equal(selected, backend); cli.push(args);
        assert.equal(typeof args.mcpRun?.execute, 'function');
        return next(args);
      };
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(backend, 'api', 'CLI-only configuration must not require or invoke an API');
        assert.equal(String(url), 'https://memory-synthetic.invalid/v1/chat/completions');
        const args = JSON.parse(options.body); http.push(args);
        const result = await next(args);
        return Response.json({ model: result.model, usage: result.usage, choices: [{ message: result.message }] });
      });
      const app = createApp({ log: () => {}, memoryV2Adapters: {
        authorize: () => true, readMail: async () => { reads++; return [{ id: 'synthetic-mail', summary: 'Synthetic mailbox data' }]; }
      } });
      t.after(async () => {
        await app.stop();
        for (const directory of [path.join(root, 'memory-v2'), root + '.memory-v2-deletions',
          root + '.memory-v2-deletions-evolution', root + '.memory-v2-deletions-work']) {
          fs.rmSync(directory, { recursive: true, force: true });
        }
      });
      app.onebot.selfInfo = { user_id: 88888, nickname: 'Synthetic bot' };
      const memory = app.memoryV2;
      memory.sync();
      const historicalIds = new Set();
      if (backend !== 'api' && !measured) {
        // Reproduce an already deployed instance with exhausted CLI buckets.
        for (const tier of ['chat', 'recall', 'direct', 'executor', 'extract', 'consolidate']) {
          historicalIds.add(memory.resources.ledger.reserve({ tier, provider, model,
            tokens: 2000000, cap: 2000000, now: Date.now() }));
        }
      }
      const ctx = memory.context({ botId: '88888', kind: 'private', peerId: '10001', actorId: '10001' });
      const source = memory.store.recordEvent(ctx, { platformId: `${backend}-${measured}`, content: 'Synthetic delegated preference', occurredAt: Date.now() });
      const queued = memory.store.enqueue(ctx, { batchKey: `${backend}-${measured}`, sourceIds: [source.event_id] });
      assert.equal((await memory.runMaintenance()).processed, 1);
      assert.equal(memory.store.db.prepare('SELECT status FROM async_jobs WHERE job_id=?').get(queued.job_id).status, 'completed');
      assert.equal((await memory.runMaintenance()).processed, 1);
      const task = memory.work.dispatchTask(ctx, { sourceId: source.event_id, title: 'Synthetic task',
        mode: 'isolated', allowedTools: ['mail.read'], objective: 'Read the synthetic mailbox' });
      const runId = memory.store.db.prepare('SELECT run_id FROM work_runs WHERE task_id=?').get(task.task_id).run_id;
      assert.equal((await memory.work.run(ctx, runId)).status, 'completed');
      assert.equal(reads, 1); assert.equal(workTurns, 2);
      assert.equal(cli.length, backend === 'api' ? 0 : 4);
      assert.equal(http.length, backend === 'api' ? 4 : 0);
      for (const resourceTier of ['chat', 'recall', 'direct']) {
        const foreground = await chatCompletion({ messages: [{ role: 'user', content: 'Synthetic foreground completion' }],
          resourceTier, maxTokens: 128,
          ...(resourceTier === 'chat' ? { mcpRun: { execute: () => { throw new Error('No foreground tools expected'); } } } : {}) });
        assert.equal(foreground.message.content, 'Synthetic foreground result');
      }
      assert.equal(cli.length, backend === 'api' ? 0 : 7);
      assert.equal(http.length, backend === 'api' ? 7 : 0);
      const admissions = memory.store.db.prepare(`SELECT id,admission_provider,admission_model FROM memory_v2_usage
        WHERE tier IN ('extract','consolidate','executor')`).all().filter(row => !historicalIds.has(row.id));
      assert.equal(admissions.length, 4);
      for (const admission of admissions) {
        assert.equal(admission.admission_provider, provider);
        assert.equal(admission.admission_model, backend === 'api' ? 'api-requested' : model);
      }
      for (const tier of ['chat', 'recall', 'direct', 'extract', 'consolidate', 'executor']) {
        const buckets = memory.resources.status().workloads.find(row => row.tier === tier).buckets.filter(bucket => bucket.provider !== 'local');
        assert.equal(buckets.length, 1, tier);
        const bucket = buckets[0], calls = (tier === 'executor' ? 2 : 1) + (historicalIds.size ? 1 : 0);
        assert.equal(bucket.provider, provider); assert.equal(bucket.model, model); assert.equal(bucket.calls, calls);
        assert.equal(bucket.unsettled, measured ? 0 : calls);
        if (measured) assert.deepEqual([bucket.input, bucket.cached, bucket.output, bucket.reserved], [30 * calls, 20 * calls, 8 * calls, 0]);
        else { assert.ok(bucket.reserved > 0); assert.equal(bucket.input + bucket.output, 0); }
      }
      for (const id of historicalIds) {
        const row = memory.store.db.prepare('SELECT reserved,settled FROM memory_v2_usage WHERE id=?').get(id);
        assert.equal(row.reserved, 2000000); assert.equal(row.settled, 0);
      }
      if (backend !== 'api') {
        assert.equal(cfg.memoryV2.maintenance.dailyCaps.direct, 0);
        const directId = memory.work.executor.reserve('direct', 'synthetic.model-tool');
        assert.ok(directId, 'the separate work direct-tool admission must also delegate CLI quota upstream');
        const directRow = memory.store.db.prepare('SELECT provider,reserved,settled FROM memory_v2_usage WHERE id=?').get(directId);
        assert.equal(directRow.provider, provider); assert.equal(directRow.reserved, 2000); assert.equal(directRow.settled, 0);
      }
    });
  }
}
