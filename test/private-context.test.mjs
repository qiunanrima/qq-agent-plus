import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-private-context-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows 句柄 */ } });

const { ChatStore } = await import('../src/core/store.js');
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');

function seed() {
  const store = new ChatStore(0);
  store.appendIncoming('group:9', { mid: 91, ts: 500, senderId: '9', senderName: '群友', text: '群里说的话' });
  store.appendIncoming('private:1', { mid: 11, ts: 1000, senderId: '1', senderName: 'A', text: '和 A 说的话' });
  store.appendIncoming('private:2', { mid: 22, ts: 2000, senderId: '2', senderName: 'B', text: '[引用#22·B：原话] 和 B 说的话' });
  store.appendIncoming('group:8', { mid: 81, ts: 2500, senderId: '8', senderName: '别群群友', text: '另一个群的话' });
  store.appendIncoming('private:1', { mid: 12, ts: 3000, senderId: '1', senderName: 'A', text: 'A 又说了一句' });
  store.drainUnread('group:9');
  store.drainUnread('group:8');
  store.drainUnread('private:1');
  store.drainUnread('private:2');
  return store;
}

function setupConfig() {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.store.allCount = 500;
  cfg.store.pastStateMaxChars = 100000;
  setRuntimeConfig(cfg);
}

test('store.recent(scope=private) 跨私聊按时间读取，默认仍只读当前会话', () => {
  setupConfig();
  const store = seed();
  const only = store.recent('private:1', { limit: 10 });
  assert.deepEqual(only.map((m) => m.text), ['和 A 说的话', 'A 又说了一句']);
  assert.equal(only[0].chatKey, 'private:1');

  const all = store.recent('private:1', { limit: 10, scope: 'private' });
  assert.deepEqual(all.map((m) => m.text), ['和 A 说的话', '[引用#22·B：原话] 和 B 说的话', 'A 又说了一句']);
  assert.deepEqual(all.map((m) => m.chatKey), ['private:1', 'private:2', 'private:1']);
  store.close();
});
