import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runModelFallback } from '../src/model-fallback/index.js';

const config = () => ({ modelFallback: { enabled: true, order: ['agy', 'codex', 'api'] },
  antigravityCli: { enabled: true }, codexCli: { enabled: true },
  api: { baseUrl: 'https://synthetic.invalid/v1', model: 'fixture' } });
const args = () => ({ messages: [], mcpRun: { allowed: () => true, execute: async () => ({}) } });

for (const first of ['agy', 'codex', 'api']) {
  for (const code of ['BUDGET_EXHAUSTED', 'ACCOUNTING_UNAVAILABLE', 'INVALID_WORKLOAD']) {
    test(`${first} local ${code} stops without calling another provider`, async () => {
      const cfg = config();
      cfg.modelFallback.order = [first, ...cfg.modelFallback.order.filter(b => b !== first)];
      const attempted = [], switches = [];
      const error = Object.assign(new Error(code), { code });
      await assert.rejects(runModelFallback(args(), { getConfig: () => cfg,
        complete: async (_args, backend) => { attempted.push(backend); throw error; },
        onFallback: (...values) => switches.push(values) }), value => value === error);
      assert.deepEqual(attempted, [first]);
      assert.deepEqual(switches, []);
    });
  }
}

test('provider quota errors remain eligible for configured backend fallback', async () => {
  const attempted = [];
  const response = await runModelFallback(args(), { getConfig: config,
    complete: async (_args, backend) => {
      attempted.push(backend);
      if (backend === 'agy') throw Object.assign(new Error('remote quota exceeded'), { status: 429 });
      return { model: 'fixture' };
    } });
  assert.deepEqual(attempted, ['agy', 'codex']);
  assert.equal(response.backend, 'codex');
});
