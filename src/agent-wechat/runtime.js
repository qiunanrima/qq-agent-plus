import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentWechatApi } from './api.js';
import { normalizeWechatConfig, validWxid, validWechatGroup, wechatBindingContext } from './config.js';
import { registerChannel, isWechatChat } from '../channels/registry.js';
import { COMMON_CHAT_TOOLS } from '../channels/tool-policy.js';
import { readWechatImages } from './media.js';
import { sanitizeUserText, formatClockTime } from '../core/util.js';

export const wechatChatKey = (account, wxid) => `${validWechatGroup(wxid) ? 'group' : 'private'}:wechat_${createHash('sha256').update(JSON.stringify([account, wxid])).digest('hex')}`;

/** Protocol adapter only: messages enter the existing store/orchestrator. */
export class AgentWechatChannel {
  constructor({ dataDir, getConfig, store, orchestrator, emit = () => {}, log = () => {}, api }) {
    Object.assign(this, { getConfig, store, orchestrator, emit, log });
    this.api = api || new AgentWechatApi(getConfig);
    this.file = path.join(dataDir, 'agent-wechat', 'ingress.json');
    this.state = null; this.controller = null; this.task = null; this.error = ''; this.online = false;
    this.sentCounts = new Map();
    this.mediaJobs = new Map();
    this.nameCache = new Map();
    this.unregister = null;
    this.lifecycle = Promise.resolve();
    this.generation = 0;
  }
  attach() { this.unregister ||= registerChannel('wechat', this); }
  config() { return normalizeWechatConfig(this.getConfig().agentWechat); }
  async contacts(cursor = '', groups = false) {
    if (typeof cursor !== 'string' || cursor.length > 1024) throw new Error('微信联系人游标无效');
    const data = await this.api.request(`/${groups ? 'groups' : 'contacts'}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    if (!Array.isArray(data.items)) throw new Error('微信联系人列表无效');
    const text = value => typeof value === 'string' ? value.slice(0, 160) : '';
    return { items: data.items.slice(0, 100).filter(row => (groups ? validWechatGroup(row.username || row.id) : validWxid(row.username || row.id))
      && (groups || !['system', 'group'].includes(row.classification?.category))).map(row => ({
      wxid: row.username || row.id, name: text(row.remark || row.nickname || row.displayName || row.username || row.id),
      nickname: text(row.nickname), remark: text(row.remark), alias: text(row.alias)
    })), nextCursor: typeof data.nextCursor === 'string' && data.nextCursor.length <= 1024 ? data.nextCursor : null,
    partial: data.coverage?.partial === true };
  }
  read() {
    if (this.state) return this.state;
    try {
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!s || !s.accounts || typeof s.accounts !== 'object' || Array.isArray(s.accounts)) throw new Error('Invalid cursor state');
      this.state = s;
    } catch (e) { if (e.code !== 'ENOENT') throw new Error('微信游标文件无效，保留原数据'); }
    return this.state ||= { accounts: {} };
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    try { fs.writeFileSync(tmp, JSON.stringify(this.read()), { mode: 0o600, flush: true }); fs.renameSync(tmp, this.file); }
    finally { fs.rmSync(tmp, { force: true }); }
  }
  peer(key) { const c = this.config(); return [...c.allow, ...c.groups].find(id => wechatChatKey(c.accountId, id) === key) || ''; }
  allowed(key) { try { return this.config().enabled && !!this.peer(key); } catch { return false; } }
  bindingContext(key, participantIds) { return wechatBindingContext(this.config(), { chatKey: key, wechatPeer: this.peer(key), participantIds }); }
  async members(thread, signal) {
    const c = this.config(), scope = `${c.endpoint}:${c.accountId}:${thread}`;
    const cached = this.nameCache.get(scope);
    if (cached && cached.expires > Date.now()) return cached.rows;
    const rows = [], seen = new Set(); let cursor = '';
    const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(5000)]);
    try {
      for (let page = 0; page < 20; page++) {
        const data = await this.api.request(`${validWechatGroup(thread) ? `/groups/${encodeURIComponent(thread)}/members` : '/contacts'}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { signal: deadline });
        if (!Array.isArray(data.items)) break;
        for (const row of data.items) {
          const id = row.username || row.id;
          if (!validWxid(id) || seen.has(id)) continue;
          seen.add(id); rows.push({ id, name: sanitizeUserText(String(row.roomDisplayName || row.remark || row.nickname || row.displayName || row.mentionName || id)).slice(0, 100) });
        }
        if (!data.nextCursor || data.nextCursor === cursor) break;
        cursor = data.nextCursor;
      }
    } catch { /* Names are optional; never interrupt message receipt. */ }
    if (signal?.aborted) signal.throwIfAborted();
    if (this.nameCache.size >= 100) this.nameCache.delete(this.nameCache.keys().next().value);
    this.nameCache.set(scope, { rows: rows.length ? rows : cached?.rows || [], expires: Date.now() + (rows.length ? 300000 : 30000) });
    return this.nameCache.get(scope).rows;
  }
  linkedQq(key) {
    const id = this.peer(key);
    return id ? this.config().bindings[id] || '' : '';
  }
  systemPrompt(persona) {
    return `你正在微信私聊或群聊（以本轮会话为准），名字是「${persona.botName || ''}」。遵循角色设定：\n${persona.roleText || ''}\n`
      + '只使用本轮实际提供的工具。用 send_message 回复当前微信会话，用 finish 提交非空 summary 结束。'
       + '收到图片或表情包时先用 get_message_images 查看当前微信消息；读取失败就说明看不到，不可编造画面或操作 QQ。';
  }
   toolsFor(key, definitions) {
    return definitions.filter(d => COMMON_CHAT_TOOLS.has(d.name) || ['list_stickers', 'get_sticker_image', 'send_sticker', 'get_active_members'].includes(d.name)).map(def => {
      if (def.name === 'get_active_members') return { ...def, description: '查看当前微信会话成员的 wxid 和群名片/昵称，不查询 QQ。', execute: async ctx => {
        if (!this.allowed(key)) return { isError: true, content: '微信会话已停止' };
        const rows = await this.members(this.peer(key), ctx.signal);
        return { content: JSON.stringify({ members: rows.filter(row => key.startsWith('group:') || row.id === this.peer(key))
          .map(row => ({ ...row, linkedQq: this.config().bindings[row.id] || '' })) }) };
      } };
      if (['list_stickers', 'get_sticker_image', 'send_sticker'].includes(def.name)) return { ...def,
        description: def.name === 'list_stickers' ? '搜索可用于微信的本地表情图片；不访问 QQ。'
          : def.name === 'get_sticker_image' ? '查看本地表情图片。' : '将本地表情作为普通图片发送到当前微信会话；不是原生微信表情，不支持引用或@。',
        execute: async (ctx, args = {}) => {
          try {
            if (!this.allowed(key) || ctx.signal?.aborted) throw new Error('微信会话已停止');
            if (def.name === 'list_stickers') {
              const query = String(args.query || '').toLowerCase();
              const rows = (ctx.stickers?.entries || []).filter(row => row.localFile && `${row.id} ${row.desc || ''} ${row.localNote || ''}`.toLowerCase().includes(query));
              return { content: JSON.stringify({ stickers: rows.slice(0, Math.min(100, Math.max(1, Number(args.limit) || 24))).map(row => ({ id: row.id, desc: row.desc, localNote: row.localNote })), total: rows.length }) };
            }
            const image = ctx.stickers?.readImage(args.stickerId);
            if (!image?.buffer?.length || image.buffer.length > 12 * 1024 * 1024) throw new Error('该表情没有可用的本地图片，或超过 12 MiB；未调用 QQ');
            if (def.name === 'get_sticker_image') {
              if (image.buffer.length > 4 * 1024 * 1024) throw new Error('本地表情超过模型看图大小限制');
              return { content: [{ type: 'image_url', image_url: { url: `data:${image.contentType};base64,${image.buffer.toString('base64')}` } }] };
            }
            if (args.replyToMessageId || args.atUserId) throw new Error('微信图片暂不支持引用或@，未发送');
            const source = await this.api.request('/uploads', { upload: { bytes: image.buffer, mime: image.contentType }, signal: ctx.signal });
            if (typeof source.id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(source.id)) throw new Error('微信图片上传返回无效，未发送');
            const result = await this.sendTextBatch(key, ['[表情图片]'], { runId: ctx.session.leaseId, signal: ctx.signal, imageSourceId: source.id });
            ctx.session.sent.push(...result.sent.map(row => ({ ...row, type: 'image' })));
            ctx.emit?.('session-update', ctx.session.id);
            return { content: JSON.stringify({ sent: result.sent.length, note: '已作为普通图片发送；不是原生微信表情。' }) };
          } catch (error) { return { isError: true, reportIncident: false, content: error.message }; }
        } };
      if (def.name === 'get_message_images') return { ...def, description: '查看当前微信会话中的图片或表情包。用聊天记录中的完整微信消息 ID；不可调用 QQ、OneBot 或任意文件读取。',
        parameters: { type: 'object', properties: { messageId: { type: 'string' }, messageIds: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string' } } }, anyOf: [{ required: ['messageId'] }, { required: ['messageIds'] }] },
        execute: (ctx, args) => readWechatImages(this, key, ctx, args) };
      if (def.name === 'send_message') return { ...def, description: '向当前微信私聊发送文字；messages 为字符串或字符串数组，不可指定其他目标。',
         parameters: { type: 'object', properties: { messages: def.parameters.properties.messages }, required: ['messages'] } };
       return def;
    });
  }
  status() {
    const c = this.config();
    return { enabled: c.enabled, graduated: c.graduated, running: !!this.controller, online: this.online, error: this.error,
      config: c, peers: [...c.allow, ...c.groups].map(wxid => ({ wxid, qq: c.bindings[wxid] || '', chatKey: wechatChatKey(c.accountId, wxid) })) };
  }
  sync() { return this.queueLifecycle(true); }
  stop() { return this.queueLifecycle(false); }
  queueLifecycle(start) {
    const generation = ++this.generation;
    const task = this.lifecycle.then(async () => {
      // Use the unqueued stop internally: awaiting public stop here would await ourselves.
      await this.stopCurrent();
      if (!start || generation !== this.generation || !this.config().enabled) return;
      this.attach();
      const controller = this.controller = new AbortController();
      this.task = this.loop(controller.signal).catch(() => {
        if (!controller.signal.aborted) this.error = '微信接入已停止，请检查本地服务与渠道设置';
      }).finally(() => {
        if (this.controller === controller) { this.online = false; this.controller = null; }
      });
    });
    // Return failures to the caller, while allowing a later configuration to recover.
    this.lifecycle = task.catch(() => {});
    return task;
  }
  async stopCurrent() {
    this.controller?.abort();
    // Do not touch QQ timers, controllers, pool or queue.
    for (const key of this.orchestrator.controllers?.keys?.() || []) {
      if (isWechatChat(key)) this.orchestrator.controllers.get(key)?.abort(Object.assign(new Error('微信设置改变'), { code: 'RUN_CANCELLED' }));
    }
    await this.task; this.task = null; this.controller = null; this.online = false;
    this.unregister?.(); this.unregister = null;
  }
  async dispose() { await this.stop(); }
  async loop(signal) {
    const c = this.config(), scope = `${c.endpoint}:${c.accountId}`;
    const journal = this.read().accounts[scope] ||= { cursor: '0', initialized: false };
    while (!signal.aborted && this.config().enabled) {
      try {
        const status = await this.api.request('', { signal });
        this.online = status.authenticated === true && status.connection === 'online';
        if (!this.online) throw new Error('微信未连接');
        const page = await this.api.request(`/events?after=${encodeURIComponent(journal.cursor)}&limit=100`, { signal });
        if (!Array.isArray(page.items) || !/^\d+$/.test(page.nextCursor || '')) throw new Error('Invalid events');
        for (const event of page.items) {
          signal.throwIfAborted();
          if (journal.initialized) await this.receive(event, signal);
        }
        journal.cursor = page.nextCursor;
        if (page.items.length < 100) journal.initialized = true;
        this.save(); this.error = '';
        await delay(page.items.length === 100 ? 100 : 2000, null, { signal });
      } catch {
        if (signal.aborted) break;
        this.online = false; this.error = '微信接口不可用；仅暂停微信收取，QQ 继续运行';
        await delay(5000, null, { signal }).catch(() => {});
      }
    }
  }
  async receive(event, signal) {
    const d = event?.data, c = this.config();
    if (event?.kind !== 'message.committed' || d?.direction !== 'incoming' || d.origin !== 'live'
      || !(validWechatGroup(d.threadId) ? c.groups : c.allow).includes(d.threadId) || typeof d.messageId !== 'string'
      || d.messageId.length > 2048 || !Number.isFinite(Date.parse(event.createdAt)) || Math.abs(Date.now() - Date.parse(event.createdAt)) > 120000) return;
    const message = await this.api.request(`/messages/${encodeURIComponent(d.messageId)}`, { signal });
    if (message.threadId !== d.threadId || message.direction !== 'incoming' || ![1, 3, 47].includes(message.type)
      || (validWechatGroup(d.threadId) ? !validWxid(message.senderId) : message.senderId && message.senderId !== d.threadId)
      || message.type === 1 && (typeof message.body !== 'string' || !message.body.trim())) return;
    signal.throwIfAborted();
    if (!this.config().enabled || !(validWechatGroup(d.threadId) ? this.config().groups : this.config().allow).includes(d.threadId)) return;
    const chatKey = wechatChatKey(c.accountId, d.threadId);
    const names = await this.members(d.threadId, signal);
    if (!this.allowed(chatKey)) return;
    const row = this.store.appendIncoming(chatKey, { mid: d.messageId, ts: Date.parse(event.createdAt),
      senderId: message.senderId || d.threadId, senderName: names.find(row => row.id === (message.senderId || d.threadId))?.name || message.senderName || message.senderId || d.threadId,
      text: message.type === 1 ? sanitizeUserText(message.body).slice(0, 8000) : message.type === 47 ? '[表情包]' : '[图片]',
      media: message.type === 1 ? [] : [{ kind: 'image', channel: 'wechat', messageId: d.messageId }], channel: 'wechat' });
    if (!row.duplicate) {
      try { this.log(`[agent-wechat] 私聊已进入统一 Agent：${chatKey}`); } catch { /* Logging cannot suppress ingress. */ }
      this.emit('chat-update', chatKey); this.orchestrator.onIncoming(chatKey, row);
    }
  }
  async sendTextBatch(chatKey, messages, options = {}) {
    const wxid = this.peer(chatKey), list = Array.isArray(messages) ? messages : [messages];
    if (!wxid || !this.allowed(chatKey) || !list.length || list.length > 4
      || list.some(t => typeof t !== 'string' || !t.trim() || t.length > 2000)) throw new Error('微信当前会话不可发送或文字超限');
    if (options.runId && this.store.hasUncertainEffects(options.runId)) throw new Error('Delivery uncertain; batch held');
    const countKey = options.runId || chatKey;
    if ((this.sentCounts.get(countKey) || 0) + list.length > 4) throw new Error('微信每轮最多发送四条文字');
    this.sentCounts.set(countKey, (this.sentCounts.get(countKey) || 0) + list.length);
    if (this.sentCounts.size > 100) this.sentCounts.delete(this.sentCounts.keys().next().value);
    const sent = [];
    for (const text of list) {
      options.signal?.throwIfAborted();
      if (!this.allowed(chatKey)) throw new Error('微信会话已停用');
      const id = this.store.beginSend(chatKey, options.runId, { type: options.imageSourceId ? 'image' : 'text', text, channel: 'wechat' });
      let result;
      try {
        result = await this.api.request('/sends', { body: options.imageSourceId ? { kind: 'image', threadId: wxid, sourceId: options.imageSourceId } : { kind: 'text', threadId: wxid, text }, key: `qq-agent-wechat-${id}`, signal: options.signal });
        if (options.imageSourceId) {
          const jobId = result.id;
          for (let i = 0; !['completed', 'failed', 'cancelled', 'unknown', 'needs_review'].includes(result.state); i++) {
            if (i >= 30 || typeof jobId !== 'string' || result.id !== jobId) throw new Error('微信图片发送结果未知');
            await delay(500, null, { signal: options.signal });
            result = await this.api.request(`/jobs/${encodeURIComponent(jobId)}`, { signal: options.signal });
          }
          if (result.id !== jobId || result.accountId !== this.config().accountId || result.threadId !== wxid
            || result.state !== 'completed' || !result.serverMessageId) throw new Error('微信图片发送未确认');
          result = { state: 'accepted', destination: wxid, serverId: result.serverMessageId };
        }
        for (let i = 0; ['queued', 'submitting', 'sending'].includes(result.state); i++) {
          if (i >= 20 || typeof result.id !== 'string') throw new Error('微信发送结果未知');
          await delay(500, null, { signal: options.signal });
          result = await this.api.request(`/sends/${encodeURIComponent(result.id)}`, { signal: options.signal });
        }
        if (result.state !== 'accepted' || result.destination !== wxid || !result.serverId) throw new Error('微信发送未确认');
      } catch {
        this.store.finishSend(id, { error: '微信发送结果未知，请核对；不会自动重发', outcome: 'unknown' });
        throw new Error('Delivery uncertain; batch held');
      }
      // Once accepted, bookkeeping must never be reported to the model as a failed send.
      try { this.store.finishSend(id, { messageId: result.serverId }); } catch { /* retained as uncertain */ }
      const ts = Date.now();
      try { this.store.appendSelf(chatKey, { mid: result.serverId, text, ts, media: [] }); this.emit('chat-update', chatKey); } catch { /* already accepted */ }
      sent.push({ text, messageId: result.serverId, at: formatClockTime(ts) });
      try { this.log(`[agent-wechat] 微信服务器已接受发送：${chatKey}；messageId=${result.serverId}`); } catch { /* Already accepted. */ }
    }
    return { sent, failed: [] };
  }
}
