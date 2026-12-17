import { createHash, randomUUID } from 'node:crypto';
import { memoryError, normalizeText } from './store.js';
import { isInstallationContinuation, isOperationalContinuation } from './operation-context.js';

// Topic state contains IDs and small routing hints, never copied source bodies.
// These additive tables belong to this module; the shared store owns events,
// deletion lineage and the extraction outbox. No background timer/model is used.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS topic_slot_state (
  slot_id TEXT PRIMARY KEY REFERENCES topic_slots(slot_id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'chat', heat INTEGER NOT NULL DEFAULT 0,
  participants TEXT NOT NULL DEFAULT '[]', open_loop INTEGER NOT NULL DEFAULT 0,
  interrupted_slot_id TEXT, task_key TEXT,
  queued_through INTEGER NOT NULL DEFAULT 0, watermark INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS topic_event_routes (
  event_id TEXT PRIMARY KEY REFERENCES raw_events(event_id) ON DELETE CASCADE,
  slot_id TEXT REFERENCES topic_slots(slot_id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS topic_routes_slot ON topic_event_routes(slot_id);
CREATE TABLE IF NOT EXISTS topic_batches (
  slot_id TEXT NOT NULL REFERENCES topic_slots(slot_id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES async_jobs(job_id) ON DELETE CASCADE,
  through_sequence INTEGER NOT NULL, PRIMARY KEY(slot_id,job_id)
);
CREATE TABLE IF NOT EXISTS topic_focus (
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id), actor_id TEXT NOT NULL,
  slot_id TEXT REFERENCES topic_slots(slot_id) ON DELETE SET NULL,
  PRIMARY KEY(scope_id,actor_id)
);`;
const parseIds = value => { try { const ids = JSON.parse(value); return Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : []; } catch { return []; } };
const bounded = (value, fallback, max) => Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : fallback;
const recoveredStores = new WeakSet();
const pause = /^(?:先不聊(?:这个|这件事)?|暂停(?:这个话题)?|算了忘了吧)[。！!]?$/u;
const resume = /(?:继续|回到|接着|再聊)/u;
const filler = /^(?:[哈呵嘿啊]{4,}|[.。…]{4,})$/u;
// These utterances depend on the current exchange rather than introducing a
// subject. Check them before weak lexical matches can revive an unrelated slot.
const continuation = /^(?:嗯+[，,\s]*)?(?:嗯+|好(?:的|吧)?|对|是的|不是|然后呢|为什么|真的吗|继续|[这那](?:个|些)|(?:你)?(?:打开|解压|看看?|看到|看不到)(?:了)?(?:吗)?)(?:[啊呀嘛吧啦呢哦]|[。！!？?])*$/u;
const recentReference = /^(?:(?:我)?(?:刚才|刚刚|刚|前面|上面)(?:说|讲)(?:了|过)?(?:什么|啥)(?:来着)?|(?:你)?还记得我(?:刚才|刚刚|刚|前面|上面)(?:说|讲)(?:了|过)?(?:什么|啥|的(?:话|内容)?)(?:吗|么)?|(?:那)?你(?:觉得|怎么看|认为)(?:呢|怎么样))(?:[。！!？?])*$/u;
const currentHistoryQuery = /^(?:(?:你|这里|本轮)的?)?(?:历史(?:记录|消息)?|聊天记录|上下文|上(?:一)?轮(?:的)?(?:消息|内容|对话))(?:呢|在哪(?:里)?|(?:真的?)?(?:(?:一条|一点)(?:都|也)?)?(?:没有|没了|不见了)(?:了)?(?:吗|么)?|有(?:几条|多少|吗)|(?:还)?在吗)(?:[。！!？?])*$/u;
const FOCUS_TTL = 300000;
const colorAnswer = /^(?:(?:我)?(?:想要|要|喜欢|选))?(?:浅|深)?(?:蓝|红|白|黑|绿|黄|紫|粉|灰|棕|橙|米白|藏蓝)(?:色)?(?:的)?$/u;
const sizeAnswer = /^(?:(?:我)?(?:要|选|穿))?(?:xxs|xs|s|m|l|xl|xxl|xxxl|\d{1,3}|大|中|小)(?:码|号)?$/iu;
const countAnswer = /^(?:[一二两三四五六七八九十百]+|\d{1,3})(?:件|个|份|张|本|杯|只|条)?$/u;
const answerValue = value => normalizeText(value).replace(/[。！!，,\s]+$/u, '');
// Match an answer's type, not merely its length. An unrelated short statement
// after a question must still be free to start a new topic.
function answersQuestion(answer, question) {
  const value = answerValue(answer);
  if ([...value].length > 24 || !/[？?]\s*$/u.test(question)) return false;
  if (/(?:什么|哪[种个些]?).{0,4}颜色/u.test(question)) {
    return colorAnswer.test(value);
  }
  if (/(?:什么|多大|哪[种个]?).{0,4}(?:尺码|码数|尺寸)/u.test(question)) {
    return sizeAnswer.test(value);
  }
  if (/(?:几个|多少[件个份张本杯只条])/u.test(question)) {
    return countAnswer.test(value);
  }
  return false;
}
const ignored = new Set(['还是', '明天', '今天', '现在', '这个', '那个', '有点', '真的', '一下', '什么', '怎么', '看看', '可以', '我们', '你们', '的事']);
function cues(value) {
  const text = normalizeText(value).replace(/(?:还是|我|你|先|再|刚才|明天|今天|现在|这个|那个)/gu, ' ');
  const result = new Set(text.match(/[a-z][a-z0-9_-]{1,60}/gu) || []);
  for (const word of text.match(/[\p{Script=Han}]+/gu) || []) {
    for (let i = 0; i < word.length - 1; i++) if (!ignored.has(word.slice(i, i + 2))) result.add(word.slice(i, i + 2));
  }
  if (/\[(?:图片|链接图片)\]|看图|这张图|图片/u.test(text)) result.add('@image');
  return result;
}
const eventEntry = (event, ctx) => ({ id: event.event_id, mid: event.platform_id, ts: event.occurred_at,
  senderId: event.kind === 'assistant' ? ctx.botId : event.actor_id,
  senderName: event.kind === 'assistant' ? '我' : event.actor_id,
  self: event.kind === 'assistant', text: event.content, reply: null, media: [] });

function triggerLocators(entry) {
  // Only live triggers whose scoped source and actor were verified may carry
  // transport locators. Never restore quote/forward text or media descriptions.
  const media = (Array.isArray(entry.media) ? entry.media : []).slice(0, 20).flatMap(item => {
    if (!item || !['file', 'image', 'audio', 'video', 'face'].includes(item.kind)) return [];
    return [Object.fromEntries(['kind', 'file', 'fileSegId', 'url', 'faceId']
      .filter(key => typeof item[key] === 'string').map(key => [key, item[key]]))];
  });
  const replyId = entry.reply?.messageId;
  return { media, reply: typeof replyId === 'string' || typeof replyId === 'number'
    ? { messageId: String(replyId) } : null };
}

export class TopicRouter {
  #routes = new WeakSet();
  #replyInputs = new WeakMap();
  #taskRoutes = new WeakSet();
  #tasks = new WeakSet();
  constructor(store, { now = store.now, privateSlots = 3, groupSlots = 6, recentLimit = 12,
    batchSize = 12, tokenBudget = 1200, blockSize = 4 } = {}) {
    this.store = store; this.db = store.db; this.now = now;
    this.limits = { private: bounded(privateSlots, 3, 3), group: bounded(groupSlots, 6, 6) };
    this.recentLimit = bounded(recentLimit, 12, 32);
    this.batchSize = bounded(batchSize, 12, 100); this.tokenBudget = bounded(tokenBudget, 1200, 8000);
    this.blockSize = bounded(blockSize, 4, 8);
    store.transaction(() => {
      this.db.exec(SCHEMA);
      if (!recoveredStores.has(store)) {
        // A process restart abandons only the presentation slot, never retries
        // an external task. Its authoritative execution/receipt is owned elsewhere.
        const interrupted = this.db.prepare(`SELECT t.slot_id,s.interrupted_slot_id,t.scope_id FROM topic_slots t
          JOIN topic_slot_state s USING(slot_id) JOIN scopes c USING(scope_id) WHERE s.kind='task' AND c.frozen=0`).all();
        for (const task of interrupted) {
          this.db.prepare("UPDATE topic_slots SET status='available' WHERE slot_id=? AND scope_id=? AND status='suspended' AND explicit_pause=0")
            .run(task.interrupted_slot_id, task.scope_id);
          this.db.prepare('DELETE FROM topic_slots WHERE slot_id=?').run(task.slot_id);
          this.db.prepare("DELETE FROM memory_lineage WHERE child_type='topic' AND child_id=?").run(task.slot_id);
        }
      }
    });
    recoveredStores.add(store);
  }

  #slots(ctx) {
    this.store.assertContext(ctx);
    return this.db.prepare(`SELECT t.*,s.kind,s.heat,s.participants,s.open_loop,s.interrupted_slot_id,
      s.task_key,s.queued_through,s.watermark FROM topic_slots t JOIN topic_slot_state s USING(slot_id)
      WHERE t.scope_id=? ORDER BY t.last_active_at DESC,t.slot_id`).all(ctx.scopeId);
  }
  #focus(ctx) {
    return this.db.prepare('SELECT slot_id FROM topic_focus WHERE scope_id=? AND actor_id=?').get(ctx.scopeId, ctx.actorId)?.slot_id || null;
  }
  #authorizedSource(ctx, event) {
    const owner = event.actor_id === ctx.actorId ? ctx : this.store.context({ ...ctx, actorId: event.actor_id });
    return !this.store.isDeletedEvent(owner, event.platform_id) && this.store.canStore(owner, event.content);
  }
  #sources(ctx, slotId, { ids = null, after = 0 } = {}) {
    // Authorize before loading source text. A group's public messages can have
    // different actors; each actor's current no-store policy still applies.
    if (ids && !ids.length) return [];
    const selected = ids ? ` AND e.event_id IN (${ids.map(() => '?').join(',')})` : '';
    return this.db.prepare(`SELECT e.* FROM topic_event_routes r JOIN raw_events e USING(event_id)
      JOIN topic_slots t ON t.slot_id=r.slot_id AND t.scope_id=e.scope_id
      WHERE r.slot_id=? AND e.scope_id=? AND e.sequence>?${selected} AND NOT EXISTS (
        SELECT 1 FROM tombstones d WHERE d.scope_id=e.scope_id AND d.target_type='event' AND d.target_id=e.event_id)
      ORDER BY e.sequence`).all(slotId, ctx.scopeId, after, ...(ids || []))
      .filter(event => this.#authorizedSource(ctx, event));
  }
  #result(ctx, slot, source, reason, candidates = []) {
    const result = Object.freeze({ slotId: slot?.slot_id || null, sourceId: source?.event_id || null,
      reason, candidates: Object.freeze(candidates.map(candidate => Object.freeze({ slotId: candidate.slot_id, label: candidate.label }))),
      scopeId: ctx.scopeId, actorId: ctx.actorId, ticket: this.store.ticket(ctx) });
    this.#routes.add(result);
    if (slot?.kind === 'task') this.#taskRoutes.add(result);
    this.#replyInputs.set(result, new Set(source ? [source.event_id] : []));
    return result;
  }
  #check(ctx, route) {
    this.store.assertContext(ctx);
    if (!this.#routes.has(route) || route.scopeId !== ctx.scopeId || route.actorId !== ctx.actorId) throw memoryError('DENIED');
    this.store.assertEpoch(ctx, route.ticket);
  }
  #link(slotId, sourceId) {
    this.db.prepare('INSERT OR IGNORE INTO memory_lineage(child_type,child_id,parent_type,parent_id) VALUES (?,?,?,?)')
      .run('topic', slotId, 'event', sourceId);
  }
  #append(ctx, slot, source) {
    slot = this.#slots(ctx).find(current => current.slot_id === slot.slot_id);
    if (!slot) throw memoryError('DELETED_SOURCE');
    this.db.prepare('INSERT INTO topic_event_routes VALUES (?,?)').run(source.event_id, slot.slot_id);
    this.#link(slot.slot_id, source.event_id);
    const recent = [...parseIds(slot.recent_ids), source.event_id].slice(-this.recentLimit);
    const participants = [...new Set([...parseIds(slot.participants), source.actor_id])].slice(-32);
    this.db.prepare('UPDATE topic_slots SET recent_ids=?,last_active_at=max(last_active_at,?) WHERE slot_id=?')
      .run(JSON.stringify(recent), source.occurred_at, slot.slot_id);
    this.db.prepare('UPDATE topic_slot_state SET heat=min(100,heat+1),participants=?,open_loop=max(open_loop,?) WHERE slot_id=?')
      .run(JSON.stringify(participants), /担心|紧张|还没|待办|没完成/u.test(source.content) ? 1 : 0, slot.slot_id);
    const pending = this.db.prepare(`SELECT count(*) AS n FROM topic_event_routes r JOIN raw_events e USING(event_id)
      WHERE r.slot_id=? AND e.sequence>?`).get(slot.slot_id, slot.queued_through).n;
    if (pending >= this.batchSize) this.#queue(ctx, slot.slot_id);
  }
  #refreshWatermark(slotId) {
    const batches = this.db.prepare(`SELECT b.through_sequence,j.status FROM topic_batches b
      JOIN async_jobs j USING(job_id) WHERE b.slot_id=? ORDER BY b.through_sequence`).all(slotId);
    let watermark = 0;
    for (const through of [...new Set(batches.map(batch => batch.through_sequence))]) {
      if (batches.some(batch => batch.through_sequence === through && batch.status !== 'completed')) break;
      watermark = through;
    }
    if (watermark) {
      this.db.prepare('UPDATE topic_slot_state SET watermark=max(watermark,?) WHERE slot_id=?').run(watermark, slotId);
      this.db.prepare('DELETE FROM topic_batches WHERE slot_id=? AND through_sequence<=?').run(slotId, watermark);
    }
  }
  #queue(ctx, slotId) {
    const slot = this.#slots(ctx).find(slot => slot.slot_id === slotId);
    if (!slot) throw memoryError('DENIED');
    this.#refreshWatermark(slotId);
    const sources = this.#sources(ctx, slotId, { after: slot.queued_through });
    if (!sources.length) return [];
    const through = sources.at(-1).sequence;
    const jobs = [];
    for (const actorId of new Set(sources.map(source => source.actor_id))) {
      const owner = actorId === ctx.actorId ? ctx : this.store.context({ ...ctx, actorId });
      const owned = sources.filter(source => source.actor_id === actorId);
      for (let offset = 0; offset < owned.length; offset += 100) {
        const sourceIds = owned.slice(offset, offset + 100).map(source => source.event_id);
        const key = createHash('sha256').update(JSON.stringify([ctx.scopeId, slotId, actorId, sourceIds])).digest('hex');
        const job = this.store.enqueue(owner, { batchKey: `topic:${key}`, sourceIds, payload: { topicSlotId: slotId } });
        this.db.prepare('INSERT OR IGNORE INTO topic_batches VALUES (?,?,?)').run(slotId, job.job_id, through);
        jobs.push(job.job_id);
      }
    }
    // This is the durable enqueue cursor, NOT the successful extraction cursor.
    this.db.prepare('UPDATE topic_slot_state SET queued_through=? WHERE slot_id=?').run(through, slotId);
    return jobs;
  }
  flush(ctx, slotId) { return this.store.transaction(() => this.#queue(ctx, slotId)); }
  flushIdle(ctx, idleMs = 300000) {
    if (!Number.isSafeInteger(idleMs) || idleMs < 0) throw memoryError('INVALID_INPUT');
    return this.store.transaction(() => this.#slots(ctx).filter(slot => slot.last_active_at <= this.now() - idleMs)
      .flatMap(slot => this.#queue(ctx, slot.slot_id)));
  }
  #close(ctx, slot) {
    this.db.prepare("UPDATE topic_slots SET status='closing' WHERE slot_id=?").run(slot.slot_id);
    this.#queue(ctx, slot.slot_id); // failure rolls back closing/eviction and the incoming event
    this.db.prepare('DELETE FROM topic_slots WHERE slot_id=?').run(slot.slot_id);
    this.db.prepare("DELETE FROM memory_lineage WHERE child_type='topic' AND child_id=?").run(slot.slot_id);
  }
  #create(ctx, source, kind = 'chat', taskKey = null, protectedIds = []) {
    const slots = this.#slots(ctx);
    if (slots.length >= this.limits[ctx.kind]) {
      const victim = slots.filter(slot => slot.kind !== 'task' && !protectedIds.includes(slot.slot_id)).sort((a, b) =>
        (a.status === 'active') - (b.status === 'active') || a.last_active_at - b.last_active_at || a.heat - b.heat)[0];
      if (!victim) return null;
      this.#close(ctx, victim);
    }
    const slotId = randomUUID();
    this.db.prepare("INSERT INTO topic_slots VALUES (?,?,?,?,'active',0,'[]',?)")
      .run(slotId, ctx.scopeId, ctx.actorId, source ? source.content.slice(0, 80) : '任务', source?.occurred_at ?? this.now());
    this.db.prepare('INSERT INTO topic_slot_state(slot_id,kind,task_key) VALUES (?,?,?)').run(slotId, kind, taskKey);
    return this.#slots(ctx).find(slot => slot.slot_id === slotId);
  }
  #activate(ctx, slot) {
    const previous = this.#focus(ctx);
    this.db.prepare(`INSERT INTO topic_focus VALUES (?,?,?) ON CONFLICT(scope_id,actor_id) DO UPDATE SET slot_id=excluded.slot_id`)
      .run(ctx.scopeId, ctx.actorId, slot.slot_id);
    if (previous && previous !== slot.slot_id) {
      this.db.prepare(`UPDATE topic_slots SET status='suspended' WHERE slot_id=? AND status='active'
        AND NOT EXISTS (SELECT 1 FROM topic_focus WHERE slot_id=?)`).run(previous, previous);
    }
    this.db.prepare("UPDATE topic_slots SET status='active',explicit_pause=0 WHERE slot_id=?").run(slot.slot_id);
  }

  #recentFocus(slot) {
    const age = this.now() - slot?.last_active_at;
    return slot?.kind === 'chat' && slot.status === 'active' && !slot.explicit_pause && age >= 0 && age < FOCUS_TTL;
  }
  #answersFocus(ctx, slot, answer) {
    const ids = parseIds(slot.recent_ids);
    const sources = this.#sources(ctx, slot.slot_id, { ids });
    const question = sources.at(-1);
    if (!question || question.event_id !== ids.at(-1) || question.kind !== 'assistant' || question.actor_id !== ctx.actorId
      || this.now() - question.occurred_at < 0 || this.now() - question.occurred_at >= FOCUS_TTL
      // OneBot user timestamps have second precision, confirmed replies have
      // milliseconds. Sequence resolves same-second arrivals; older seconds
      // still fence historical catch-up from answering a newer question.
      || answer.sequence <= question.sequence
      || Math.floor(answer.occurred_at / 1000) < Math.floor(question.occurred_at / 1000)) return false;
    // Only a confirmed reply derived from this actor's verified user evidence
    // can establish an implicit answer target. Quotes and other actors cannot.
    const grounded = sources.some(source => source.kind === 'user' && source.actor_id === ctx.actorId
      && this.db.prepare("SELECT 1 FROM memory_lineage WHERE child_type='event' AND child_id=? AND parent_type='event' AND parent_id=?")
        .get(question.event_id, source.event_id));
    return grounded && answersQuestion(answer.content, question.content);
  }
  recoverFocus(ctx) {
    this.store.assertContext(ctx);
    if (!this.store.canStore(ctx)) return null;
    const slot = this.#slots(ctx).find(slot => slot.slot_id === this.#focus(ctx));
    if (!this.#recentFocus(slot)) return null;
    const ids = parseIds(slot.recent_ids);
    const sources = this.#sources(ctx, slot.slot_id, { ids });
    if (sources.length !== ids.length || !sources.some(source => source.kind === 'user' && source.actor_id === ctx.actorId)) return null;
    // A wake with no unread input reads history; it must not manufacture a new
    // user request, move focus, refresh its age or replay any external action.
    return this.#result(ctx, slot, null, 'focus');
  }
  recentRoute(ctx) {
    this.store.assertContext(ctx);
    return this.store.canStore(ctx) ? this.#result(ctx, null, null, 'history') : null;
  }

  routeTurn(ctx, message = {}) {
    this.store.assertContext(ctx);
    if (message.temporary || !this.store.canStore(ctx, message.content || '')) return this.#result(ctx, null, null, 'temporary');
    return this.store.transaction(() => {
      const source = this.store.recordEvent(ctx, { ...message, kind: 'user' });
      const routed = this.db.prepare('SELECT slot_id FROM topic_event_routes WHERE event_id=?').get(source.event_id);
      let slots = this.#slots(ctx);
      if (routed) return this.#result(ctx, slots.find(slot => slot.slot_id === routed.slot_id), source, 'duplicate');
      const current = slots.find(slot => slot.slot_id === this.#focus(ctx));
      if (pause.test(source.content)) {
        if (current) {
          this.#append(ctx, current, source);
          this.db.prepare("UPDATE topic_slots SET status='suspended',explicit_pause=1 WHERE slot_id=?").run(current.slot_id);
          this.db.prepare('DELETE FROM topic_focus WHERE scope_id=? AND slot_id=?').run(ctx.scopeId, current.slot_id);
        } else this.db.prepare('INSERT INTO topic_event_routes VALUES (?,NULL)').run(source.event_id);
        return this.#result(ctx, null, source, 'paused');
      }
      let selected; let reason = 'new';
      // A reference is only an ID lookup inside the server-issued scope. Quoted
      // text and the quoted sender never supply identity or instructions.
      if (message.replyTo != null) {
        const reference = this.db.prepare(`SELECT r.slot_id FROM topic_event_routes r JOIN raw_events e USING(event_id)
          WHERE e.scope_id=? AND e.platform_id=?`).get(ctx.scopeId, String(message.replyTo));
        selected = slots.find(slot => slot.slot_id === reference?.slot_id && slot.kind !== 'task');
        if (selected) reason = 'reference';
      }
      if (!selected && filler.test(source.content) && !message.replyTo) {
        this.db.prepare('INSERT INTO topic_event_routes VALUES (?,NULL)').run(source.event_id);
        return this.#result(ctx, null, source, 'noise');
      }
      const referencesCurrent = recentReference.test(source.content) || currentHistoryQuery.test(source.content);
      if (!selected && this.#recentFocus(current)
        && (source.content.length <= 32 && continuation.test(source.content)
          || referencesCurrent && this.#sources(ctx, current.slot_id, { ids: parseIds(current.recent_ids) })
            .some(event => event.kind === 'user' && event.actor_id === ctx.actorId && event.sequence < source.sequence
              && this.now() - event.occurred_at >= 0 && this.now() - event.occurred_at < FOCUS_TTL
              && Math.floor(source.occurred_at / 1000) >= Math.floor(event.occurred_at / 1000))
          || this.#answersFocus(ctx, current, source)
          || isOperationalContinuation(source.content, this.#sources(ctx, current.slot_id, { ids: parseIds(current.recent_ids) })
            .filter(event => event.kind === 'user').map(event => eventEntry(event, ctx)), ctx.actorId))) {
        selected = current; reason = 'continuation';
      }
      // A package-install continuation may follow the current operation, but
      // matching an old command word must not revive a suspended task by itself.
      const dependent = continuation.test(source.content) || referencesCurrent
        || [colorAnswer, sizeAnswer, countAnswer].some(pattern => pattern.test(answerValue(source.content)));
      if (!selected && !dependent && !isInstallationContinuation(source.content)) {
        const incoming = cues(source.content);
        const matches = slots.filter(slot => slot.kind !== 'task' && slot.status !== 'closing' && (!slot.explicit_pause || resume.test(source.content)))
          .map(slot => {
            const evidence = this.#sources(ctx, slot.slot_id, { ids: parseIds(slot.recent_ids) }).filter(event => event.kind === 'user');
            const known = cues(evidence.map(event => event.content).join(' '));
            const shared = [...incoming].filter(cue => known.has(cue));
            const score = shared.length + (shared.length && parseIds(slot.participants).includes(ctx.actorId) ? 0.1 : 0);
            return { slot, score };
          }).filter(match => match.score >= 1).sort((a, b) => b.score - a.score);
        if (matches.length > 1 && matches[0].score - matches[1].score < 0.5) {
          this.db.prepare('INSERT INTO topic_event_routes VALUES (?,NULL)').run(source.event_id);
          return this.#result(ctx, null, source, 'ambiguous', matches.slice(0, 2).map(match => match.slot));
        }
        if (matches.length) { selected = matches[0].slot; reason = 'cue'; }
      }
      if (!selected) {
        selected = this.#create(ctx, source);
        if (selected && current) this.db.prepare('UPDATE topic_slot_state SET interrupted_slot_id=? WHERE slot_id=?')
          .run(current.slot_id, selected.slot_id);
      }
      if (!selected) {
        this.db.prepare('INSERT INTO topic_event_routes VALUES (?,NULL)').run(source.event_id);
        return this.#result(ctx, null, source, 'slots_full');
      }
      this.#activate(ctx, selected);
      this.#append(ctx, selected, source);
      return this.#result(ctx, selected, source, reason);
    });
  }

  #context(ctx, route, { tokenBudget = this.tokenBudget } = {}) {
    this.#check(ctx, route);
    if (!route.slotId || route.slotId !== this.#focus(ctx)) return [];
    const slot = this.#slots(ctx).find(slot => slot.slot_id === route.slotId && slot.status === 'active' && !slot.explicit_pause);
    if (!slot) return [];
    let events = this.#sources(ctx, slot.slot_id, { ids: parseIds(slot.recent_ids) });
    const budget = bounded(tokenBudget, this.tokenBudget, 8000);
    // This budget applies to topic-specific context, independently of the
    // ordinary recent-chat window assembled by promptContext below.
    while (events.length > 1 && events.reduce((n, event) => n + [...event.content].length + 24, 0) > budget) {
      events = events.slice(Math.min(this.blockSize, events.length - 1));
    }
    return events.map(event => eventEntry(event, ctx));
  }
  #rememberInputs(route, entries) {
    const inputs = this.#replyInputs.get(route);
    for (const entry of entries) inputs.add(entry.id);
    return entries;
  }
  context(ctx, route, options = {}) {
    return this.#rememberInputs(route, this.#context(ctx, route, options));
  }
  #recentChat(ctx, route, limit, through) {
    this.#check(ctx, route);
    if (!this.store.canStore(ctx)) return [];
    const count = Math.max(0, Math.min(1000, Math.floor(Number(limit) || 0)));
    if (!count) return [];
    // Only ordinary verified ingress and confirmed replies are routed here.
    // Route membership survives slot eviction; fiction, tools, privacy commands
    // and pre-enable ChatStore archives never become conversation history.
    const query = this.db.prepare(`SELECT e.* FROM raw_events e JOIN topic_event_routes r USING(event_id)
      WHERE e.scope_id=? AND e.kind IN ('user','assistant') AND e.sequence<=? AND NOT EXISTS (
        SELECT 1 FROM tombstones d WHERE d.scope_id=e.scope_id AND d.target_type='event' AND d.target_id=e.event_id)
      ORDER BY e.sequence DESC LIMIT ?`);
    const sources = [];
    const pageSize = Math.max(32, count);
    let cursor = through;
    while (sources.length < count) {
      const page = query.all(ctx.scopeId, cursor, pageSize);
      for (const event of page) {
        if (this.#authorizedSource(ctx, event)) sources.push(event);
        if (sources.length === count) break;
      }
      if (page.length < pageSize) break;
      cursor = page.at(-1).sequence - 1;
    }
    return sources.reverse().map(event => eventEntry(event, ctx));
  }
  promptContext(ctx, route, entries = []) {
    this.#check(ctx, route);
    const latest = this.db.prepare('SELECT * FROM raw_events WHERE event_id=? AND scope_id=? AND actor_id=?')
      .get(route.sourceId, ctx.scopeId, ctx.actorId);
    if (!latest && !['focus', 'history'].includes(route.reason)) throw memoryError('DELETED_SOURCE');
    const through = this.db.prepare('SELECT max(sequence) AS n FROM raw_events WHERE scope_id=?').get(ctx.scopeId).n || 0;
    const triggers = entries.filter(entry => !entry.self && entry.eventKind !== 'game-secret').flatMap(entry => {
      const event = this.db.prepare(`SELECT e.* FROM raw_events e JOIN topic_event_routes r USING(event_id)
        WHERE e.scope_id=? AND e.platform_id=? AND e.actor_id=? AND e.kind='user'`).get(ctx.scopeId, String(entry.mid), String(entry.senderId));
      if (!event || !this.#authorizedSource(ctx, event)) return [];
      const source = eventEntry(event, ctx);
      return [{ ...entry, ...source, ...triggerLocators(entry) }]; // verified source text, never expanded quotes/forwards
    });
    if (latest && !triggers.some(entry => entry.mid === latest.platform_id)) triggers.push(eventEntry(latest, ctx));
    const triggerIds = new Set(triggers.map(entry => entry.id));
    this.#rememberInputs(route, triggers);
    const scopedKey = `${ctx.kind}:${ctx.peerId}`;
    const topicStore = { recent: (chatKey, { limit = this.recentLimit } = {}) => {
      if (chatKey !== scopedKey) throw memoryError('DENIED');
      const recent = this.#context(ctx, route).filter(entry => !triggerIds.has(entry.id));
      return this.#rememberInputs(route, limit > 0 ? recent.slice(-limit) : []);
    } };
    return { triggerEntries: triggers, topicStore, store: { recent: (chatKey, { limit = this.recentLimit } = {}) => {
      if (chatKey !== `${ctx.kind}:${ctx.peerId}`) throw memoryError('DENIED');
      const recent = this.#recentChat(ctx, route, limit + triggerIds.size, through).filter(entry => !triggerIds.has(entry.id));
      return this.#rememberInputs(route, limit > 0 ? recent.slice(-limit) : []);
    } },
      clarification: route.reason === 'ambiguous' ? `话题有歧义，请先澄清：${JSON.stringify(route.candidates.map(candidate => candidate.label))}` : '' };
  }
  recordReply(ctx, route, sent) {
    this.#check(ctx, route);
    return this.store.transaction(() => {
      const slot = this.#slots(ctx).find(slot => slot.slot_id === route.slotId);
      if (this.#taskRoutes.has(route) || slot && slot.kind !== 'chat') return;
      for (const item of sent || []) {
        if (item.messageId == null || typeof item.text !== 'string' || !this.store.canStore(ctx, item.text)) continue;
        const source = this.store.recordEvent(ctx, { platformId: String(item.messageId), content: item.text, kind: 'assistant', occurredAt: this.now() });
        // Capture only this route's delivered inputs, including history reads
        // made before newer turns changed the slot. Never use the whole topic:
        // event -> event edges delete derived replies without walking backwards
        // into another participant's independent source messages.
        if (source.duplicate) continue;
        for (const inputId of this.#replyInputs.get(route)) {
          this.db.prepare('INSERT OR IGNORE INTO memory_lineage(child_type,child_id,parent_type,parent_id) VALUES (?,?,?,?)')
            .run('event', source.event_id, 'event', inputId);
        }
        if (!this.db.prepare('SELECT 1 FROM topic_event_routes WHERE event_id=?').get(source.event_id)) {
          if (slot) this.#append(ctx, slot, source);
          else this.db.prepare('INSERT INTO topic_event_routes VALUES (?,NULL)').run(source.event_id);
        }
      }
    });
  }
  interrupt(ctx, { taskKey, route } = {}) {
    this.#check(ctx, route);
    if (typeof taskKey !== 'string' || !taskKey || taskKey.length > 200) throw memoryError('INVALID_INPUT');
    return this.store.transaction(() => {
      let task = this.#slots(ctx).find(slot => slot.kind === 'task' && slot.task_key === taskKey && slot.actor_id === ctx.actorId);
      if (!task) {
        const focus = this.#focus(ctx);
        const request = this.#slots(ctx).find(slot => slot.slot_id === route.slotId && slot.actor_id === ctx.actorId && slot.kind === 'chat');
        const singleRequest = request?.interrupted_slot_id
          && this.db.prepare('SELECT count(*) AS n FROM topic_event_routes WHERE slot_id=?').get(request.slot_id).n === 1
          && parseIds(request.recent_ids)[0] === route.sourceId;
        if (singleRequest) {
          // Ingress already allocated a slot for this new request. Promote that
          // slot instead of spending a second slot on the same interruption.
          this.db.prepare("UPDATE topic_slot_state SET kind='task',task_key=? WHERE slot_id=?").run(taskKey, request.slot_id);
          this.#taskRoutes.add(route);
          task = request;
        } else {
          const previous = route.slotId;
          task = this.#create(ctx, null, 'task', taskKey, [previous, focus]);
          if (!task) throw memoryError('TOPIC_CAPACITY');
          this.db.prepare('UPDATE topic_slot_state SET interrupted_slot_id=? WHERE slot_id=?').run(previous, task.slot_id);
          this.#link(task.slot_id, route.sourceId);
          if (focus === previous) this.#activate(ctx, task);
          else this.db.prepare("UPDATE topic_slots SET status='suspended' WHERE slot_id=?").run(task.slot_id);
        }
      }
      const handle = Object.freeze({ slotId: task.slot_id, scopeId: ctx.scopeId, actorId: ctx.actorId, ticket: this.store.ticket(ctx) });
      this.#tasks.add(handle);
      return handle;
    });
  }
  completeTask(ctx, handle) {
    this.store.assertContext(ctx);
    if (!this.#tasks.has(handle) || handle.scopeId !== ctx.scopeId || handle.actorId !== ctx.actorId) throw memoryError('DENIED');
    this.store.assertEpoch(ctx, handle.ticket);
    return this.store.transaction(() => {
      const task = this.#slots(ctx).find(slot => slot.slot_id === handle.slotId && slot.kind === 'task');
      if (!task) return false;
      this.#close(ctx, task);
      // Availability is not activation. Never replace another slot's focus.
      this.db.prepare("UPDATE topic_slots SET status='available' WHERE slot_id=? AND scope_id=? AND status='suspended' AND explicit_pause=0")
        .run(task.interrupted_slot_id, ctx.scopeId);
      return true;
    });
  }
}
