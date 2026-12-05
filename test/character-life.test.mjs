import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'qqa-life-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const { updateConfig } = await import('../src/core/config.js');
const { openDatabase } = await import('../src/core/sqlite.js');
const { formatQuoteRef } = await import('../src/core/util.js');
const { interactionAdjustments, interactionKind } = await import('../src/character-life/emotion.js');
const { lifeStatus, observeLife, analyzeLife, reflectLife, backupLife, clearLife } = await import('../src/character-life/index.js');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
test('启停、去重、会话隔离和可视化数据', async () => {
  const now=Date.now();
  const input={persona:{botName:'茉雪儿'},chatKey:'group:42',now,triggerEntries:[{id:1,senderId:'10',text:'下次一起玩',ts:now}]};
  assert.equal(observeLife(input),'');
  assert.equal(lifeStatus().profiles.length,0);
  assert.equal(fs.existsSync(path.join(dir,'character-life.sqlite')),false);
  updateConfig({characterLife:{enabled:true}});
  assert.doesNotMatch(observeLife(input),/相关的历史约定/);
  observeLife(input);
  assert.equal(lifeStatus().profiles[0].events.length,1);
  assert.equal(Object.keys(lifeStatus().profiles[0].dimensions).length,6);
  reflectLife(now+86400000);
  assert.ok(lifeStatus(now+86400000).profiles[0].reflections.length);
  updateConfig({characterLife:{enabled:false}});
  assert.equal(observeLife(input),'');
  assert.equal(lifeStatus().profiles[0].events.length,1);
  const backups=path.join(dir,'backup');
  fs.mkdirSync(backups);
  backupLife(backups,dir);
  clearLife(dir);
  assert.ok(fs.statSync(path.join(backups,'character-life.sqlite')).size);
  assert.deepEqual(lifeStatus().profiles,[]);
});

const persona = { botName: '测试角色' };
const now = Date.parse('2026-11-19T12:00:00+08:00');
const day = 86400000;
function observe(chatKey, triggerEntries, at = now) {
  return observeLife({ persona, chatKey, now: at, triggerEntries });
}

test.beforeEach(() => {
  clearLife(dir);
});

test('上海自然日的最早重算日期不会被半天计数覆盖', () => {
  updateConfig({ characterLife: { enabled: true } });
  const morning = Date.parse('2026-11-13T08:00:00+08:00');
  const afternoon = Date.parse('2026-11-13T16:00:00+08:00');
  observe('group:1', [
    { id: 1, senderId: '10', text: '你好', ts: morning },
    { id: 2, senderId: '10', text: '你好', ts: afternoon }
  ]);
  reflectLife(now - day);
  const count = () => lifeStatus(now).profiles[0].reflections.find(row => row.date === '2026-11-13')?.count;
  assert.equal(count(), 2);
  reflectLife(now);
  assert.equal(count(), 2);
});

test('没有互动也提供六维基线，晚间的多日互动可推迟节律且可以关掉微调', () => {
  updateConfig({ characterLife: { enabled: true, sleepStart: '00:00', sleepEnd: '07:00', adaptive: true } });
  assert.equal(Object.keys(lifeStatus(now, persona).profiles[0].dimensions).length, 6);
  const at = Date.parse('2026-11-19T23:10:00+08:00');
  for (let date = 18; date <= 19; date++) {
    observe('group:1', [21,22,23].map(hour => ({ id: date * 100 + hour, senderId:'10', text:'你好',
      ts: Date.parse(`2026-11-${date}T${hour}:00:00+08:00`) })), at);
  }
  const adaptive = lifeStatus(at).profiles[0];
  assert.ok(adaptive.rhythmShift > 0);
  updateConfig({ characterLife: { adaptive: false } });
  const fixed = lifeStatus(at).profiles[0];
  assert.equal(fixed.rhythmShift, 0);
  assert.notDeepEqual(adaptive.rhythm, fixed.rhythm);
});

test('明确反馈即时改变情绪，普通文字互动只小幅影响孤独感', () => {
  updateConfig({ characterLife: { enabled: true, adaptive: false }, humanize: { enabled: false } });
  const at = seconds => now + seconds * 1000;
  const mood = seconds => lifeStatus(at(seconds), persona).profiles[0].dimensions;
  const send = (id, text) => observe('private:10', [{ id, senderId: '10', text, ts: at(id) }], at(id));
  const baseline = mood(0);
  send(1, '[图片]');
  assert.deepEqual(mood(1), baseline);
  send(2, '额度没了');
  assert.equal(mood(2).愉悦, baseline.愉悦);
  assert.equal(mood(2).愤怒, baseline.愤怒);
  assert.ok(mood(2).孤独感 < baseline.孤独感);
  send(3, '谢谢');
  const thanked = mood(3);
  assert.ok(thanked.愉悦 > baseline.愉悦);
  assert.ok(thanked.安全感 > baseline.安全感);
  send(3, '谢谢');
  assert.deepEqual(mood(3), thanked);
  send(4, '你说话太冲');
  assert.ok(mood(4).愤怒 > thanked.愤怒);
  send(5, '对不起');
  assert.ok(mood(5).愤怒 < mood(4).愤怒);
  assert.ok(mood(12 * 3600).愤怒 < mood(4).愤怒);
});

test('后台补正旧事件，可用完整短句作证，拒绝从长句截取短词作证', async () => {
  updateConfig({ characterLife: { enabled: true, adaptive: false } });
  const chat = 'private:10';
  const messages = [
    { id: 1, senderId: '10', text: '谢谢', ts: now },
    { id: 2, senderId: '10', text: '暖气坏了，我得联系物业', ts: now + 10 },
    { id: 3, senderId: '10', text: '好暖', ts: now + 20 }
  ];
  observe(chat, messages, now + 20);
  const db = openDatabase(path.join(dir, 'character-life.sqlite'));
  try { db.prepare("UPDATE events SET kind='互动' WHERE kind='称赞'").run(); }
  finally { db.close(); }
  assert.equal(await analyzeLife({
    persona, chat, messages, now: now + 20, allowed: () => true,
    complete: async () => ({ events: [
      { index: 1, quote: '暖气', delta: [-15, 15, 15, 0, 0, 0] },
      { index: 2, quote: '好暖', delta: { 愉悦: 6, 悲伤: 0, 愤怒: 0, 精力: 0, 安全感: 5, 孤独感: 0 } }
    ] })
  }), 3);
  const profile = lifeStatus(now + 20).profiles[0];
  assert.ok(profile.events.some(event => event.kind === '称赞'));
  assert.ok(profile.dimensions.愉悦 >= 60);
  assert.equal(profile.dimensions.愤怒, 5);
});

test('已验证的全零情绪覆盖关键词，缺失分析仍使用关键词', () => {
  const conflict = { kind: '冲突', chat: 'group:1', actor: '10', at: now };
  const baseline = interactionAdjustments([{ ...conflict, kind: '文字互动' }], now);
  assert.deepEqual(interactionAdjustments([{ ...conflict, delta: '[0,0,0,0,0,0]' }], now), baseline);
  assert.equal(interactionAdjustments([{ ...conflict, delta: '[]' }], now)[2], 9);
});

test('QQ 引用和系统表情不会作为发言者的正文进入情绪分析', async () => {
  updateConfig({ characterLife: { enabled: true, adaptive: false }, humanize: { enabled: false } });
  assert.equal(interactionKind('[引用#123·甲：滚开]好'), '文字互动');
  assert.equal(interactionKind('[引用#-123·甲：滚开[图片]]谢谢'), '称赞');
  assert.equal(interactionKind('[QQ表情14 微笑]'), '互动');
  assert.equal(interactionKind('[QQ表情14微笑]'), '互动');
  assert.equal(interactionKind('[QQ表情14]谢谢'), '称赞');
  const chat = 'group:1';
  const face = { id: 1, senderId: '10', text: '[QQ表情14 微笑]', ts: now };
  const reply = { id: 2, senderId: '10', text: '[引用#123·甲：滚开]好', ts: now + 1 };
  const baseline = lifeStatus(now, persona).profiles[0].dimensions;
  observe(chat, [face]);
  assert.deepEqual(lifeStatus(now).profiles[0].dimensions, baseline);
  observe(chat, [reply], now + 1);
  const db = openDatabase(path.join(dir, 'character-life.sqlite'));
  try {
    db.prepare('UPDATE events SET kind=? WHERE at=?').run('冲突', reply.ts);
    db.prepare('UPDATE events SET kind=? WHERE at=?').run('文字互动', face.ts);
  } finally { db.close(); }
  const analyzed = await analyzeLife({ persona, chat, messages: [face, reply], now: now + 1, allowed: () => true,
    complete: async messages => {
      assert.deepEqual(JSON.parse(messages[1].content).messages.map(row => row.text), ['好']);
      return { events: [] };
    } });
  assert.equal(analyzed, 1);
  const profile = lifeStatus(now + 1).profiles[0];
  assert.deepEqual(profile.events.map(event => event.kind), ['文字互动', '互动']);
  assert.equal(profile.dimensions.愤怒, baseline.愤怒);
});

test('未转义的历史引用边界有歧义时不归因，结构化正文仍可识别', () => {
  for (const text of ['看这里[滚开', '看这里]滚开']) {
    const reply = { messageId: '123', sender: '甲', text };
    const rendered = formatQuoteRef(reply) + '谢谢';
    assert.equal(interactionKind(rendered), '互动');
    assert.equal(interactionKind(rendered, reply), '称赞');
    assert.equal(interactionKind('谢谢' + formatQuoteRef(reply), { ...reply, bodyText: '谢谢' }), '称赞');
  }
});

test('群内只归因对角色本人的互动，后台分析也排除回复第三人的消息', async () => {
  updateConfig({ characterLife: { enabled: true, adaptive: false }, humanize: { enabled: false } });
  const messages = [
    { id: 701, senderId: '10', text: '谢谢', ts: now, reply: { senderId: '999' } },
    { id: 702, senderId: '10', text: '谢谢', ts: now + 1, mentionsSelf: true },
    { id: 703, senderId: '10', text: '谢谢', ts: now + 2, reply: { senderId: '777' } }
  ];
  observeLife({ persona, chatKey: 'group:709', selfId: '777', triggerEntries: messages, now: now + 2 });
  assert.equal(lifeStatus(now + 2, persona).profiles[0].events.length, 2);
  let analyzedTexts;
  await analyzeLife({ persona, chat: 'group:709', selfId: '777', messages, now: now + 2,
    allowed: () => true, complete: async prompts => {
      analyzedTexts = JSON.parse(prompts[1].content).messages;
      return { events: [] };
    } });
  assert.equal(analyzedTexts.length, 2);
  observeLife({ persona, chatKey: 'private:10', selfId: '777', triggerEntries: [messages[0]], now: now + 2 });
  assert.equal(lifeStatus(now + 2, persona).profiles[0].events.length, 3);
});
