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
const { buildPastState, buildUserPrompt } = await import('../src/llm/prompt.js');

function seed() {
  const now = Date.now();
  const store = new ChatStore(0);
  store.appendIncoming('group:9', { mid: 91, ts: now - 3500, senderId: '9', senderName: '群友', text: '群里说的话' });
  store.appendIncoming('private:1', { mid: 11, ts: now - 3000, senderId: '1', senderName: 'A', text: '和 A 说的话' });
  store.appendIncoming('private:2', { mid: 22, ts: now - 2000, senderId: '2', senderName: 'B', text: '[引用#22·B：原话] 和 B 说的话' });
  store.appendIncoming('group:8', { mid: 81, ts: now - 1500, senderId: '8', senderName: '别群群友', text: '另一个群的话' });
  store.appendIncoming('private:1', { mid: 12, ts: now - 1000, senderId: '1', senderName: 'A', text: 'A 又说了一句' });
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

test('退役的共享上下文开关不能把其他会话带回提示词或翻页工具', async () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.memory = { privateSharedContext: true, crossScopeSharedContext: true, unifiedEnabled: true };
  setRuntimeConfig(cfg);
  const store = seed();
  try {
    const state = buildPastState(store, 'private:1');
    assert.match(state.text, /和 A 说的话/);
    assert.doesNotMatch(state.text, /和 B 说的话|群里说的话|另一个群的话/);
    const { buildToolDefs, executeTool } = await import('../src/tools/tools-core.js');
    const defs = buildToolDefs();
    for (const retired of ['memory_append', 'memory_query', 'memory_remove', 'person_memory_lookup', 'set_member_note']) {
      assert.ok(!defs.some(def => def.name === retired), retired);
    }
    const result = await executeTool(defs, { chatKey: 'private:1', store, session: {} }, 'get_recent_messages', '{"limit":10}');
    assert.doesNotMatch(result.content, /和 B 说的话|群里说的话|另一个群的话/);
  } finally { store.close(); }
});

test('私聊长回复下轮仍看得到结尾选项', () => {
  setupConfig();
  const store = seed();
  try {
    store.appendSelf('private:1', { text: '甲'.repeat(9200) + '第二项是小提琴', mid: 999, ts: 5000 });
    assert.match(buildPastState(store, 'private:1').text, /第二项是小提琴/);
  } finally { store.close(); }
});

test('私聊快照变化并追加历史时，已有的历史仍是共同前缀', async () => {
  setupConfig();
  const store = seed();
  const sample = (historyFirst, snapshot, text) => {
    const snapshotParts = [snapshot];
    const prompt = buildUserPrompt({ historyFirst, snapshotParts, store, kind: 'private', chatKey: 'private:1',
      memory: { formatForPrompt: () => '' }, triggerEntries: [{ id: 999, text, senderId: '1' }] });
    return historyFirst ? prompt : snapshotParts.join('\n\n') + '\n\n' + prompt;
  };
  const prefix = (a, b) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return i; };
  try {
    const oldFirst = sample(false, '交接：周末听歌', '想听哪首');
    const newFirst = sample(true, '交接：周末听歌', '想听哪首');
    store.appendSelf('private:1', { mid: 200, text: '那首钢琴曲', ts: 6000 });
    const oldNext = sample(false, '交接：换个话题', '今天去哪里');
    const newNext = sample(true, '交接：换个话题', '今天去哪里');
    assert.ok(newNext.indexOf('A 又说了一句') < newNext.indexOf('交接：换个话题'));
    assert.ok(newNext.indexOf('交接：换个话题') < newNext.indexOf('今天去哪里'));
    assert.match(newNext, /已经劝过、对方已经报平安或转了话题/);
    assert.match(newNext, /先按角色的真实态度把误会说清楚/);
    assert.equal(newNext.split('交接：换个话题').length, 2);
    assert.ok(prefix(newFirst, newNext) > prefix(oldFirst, oldNext));
    console.log('私聊动态输入共同前缀字符', prefix(oldFirst, oldNext), '→', prefix(newFirst, newNext));
  } finally { store.close(); }
});

test('私聊长窗口连续滚动时分块复用历史，保留最近至少四分之三', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.store.contextLayering.maxHistoryMessages = 32;
  setRuntimeConfig(cfg);
  const store = new ChatStore(0);
  const chat = 'private:887';
  const last = [null, null], repeats = [0, 0];
  try {
    for (let i = 1; i <= 96; i++) {
      store.appendSelf(chat, { text: '历史' + i, ts: 1000 + i, mid: i });
      for (const mode of [0, 1]) {
        const window = buildPastState(store, chat, { limit: 32, blockWindow: Boolean(mode) });
        if (i >= 32) {
          assert.ok(window.count >= 24 && window.count <= 32);
          assert.equal(window.messages.at(-1).mid, String(i));
          if (i > 32 && window.messages[0].id === last[mode]) repeats[mode]++;
        }
        last[mode] = window.messages[0].id;
      }
    }
    assert.ok(repeats[1] > 40 && repeats[0] === 0);
    console.log('同一历史起点连续复用次数（普通 / 分块）', repeats);
  } finally { store.close(); }
});

test('共享上下文给每个来源独立的 24 小时窗口和面板条数', async () => {
  configWith(false, true);
  const store = new ChatStore(0, { filename: 'shared-window.sqlite' });
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const append = (chatKey, ts, text) => store.appendIncoming(chatKey, { ts, senderId: '1', text });
  append('private:1', now - day - 1, '旧私聊');
  append('private:1', now - day, '窗口边界');
  append('private:1', now - 1, '最近私聊');
  append('group:8', now - day - 1, '不活跃群');
  for (let i = 0; i < 32; i++) append('group:9', now - 100 + i, '繁忙群消息 ' + i);
  for (const chatKey of store.listChats()) store.drainUnread(chatKey);

  const history = buildPastState(store, 'private:1', { now, limit: 8 });
  assert.equal(DEFAULT_CONFIG.store.contextLayering.maxHistoryMessages, 30);
  assert.equal(history.count, 32);
  assert.deepEqual(history.messages.slice(0, 2).map((m) => m.text), ['窗口边界', '最近私聊']);
  assert.deepEqual(history.messages.slice(2).map((m) => m.text),
    Array.from({ length: 30 }, (_, i) => '繁忙群消息 ' + (i + 2)));
  assert.match(history.text, /^当前会话\n[\s\S]*\n\n\[群 9\]\n/);
  assert.doesNotMatch(history.text, /不活跃群|旧私聊/);

  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.memory.crossScopeSharedContext = true;
  cfg.store.contextLayering.maxHistoryMessages = 20;
  cfg.store.contextLayering.enabled = false;
  setRuntimeConfig(cfg);
  const shorter = buildPastState(store, 'private:1', { now });
  assert.equal(shorter.count, 22);

  const tool = buildToolDefs().find((d) => d.name === 'get_recent_messages');
  const result = await executeTool([tool], {
    chatKey: 'private:1', store,
    session: { pastStateMessageKeys: history.messages.map((m) => m.chatKey + '/' + m.id) }
  }, 'get_recent_messages', JSON.stringify({ limit: 10 }));
  const remaining = JSON.parse(result.content).messages.map((m) => m.text);
  assert.equal(remaining.length, 4);
  assert.ok(remaining.includes('[群 9] 繁忙群消息 1'));
  assert.ok(remaining.includes('旧私聊'));
  store.close();
});
