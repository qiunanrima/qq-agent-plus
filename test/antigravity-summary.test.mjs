import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureCliSummary } from '../src/antigravity-cli/summary.js';
test('CLI completion without finish retains factual summary without another model call', () => {
  const session = { sent: ['one'] };
  ensureCliSummary(session, [{ eventKind: 'message', text: '你好' }], '你好呀');
  assert.match(session.finishReason, /你好.*你好呀/);
  assert.equal(session.summarySource, 'host-fallback');
});
test('explicit finish summaries are preserved', () => {
  const existing = { finishReason: '原总结' };
  ensureCliSummary(existing, [], 'other');
  assert.equal(existing.finishReason, '原总结');
});
