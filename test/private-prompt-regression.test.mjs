// Synthetic fixtures only. These tests prove prompt assembly and tool-to-sender
// forwarding; they do not call a model or measure its conversational behavior.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const scratchRoot = path.join(os.tmpdir(), 'opencode');
fs.mkdirSync(scratchRoot, { recursive: true });
const dataDir = fs.mkdtempSync(path.join(scratchRoot, 'private-prompt-regression-'));
process.env.QQ_AGENT_DATA_DIR = dataDir;
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
let config;
function resetConfig() {
  config = structuredClone(DEFAULT_CONFIG);
  config.admin = { ...config.admin, ownerUin: '10001' };
  config.memberNotes = { '10001': '秋楠' };
  config.persona = {
    ...config.persona, botName: '合成角色', templateId: '', participation: 'low',
    behaviorProfile: 'card', customRules: '', changedAt: 0,
    roleText: '这是合成测试角色：嘴硬、会顶嘴，也会护短偏心。按当前事情自然说话。'
  };
  config.store = { ...config.store, allCount: 50, pastStateMaxChars: 24000,
    contextLayering: { enabled: false } };
  config.skills = { enabled: true, enabledIds: [], perChat: {
    'private:10001': ['personal-briefing', 'chat-summary', 'comment-analysis', 'video-digest']
  } };
  setRuntimeConfig(config);
}
resetConfig();
const { buildSystemPrompt, buildUserPrompt, buildPastState, buildTriggerBlock } =
  await import('../src/llm/prompt.js');
const { getSkillRegistry } = await import('../src/skills/registry.js');
const { buildToolDefs } = await import('../src/tools/tools-core.js');
const { promptHistoryExclusion, filterPromptHistory } =
  await import('../src/llm/prompt-history-exclusion.js');
beforeEach(resetConfig);

const CHAT = 'private:10001';
const NOW = Date.parse('2026-12-09T00:30:00+08:00');
function entry(id, text, overrides = {}) {
  return { id, mid: id, chatKey: CHAT, ts: NOW + id * 1000,
    senderId: '10001', senderName: '合成旧昵称', self: false, text, ...overrides };
}
function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
function fixture(history = [], triggers = [entry(20, '今天聊点别的。')], extra = {}) {
  const rows = freeze(structuredClone(history));
  return {
    chatKey: CHAT, chatId: '10001', kind: 'private', peerDisplayName: '运行时昵称',
    selfNickname: '合成角色', triggerEntries: freeze(structuredClone(triggers)),
    recentCount: rows.length, lastMessageAt: NOW, selfLastMessageAt: 0,
    store: { recent: (chatKey) => rows.filter(row => row.chatKey === chatKey), listChats: () => [] },
    ...extra
  };
}

test('私聊备注名优先：过去状态和本次唤醒均显示秋楠，不给历史打管理员标记', () => {
  const ctx = fixture([entry(1, '合成历史原文。')]);
  const past = buildPastState(ctx.store, CHAT);
  const trigger = buildTriggerBlock(ctx.triggerEntries, ctx);
  const user = buildUserPrompt(ctx);
  const system = buildSystemPrompt({ chatKey: CHAT, peerDisplayName: ctx.peerDisplayName });
  assert.match(past.text, /秋楠：合成历史原文。/);
  assert.match(trigger, /秋楠：今天聊点别的。/);
  assert.match(system, /当前私聊的「秋楠」是管理员/);
  assert.equal((system.match(/【管理员】|\[管理员\]/g) || []).length, 1);
  assert.doesNotMatch(user, /【管理员】|\[管理员\]|合成旧昵称|运行时昵称/);
});

test('私聊无备注时，历史和触发批使用运行时 peerDisplayName', () => {
  config.memberNotes = {};
  const ctx = fixture([entry(1, '旧消息。')], [entry(2, '新消息。')], { peerDisplayName: '秋楠' });
  assert.match(buildPastState(ctx.store, CHAT, { peerDisplayName: ctx.peerDisplayName }).text, /秋楠：旧消息。/);
  assert.match(buildTriggerBlock(ctx.triggerEntries, ctx), /秋楠：新消息。/);
  assert.match(buildSystemPrompt({ chatKey: CHAT, peerDisplayName: '秋楠' }), /「秋楠」是管理员/);
});

test('私聊无备注和 peerDisplayName 时，使用消息 senderName，不绑定某个 QQ', () => {
  config.memberNotes = {};
  config.admin.ownerUin = '10002';
  const chatKey = 'private:10002';
  const ctx = fixture([entry(1, '另一个人的历史。', { chatKey, senderId: '10002', senderName: '秋楠' })],
    [entry(2, '另一个人的新消息。', { chatKey, senderId: '10002', senderName: '秋楠' })],
    { chatKey, chatId: '10002', peerDisplayName: '' });
  assert.match(buildPastState(ctx.store, chatKey).text, /秋楠：另一个人的历史。/);
  assert.match(buildTriggerBlock(ctx.triggerEntries, ctx), /秋楠：另一个人的新消息。/);
});

test('私聊 system 不带安静型、潜水和 atUserId 群聊说明；群聊仍保留', () => {
  const privateSystem = buildSystemPrompt({ chatKey: CHAT });
  assert.doesNotMatch(privateSystem, /安静型|潜水|atUserId|【引用与点名】|【该说\/不该说】/);
  const groupSystem = buildSystemPrompt({ chatKey: 'group:20001' });
  assert.match(groupSystem, /安静型/);
  assert.match(groupSystem, /潜水/);
  assert.match(groupSystem, /atUserId/);
  const groupCtx = fixture([], [entry(1, '合成群聊消息。')], { chatKey: 'group:20001', kind: 'group' });
  assert.match(buildTriggerBlock(groupCtx.triggerEntries, groupCtx), /\[管理员\] 秋楠/);
});

test('普通私聊不注入技能摘要，历史中的技能触发词不激活本轮技能', () => {
  const ctx = fixture([entry(1, '会前准备，帮我回顾，汇总手机通知。')]);
  const prompt = buildUserPrompt(ctx);
  const outsideHistory = prompt.replace(/【过去状态】[\s\S]*?(?=\n\n)/, '');
  assert.doesNotMatch(outsideHistory, /【可用技能】|每日秘书与会前准备|personal-briefing|chat-summary|本轮用户原话匹配/);
  assert.ok(prompt.includes('会前准备，帮我回顾，汇总手机通知。'), '历史原话仍保留');
});

test('显式触发只提示命中的技能，并引导 skill_use 与按需 skill_list', () => {
  const prompt = buildUserPrompt(fixture([], [entry(1, '请帮我做会前准备。')]));
  assert.match(prompt, /每日秘书与会前准备（personal-briefing）/);
  assert.match(prompt, /先调用 skill_use/);
  assert.match(prompt, /先调用 skill_list/);
  assert.doesNotMatch(prompt, /群聊总结（chat-summary）|comment-analysis|video-digest/);
});

test('skill_list 按需返回当前私聊完整启用目录，skill_use 才加载流程', async () => {
  const defs = buildToolDefs();
  const ctx = { chatKey: CHAT };
  const result = await defs.find(def => def.name === 'skill_list').execute(ctx, {});
  assert.notEqual(result.isError, true, result.content);
  const payload = JSON.parse(result.content);
  assert.deepEqual(payload.skills.map(skill => skill.id).sort(), [...config.skills.perChat[CHAT]].sort());
  assert.equal(ctx.pendingSkillUse, true);
  assert.equal(payload.skills.some(skill => 'instructions' in skill), false);
  assert.equal(getSkillRegistry().enabledForChat(CHAT).length, 4);
  const used = await defs.find(def => def.name === 'skill_use').execute(ctx, { id: 'personal-briefing' });
  assert.notEqual(used.isError, true, used.content);
  assert.match(JSON.parse(used.content).instructions, /【本次技能：每日秘书与会前准备】/);
  assert.equal(ctx.activeSkill.id, 'personal-briefing');
});

// Demonstration lines live in fake fixtures; they are never added to history.
const scenarios = [
  { name: '发泄', input: '今天真的烦死了，先让我骂两句，别急着给方案。',
    history: ['今天那个安排又临时变了。'], fakeOutput: ['这个安排确实够折腾。', '你接着说，我听着。'] },
  { name: '追问', input: '你刚才那句到底是什么意思？别再绕了。',
    history: ['合成角色刚才的话让我没听明白。'], fakeOutput: ['刚才那句是嘴硬，我其实在意。'] },
  { name: '重复话术', input: '我已经报平安了，别再重复那句，聊聊电影。',
    history: ['我已经到家了。', '旧轮次合成台词：先喝口水，慢慢说。'], fakeOutput: ['好，聊电影。你刚看的是哪部？'] }
];
for (const scenario of scenarios) {
  test(`合成${scenario.name}：当前输入与历史不篡改，不注入固定安抚台词`, () => {
    const history = scenario.history.map((text, i) => entry(i + 1, text,
      i === 1 ? { self: true, senderId: 'self', senderName: '我' } : {}));
    const ctx = fixture(history, [entry(20, scenario.input)]);
    const before = structuredClone({ history, triggers: ctx.triggerEntries });
    const prompt = buildUserPrompt(ctx);
    assert.ok(prompt.includes(`秋楠：${scenario.input}`));
    for (const text of scenario.history) assert.ok(prompt.includes(text), text);
    assert.deepEqual(history, before.history);
    assert.deepEqual(ctx.triggerEntries, before.triggers);
    const outsideHistory = prompt.replace(/【过去状态】[\s\S]*?(?=\n\n)/, '');
    assert.doesNotMatch(outsideHistory, /先喝口水，慢慢说|抱抱你|我永远在这里|70%|顺毛|见弱即收/);
    for (const text of scenario.fakeOutput) assert.ok(!prompt.includes(text), '合成输出不能伪装成历史或示范注入');
    assert.match(buildSystemPrompt({ chatKey: CHAT }), /嘴硬、会顶嘴，也会护短偏心/);
  });

  test(`合成${scenario.name}：send_message 将给定文字原样转交 fake sender（不代表模型效果）`, async () => {
    const calls = [];
    const ctx = {
      chatKey: CHAT, kind: 'private', chatId: '10001', behaviorProfile: 'card',
      session: { id: 'synthetic-session', leaseId: 'synthetic-lease', sent: [] }, emit() {},
      sender: { async sendTextBatch(chatKey, messages, options) {
        calls.push({ chatKey, messages: [...messages], options });
        return { sent: messages.map((text, i) => ({ text, messageId: i + 1, at: NOW })), failed: [] };
      } }
    };
    const original = [...scenario.fakeOutput];
    const result = await buildToolDefs().find(def => def.name === 'send_message').execute(ctx,
      { inner_thought: '合成测试', messages: original });
    assert.notEqual(result.isError, true, result.content);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].chatKey, CHAT);
    assert.deepEqual(calls[0].messages, scenario.fakeOutput);
    assert.deepEqual(original, scenario.fakeOutput);
    assert.deepEqual(ctx.session.sent.map(row => row.text), scenario.fakeOutput);
    assert.equal(calls[0].options.preserveCode, true);
  });
}

const EXCLUSION = {
  enabled: false, chatKey: CHAT,
  ranges: [{ from: '2026-12-09T00:07:00+08:00', to: '2026-12-09T00:28:59.999+08:00' }]
};
const FROM = Date.parse(EXCLUSION.ranges[0].from);
const TO = Date.parse(EXCLUSION.ranges[0].to);
function enableExclusion(patch = {}) {
  config.conversation.promptHistoryExclusion = { ...structuredClone(EXCLUSION), enabled: true, ...patch };
}

test('历史排除默认关闭；示例配置未开启时不排除，开启后范围为 epoch ms', () => {
  assert.equal(DEFAULT_CONFIG.conversation.promptHistoryExclusion.enabled, false);
  assert.deepEqual(promptHistoryExclusion(DEFAULT_CONFIG, CHAT), []);
  config.conversation.promptHistoryExclusion = structuredClone(EXCLUSION);
  assert.deepEqual(promptHistoryExclusion(config, CHAT), []);
  enableExclusion();
  assert.deepEqual(promptHistoryExclusion(config, CHAT), [{ from: FROM, to: TO }]);
});

test('历史排除是指定私聊的闭区间，包含双方消息，保留边界外消息且不改原数组', () => {
  enableExclusion();
  const rows = freeze([
    entry(1, '边界之前', { ts: FROM - 1 }),
    entry(2, '起点入区间', { ts: FROM }),
    entry(3, '区间内自己的发言', { ts: FROM + 1, self: true, senderId: 'self' }),
    entry(4, '终点入区间', { ts: TO }),
    entry(5, '边界之后', { ts: TO + 1 })
  ]);
  const original = structuredClone(rows);
  assert.deepEqual(filterPromptHistory(rows, config, CHAT).map(row => row.id), [1, 5]);
  assert.deepEqual(rows, original);
});

test('历史排除不影响其他私聊或群聊，且群聊不能成为排除目标', () => {
  enableExclusion();
  const rows = freeze([entry(1, '其他会话保留', { ts: FROM })]);
  for (const chatKey of ['private:10002', 'group:10001', 'group:20001']) {
    assert.deepEqual(promptHistoryExclusion(config, chatKey), []);
    assert.deepEqual(filterPromptHistory(rows, config, chatKey), rows);
  }
  enableExclusion({ chatKey: 'group:10001' });
  assert.deepEqual(promptHistoryExclusion(config, 'group:10001'), []);
});

test('非法范围、缺少时区和非 true 开关不产生有效排除范围', () => {
  for (const ranges of [[], null, [{ from: '坏日期', to: EXCLUSION.ranges[0].to }],
    [{ from: TO, to: FROM }], [{ from: NaN, to: Infinity }],
    [{ from: '2026-12-09T00:07:00', to: '2026-12-09T00:29:00' }],
    [{ from: null, to: null }], [null]]) {
    enableExclusion({ ranges });
    assert.deepEqual(promptHistoryExclusion(config, CHAT), [], JSON.stringify(ranges));
  }
  for (const enabled of [false, undefined, 0, 1, 'true']) {
    enableExclusion({ enabled });
    assert.deepEqual(promptHistoryExclusion(config, CHAT), []);
  }
});

test('结构化 reply 的排除时间戳及同批已移除消息 ID 不得泄漏，保留无关引用', () => {
  enableExclusion();
  const rows = freeze([
    entry(1, '要排除的原消息', { ts: FROM, mid: 101 }),
    entry(2, '按时间戳去除引用', { ts: TO + 1,
      reply: { ts: FROM, sender: '秋楠', text: '隐藏引用 A' } }),
    entry(3, '按消息 ID 去除引用', { ts: TO + 2,
      reply: { messageId: 101, sender: '秋楠', text: '隐藏引用 B' } }),
    entry(4, '保留区间外引用', { ts: TO + 3,
      reply: { ts: FROM - 1, sender: '秋楠', text: '保留引用 C' } })
  ]);
  const original = structuredClone(rows);
  const filtered = filterPromptHistory(rows, config, CHAT);
  assert.deepEqual(filtered.map(row => row.id), [2, 3, 4]);
  assert.equal(filtered[0].reply, null);
  assert.equal(filtered[1].reply, null);
  assert.deepEqual(filtered[2].reply, rows[3].reply);
  assert.deepEqual(rows, original);
});

test('启用过滤后过去状态与本次唤醒都排除目标区间，存档 fixture 保持原样', () => {
  enableExclusion();
  const ctx = fixture([
    entry(1, '历史保留标记', { ts: FROM - 1 }),
    entry(2, '历史排除标记', { ts: FROM }),
    entry(3, '历史引用保留正文', { ts: TO + 1,
      reply: { ts: FROM, sender: '秋楠', text: '历史隐藏引用标记' } })
  ], [
    entry(4, '触发排除标记', { ts: TO }),
    entry(5, '当前输入保留标记', { ts: TO + 1,
      reply: { ts: FROM, sender: '秋楠', text: '触发隐藏引用标记' } })
  ]);
  const historyBefore = structuredClone(ctx.store.recent(CHAT));
  const triggersBefore = structuredClone(ctx.triggerEntries);
  const past = buildPastState(ctx.store, CHAT);
  const prompt = buildUserPrompt(ctx);
  assert.match(past.text, /历史保留标记/);
  assert.doesNotMatch(past.text, /历史排除标记|历史隐藏引用标记/);
  assert.match(prompt, /当前输入保留标记/);
  assert.doesNotMatch(prompt, /历史排除标记|触发排除标记|历史隐藏引用标记|触发隐藏引用标记/);
  assert.deepEqual(ctx.store.recent(CHAT), historyBefore);
  assert.deepEqual(ctx.triggerEntries, triggersBefore);
});

test('引用区间内的较早存档时，移除正文里入库的引用前缀，保留当前正文', () => {
  enableExclusion();
  const reply = { messageId: 101, sender: '秋楠', text: 'SYNTHETIC_HIDDEN_QUOTE' };
  const rows = freeze([entry(10, '[引用#101·秋楠：SYNTHETIC_HIDDEN_QUOTE] 当前追问', { ts: TO + 1, reply })]);
  const lookedUp = [];
  const filtered = filterPromptHistory(rows, config, CHAT, id => {
    lookedUp.push(id);
    return String(id) === '101' ? { ts: FROM } : null;
  });
  assert.deepEqual(lookedUp, [101]);
  assert.equal(filtered[0].reply, null);
  assert.equal(filtered[0].text, '当前追问');
  assert.match(rows[0].text, /SYNTHETIC_HIDDEN_QUOTE/);
});

test('关闭排除后同一份存档重新展示，其他会话 prompt 继续保留自己的历史', () => {
  enableExclusion();
  const history = [entry(1, '区间内原存档', { ts: FROM })];
  const ctx = fixture(history);
  assert.doesNotMatch(buildUserPrompt(ctx), /区间内原存档/);
  config.conversation.promptHistoryExclusion.enabled = false;
  assert.match(buildUserPrompt(ctx), /区间内原存档/);
  enableExclusion();
  for (const chatKey of ['private:10002', 'group:20001']) {
    const other = fixture([entry(1, '其他会话自己的历史', { ts: FROM, chatKey })], [],
      { chatKey, kind: chatKey.startsWith('group:') ? 'group' : 'private' });
    assert.match(buildUserPrompt(other), /其他会话自己的历史/);
  }
});

test('本地迁移模板合并性格段，不把示范对话塞入历史或保留百分比性格条款', () => {
  const template = fs.readFileSync(new URL('../examples/private-chat-migration.md', import.meta.url), 'utf8');
  const personality = template.split('## 合并后的性格与互动段')[1]?.split('## 配置片段')[0];
  assert.ok(personality, '迁移模板应有独立的合并性格段');
  for (const trait of ['嘴硬', '顶嘴', '护短', '偏心']) assert.ok(personality.includes(trait), trait);
  assert.doesNotMatch(personality, /70\s*[%％]|见弱即收|\d+\s*[%％]|顺毛/);
  assert.match(template, /enabled[^\n]*false/);
  assert.match(template, /fixture/);
  for (const scenario of scenarios) {
    for (const line of scenario.fakeOutput) assert.ok(!template.includes(line));
  }
});
