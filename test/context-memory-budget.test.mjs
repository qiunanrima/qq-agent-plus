import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-context-memory-'));
process.env.QQ_AGENT_DATA_DIR = dir;
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { buildPastState } = await import('../src/llm/prompt.js');

function configure() {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.store.pastStateMaxChars = 140;
  setRuntimeConfig(cfg);
  return cfg;
}

function message(id, text) {
  return { id, mid: String(id), chatKey: 'group:1', senderId: '12345', senderName: '甲', ts: Date.now(), text };
}

test('长消息不会清空最新历史；截断保留来源和消息 ID 且严格遵守预算', () => {
  configure();
  const latest = message(2, '这是最新内容' + '😀'.repeat(500));
  const past = buildPastState({ recent: () => [message(1, '旧消息'), latest] }, 'group:1');
  assert.equal(past.count, 1);
  assert.deepEqual(past.messages.map((m) => m.id), [2]);
  assert.ok(past.text.length <= 140);
  assert.match(past.text, /#2 .*甲：这是最新内容/);
  assert.match(past.text, /历史消息已截断/);
  assert.doesNotMatch(past.text, /旧消息/);
  assert.ok(!past.text.isWellFormed || past.text.isWellFormed());
});

test('普通历史保持时间顺序；零条档位和触发消息排除仍生效', () => {
  configure();
  const rows = [message(1, '第一条'), message(2, '第二条')];
  const store = { recent: () => rows };
  const past = buildPastState(store, 'group:1');
  assert.equal(past.count, 2);
  assert.ok(past.text.indexOf('第一条') < past.text.indexOf('第二条'));
  assert.ok(past.text.length <= 140);
  assert.equal(buildPastState(store, 'group:1', { limit: 0 }).text, '');
  assert.doesNotMatch(buildPastState(store, 'group:1', { excludeIds: [2] }).text, /第二条/);
});
