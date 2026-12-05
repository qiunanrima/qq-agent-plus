import fs from 'node:fs';
import path from 'node:path';
import { MemoryV2Store, memoryError } from './store.js';
import { normalizeMemoryV2Config } from './config.js';

const SEND_METHODS = new Set(['sendTextBatch']);
const output = data => ({ content: JSON.stringify(data) });

// This module owns all state, routes, tool adapters and lifecycle. It has no
// timers: the host's existing reminder loop calls recoverReminders/dispatchDue.
export class MemoryV2 {
  constructor({ dataDir, config = () => ({}), reminders = null, effects = null, sender = null,
    now = Date.now, authorize = () => false, readMail = null, temporaryReply = null,
    onInvalidate = () => {} } = {}) {
    if (!dataDir) throw memoryError('EXPLICIT_DATABASE_REQUIRED');
    this.filename = path.join(dataDir, 'memory-v2', 'memory.sqlite');
    // ops restore swaps the entire data directory. Keep its deletion authority outside that tree.
    this.journalDir = path.resolve(dataDir) + '.memory-v2-deletions';
    this.config = config; this.reminders = reminders; this.effects = effects; this.sender = sender;
    this.now = now; this.authorize = authorize; this.readMail = readMail;
    this.temporaryReply = temporaryReply; this.onInvalidate = onInvalidate;
    this.store = null; this.active = false; this.generation = 0;
    this.inFlight = new Set();
    this.forgetPlans = new Map();
  }

  sync() {
    const enabled = normalizeMemoryV2Config(this.config().memoryV2).enabled;
    if (enabled !== this.active) {
      this.generation++;
      this.active = enabled;
      if (!enabled) this.onInvalidate(null);
    }
    if (enabled && !this.store) this.store = new MemoryV2Store({ filename: this.filename, journalDir: this.journalDir, now: this.now });
    return this.active;
  }
  inspect() {
    // Opening an existing disabled feature for inspection is explicit. A never
    // enabled module does not mkdir, create SQLite, or start background work.
    if (!this.store && fs.existsSync(this.filename)) this.store = new MemoryV2Store({ filename: this.filename, journalDir: this.journalDir, now: this.now });
    return this.store;
  }
  stop() { this.active = false; this.generation++; this.onInvalidate(null); }
  close() { this.stop(); this.store?.close(); this.store = null; }
  status() {
    this.sync();
    return { ...normalizeMemoryV2Config(this.config().memoryV2), active: this.active,
      storage: this.store ? this.store.stats() : null, scheduler: 'existing-reminder-loop',
      capabilities: { scopedRecall: true, toolRules: true, reminders: true, mailAdapter: Boolean(this.readMail), vectors: false, growth: false } };
  }
  context(identity) {
    if (!this.sync()) throw memoryError('DISABLED');
    return this.store.context(identity);
  }
  beginTurn(identity) {
    const ctx = this.context(identity);
    const turn = { ctx, ticket: this.store.ticket(ctx), generation: this.generation, recalls: 0 };
    turn.guard = () => {
      if (!this.sync() || this.generation !== turn.generation) throw memoryError('DISABLED');
      return this.store.assertEpoch(ctx, turn.ticket);
    };
    return turn;
  }
  invalidate(ctx) { this.onInvalidate(ctx); }

  wrapSender(turn, sender = this.sender) {
    return new Proxy(sender, { get: (target, key) => {
      const value = target[key];
      if (typeof value !== 'function') return value;
      if (!SEND_METHODS.has(key)) return value.bind(target);
      return (chatKey, content, options = {}) => {
        turn.guard();
        if (chatKey !== `${turn.ctx.kind}:${turn.ctx.peerId}`) throw memoryError('PRIVATE_DELIVERY_REQUIRED');
        return value.call(target, chatKey, content, { ...options, privateContext: true,
          beforeSend: () => { turn.guard(); options.beforeSend?.(); } });
      };
    } });
  }

  recall(turn, args) {
    turn.guard();
    if (++turn.recalls > 1) throw memoryError('RECALL_LIMIT');
    if (Object.keys(args).some(key => !['query', 'intent'].includes(key))) throw memoryError('INVALID_INPUT');
    const intent = args.intent || 'explicit';
    if (!['explicit', 'current', 'history'].includes(intent)) throw memoryError('INVALID_INPUT');
    return this.store.retrieve(turn.ctx, { query: String(args.query || ''), mode: intent }).map(memory => ({
      id: memory.memory_id, revision: memory.revision, content: memory.content,
      evidence: memory.epistemic_type, validFrom: memory.valid_from, validUntil: memory.valid_until
    }));
  }

  toolRules(turn) {
    turn.guard();
    // A rule can only narrow a read-only summary. It cannot authorize reading,
    // moving, deleting, marking read, or delivering to another conversation.
    return this.store.retrieve(turn.ctx, { factKey: 'mail.advertisements', conditionKey: 'mail_summary',
      subjectId: turn.ctx.actorId, mode: 'tool' });
  }
  async summarizeMail(turn) {
    turn.guard();
    if (turn.ctx.kind !== 'private' || !this.authorize({ context: turn.ctx, action: 'mail.read', destination: turn.ctx.scopeId })) throw memoryError('DENIED');
    if (!this.readMail) throw memoryError('MAIL_ADAPTER_UNAVAILABLE');
    const rules = this.toolRules(turn);
    const excludeAds = rules.some(rule => rule.content === 'ignore_advertisements');
    const messages = await this.readMail({ ownerId: turn.ctx.actorId, readOnly: true });
    turn.guard();
    if (!Array.isArray(messages)) throw memoryError('INVALID_TOOL_RESULT');
    return { source: 'external_mail_data', readOnly: true,
      items: messages.filter(message => !excludeAds || message.category !== 'advertisement').slice(0, 20)
        .map(message => ({ id: String(message.id).slice(0, 100), summary: String(message.summary || '').slice(0, 600) })) };
  }

  toolDefs(turn) {
    return [
      { name: 'recall_memory', description: '只读查询当前会话的有来源记忆，每轮最多一次。无结果不得捏造；历史结果保留有效时间。',
        parameters: { type: 'object', additionalProperties: false, properties: {
          query: { type: 'string' }, intent: { type: 'string', enum: ['explicit', 'current', 'history'] }
        }, required: ['query'] }, execute: async (_ctx, args) => output({ memories: this.recall(turn, args) }) },
      { name: 'summarize_mail', description: '在获准私聊中只读整理本人的邮件。应用已确认的筛选规则；不能发送、删除、移动或标记邮件。',
        parameters: { type: 'object', additionalProperties: false, properties: {} }, execute: async (_ctx, args) => {
          if (Object.keys(args).length) throw memoryError('INVALID_INPUT');
          return output(await this.summarizeMail(turn));
        } }
    ];
  }

  rememberMailRule(ctx, event, excludeAds) {
    return this.store.transaction(() => {
      const source = this.store.recordEvent(ctx, event);
      if (!source) throw memoryError('NO_STORE');
      const current = this.store.retrieve(ctx, { factKey: 'mail.advertisements', conditionKey: 'mail_summary', subjectId: ctx.actorId, mode: 'tool' })[0];
      const memory = this.store.reviseMemory(ctx, { sourceId: source.event_id,
        factKey: 'mail.advertisements', conditionKey: 'mail_summary', kind: 'procedure',
        content: excludeAds ? 'ignore_advertisements' : 'include_advertisements',
        expectedRevision: current?.revision || 0, migratePin: true });
      this.store.pin(ctx, memory.memory_id, { expectedRevision: memory.revision, trigger: 'mail_summary' });
      this.invalidate(ctx);
      return memory;
    });
  }

  createReminder(ctx, event, { at, content, timezone = 'Asia/Shanghai' }) {
    if (!this.reminders || !this.effects || !this.sender) throw memoryError('REMINDER_ADAPTER_UNAVAILABLE');
    if (!Number.isSafeInteger(at) || at <= this.now() + 5000 || at > this.now() + 30 * 86400000) throw memoryError('INVALID_TIME');
    try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch { throw memoryError('INVALID_TIMEZONE'); }
    const link = this.store.transaction(() => {
      const source = this.store.recordEvent(ctx, event);
      if (!source) throw memoryError('NO_STORE');
      return this.store.stageReminder(ctx, { sourceId: source.event_id, at, content, timezone });
    });
    return this.#schedule(ctx, link);
  }
  #schedule(ctx, link) {
    if (link.status !== 'pending') return link;
    this.store.assertContext(ctx);
    const payload = JSON.parse(link.payload);
    const item = this.reminders.add({ chatKey: `${ctx.kind}:${ctx.peerId}`, at: payload.at,
      text: payload.text, requestKey: link.request_key,
      memoryV2: { botId: ctx.botId, actorId: ctx.actorId, scopeId: ctx.scopeId, linkId: link.link_id } });
    this.store.settleReminder(ctx, link.link_id, 'scheduled', item.id);
    return { ...link, scheduler_id: item.id, status: 'scheduled' };
  }
  recoverReminders(botId) {
    if (!this.sync()) return;
    // The bridge recovers creation only. Due-time selection and every timer stay
    // in ReminderStore/Orchestrator. No model work and no scan of old chat logs.
    for (const scope of this.store.db.prepare("SELECT * FROM scopes WHERE bot_id=? AND kind='private' AND frozen=0").all(botId)) {
      const ctx = this.store.context({ botId, kind: 'private', peerId: scope.peer_id, actorId: scope.peer_id });
      for (const link of this.store.reminderLinks(ctx)) {
        if (link.status === 'pending') this.#schedule(ctx, link);
        if (link.status === 'canceled' && link.scheduler_id) this.reminders.cancel({ id: link.scheduler_id, chatKey: `private:${scope.peer_id}`, scrub: true });
      }
    }
  }
  #reminderContext(item, botId) {
    if (!this.sync() || !item.memoryV2 || item.memoryV2.botId !== botId) throw memoryError('DENIED');
    const ctx = this.store.context({ botId, kind: 'private', peerId: item.memoryV2.actorId, actorId: item.memoryV2.actorId });
    if (ctx.scopeId !== item.memoryV2.scopeId || item.chatKey !== `private:${ctx.actorId}`) throw memoryError('DENIED');
    const link = this.store.reminderLinks(ctx).find(link => link.link_id === item.memoryV2.linkId);
    if (!link || link.scheduler_id !== item.id || link.status !== 'scheduled' || item.status !== 'pending') throw memoryError('CANCELED');
    return { ctx, link };
  }

  async dispatchDue(item, botId) {
    if (this.inFlight.has(item.id)) return;
    this.inFlight.add(item.id);
    let effectId = null; let ctx; let link;
    try {
      ({ ctx, link } = this.#reminderContext(item, botId));
      const occurrenceId = this.reminders.ensureOccurrenceId(item.id);
      const began = this.effects.begin({ kind: 'reminder', chatKey: item.chatKey,
        idemKey: `reminder:${item.id}:${occurrenceId}`, detail: { reminderId: item.id, occurrenceId } });
      if (began.action === 'done') { this.reminders.markFired(item.id, this.now()); this.store.settleReminder(ctx, link.link_id, 'completed'); return; }
      if (began.action === 'review') {
        this.reminders.failDelivery(item.id, 'needs_reconcile');
        this.store.settleReminder(ctx, link.link_id, 'needs_reconcile'); return;
      }
      if (began.action !== 'proceed') return;
      effectId = began.id;
      const turn = this.beginTurn({ botId, kind: 'private', peerId: ctx.actorId, actorId: ctx.actorId });
      const delivered = await this.wrapSender(turn).sendTextBatch(item.chatKey, [`提醒：${item.text}`], {
        beforeSend: () => this.#reminderContext(item, botId)
      });
      if (!Array.isArray(delivered?.sent) || !delivered.sent.length || delivered.failed?.length) throw memoryError('DELIVERY_UNKNOWN');
      this.effects.settle(effectId, 'sent', { count: delivered.sent.length });
      this.reminders.markFired(item.id, this.now());
      this.store.settleReminder(ctx, link.link_id, 'completed');
    } catch (error) {
      // A guard rejection before a transport call is safe to retry later; all
      // ambiguous transport and receipt failures remain for reconciliation.
      const noSend = ['DISABLED', 'CANCELED', 'SCOPE_FROZEN', 'STALE_EPOCH', 'DENIED'].includes(error.code);
      if (effectId) {
        this.effects.settle(effectId, noSend ? 'failed' : 'unknown', { code: noSend ? error.code : 'DELIVERY_UNKNOWN' });
        if (!noSend) {
          this.reminders.failDelivery(item.id, 'needs_reconcile');
          if (ctx && link) this.store.settleReminder(ctx, link.link_id, 'needs_reconcile');
        }
      }
    } finally { this.inFlight.delete(item.id); }
  }

  cancelReminder(ctx, schedulerId) {
    this.store.assertContext(ctx);
    const link = this.store.reminderLinks(ctx).find(link => link.scheduler_id === schedulerId);
    if (!link) throw memoryError('DENIED');
    this.store.settleReminder(ctx, link.link_id, 'canceled');
    this.reminders.cancel({ id: schedulerId, chatKey: `${ctx.kind}:${ctx.peerId}`, scrub: true });
    this.invalidate(ctx);
    return { canceled: true };
  }
  planForget(ctx, memoryId) {
    const plan = this.store.planForget(ctx, memoryId);
    this.invalidate(ctx);
    this.forgetPlans.set(`${ctx.scopeId}:${ctx.actorId}`, plan);
    return plan;
  }
  commitForget(ctx, plan, taskAction) {
    if (plan.reminders.length && taskAction !== 'cancel') throw memoryError('TASK_CHOICE_REQUIRED');
    // Scrub the existing scheduler's payload while the scope is frozen. Failure
    // keeps it frozen; never report complete deletion while a write failed.
    for (const reminder of plan.reminders) if (reminder.schedulerId) {
      this.reminders.cancel({ id: reminder.schedulerId, chatKey: `${ctx.kind}:${ctx.peerId}`, scrub: true });
    }
    const result = this.store.commitForget(ctx, plan, { taskAction });
    this.forgetPlans.delete(`${ctx.scopeId}:${ctx.actorId}`);
    this.invalidate(ctx);
    return { ...result, externalCleanup: 'delivered messages and backups are outside local deletion' };
  }

  async handleIngress({ botId, kind, peerId, actorId, platformId, content, occurredAt }) {
    if (!this.sync()) return null;
    const ctx = this.context({ botId, kind, peerId, actorId });
    const event = { platformId: String(platformId), content, occurredAt: occurredAt || this.now() };
    const reply = async message => {
      await this.sender.sendTextBatch(`${kind}:${peerId}`, [message], { privateContext: true });
      return { handled: true };
    };
    try {
      const forget = /^彻底忘掉记忆\s+([a-f0-9-]+)(?:\s+(取消关联任务))?$/u.exec(content);
      if (forget) {
        const key = `${ctx.scopeId}:${ctx.actorId}`;
        const plan = this.forgetPlans.get(key) || this.planForget(ctx, forget[1]);
        if (plan.memoryId !== forget[1]) throw memoryError('CONFLICT');
        if (plan.reminders.length && !forget[2]) return await reply('关联提醒已暂停。确认清理请发送：彻底忘掉记忆 <ID> 取消关联任务。保留最少信息继续尚未接入。');
        this.commitForget(ctx, plan, forget[2] ? 'cancel' : undefined);
        return await reply('本地记忆、来源和派生记录已清理。已送达内容和旧备份不在本次清理范围。');
      }
      if (/^(?:这条|本轮|这次)(?:消息)?(?:不要记|别记|不保存)/u.test(content) || !this.store.canStore(ctx, content)) {
        // No source event, history, topic, extraction or tool context is created.
        const message = this.temporaryReply ? await this.temporaryReply({ content, identity: ctx }) : '这条内容不会保存。本轮临时对话暂未接入，提醒等持久操作未创建。';
        return await reply(message);
      }
      if (/^以后(?:都)?(?:不要记|别记)(?:任何内容|任何事)?[。！]?$/u.test(content)) {
        this.store.setNoStore(ctx); this.invalidate(ctx); return await reply('已停止保存你在本会话的新内容。');
      }
      const rule = /^(?:记住[，,:：\s]*)?以后整理邮件时(忽略广告|不要忽略广告|保留广告)[。！]?$/u.exec(content);
      if (rule) {
        const memory = this.rememberMailRule(ctx, event, rule[1] === '忽略广告');
        return await reply(`已保存邮件整理规则（修订 ${memory.revision}）。只在获准整理邮件时使用。记忆 ID：${memory.memory_id}`);
      }
      const reminder = /^(\d{1,5})\s*分钟后提醒我[，,:：\s]*(.{1,200})$/u.exec(content);
      if (reminder) {
        const link = this.createReminder(ctx, event, { at: this.now() + Number(reminder[1]) * 60000, content: reminder[2] });
        return await reply(`提醒已保存：${link.scheduler_id}`);
      }
      const cancel = /^取消提醒\s+([a-zA-Z0-9-]+)$/u.exec(content);
      if (cancel) { this.cancelReminder(ctx, cancel[1]); return await reply('提醒已取消。'); }
      const pin = /^固定记忆\s+([a-f0-9-]+)$/u.exec(content);
      if (pin) { const memory = this.store.getMemory(ctx, pin[1]); const saved = this.store.pin(ctx, memory.memory_id, { expectedRevision: memory.revision }); this.invalidate(ctx); return await reply(`已固定。固定 ID：${saved.pin_id}`); }
      const unpin = /^解除固定\s+([a-f0-9-]+)$/u.exec(content);
      if (unpin) { this.store.unpin(ctx, unpin[1]); this.invalidate(ctx); return await reply('已解除固定，恢复原衰减策略。'); }
      const silence = /^别再提记忆\s+([a-f0-9-]+)$/u.exec(content);
      if (silence) { const memory = this.store.getMemory(ctx, silence[1]); this.store.setMentionPolicy(ctx, silence[1], 'no_proactive', memory.revision); this.invalidate(ctx); return await reply('不会主动提起；明确询问时仍可查询。'); }
      return null;
    } catch (error) {
      // Include codes only: provider/SQLite exceptions may contain private text.
      return await reply(`本次操作未确认完成（${/^[A-Z_]+$/u.test(error.code || '') ? error.code : 'STORAGE_UNAVAILABLE'}）。`);
    }
  }
}
