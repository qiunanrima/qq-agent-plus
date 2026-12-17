import { randomUUID } from 'node:crypto';
import { memoryError, normalizeText } from './store.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversation_fiction_scenes (
  scene_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL REFERENCES scopes(scope_id),
  label TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','active','disabled')),
  created_at INTEGER NOT NULL, disabled_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS conversation_one_active_fiction_scene
  ON conversation_fiction_scenes(scope_id) WHERE status='active';
CREATE TABLE IF NOT EXISTS conversation_fiction_participants (
  scene_id TEXT NOT NULL REFERENCES conversation_fiction_scenes(scene_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL, consented_at INTEGER NOT NULL,
  PRIMARY KEY(scene_id,actor_id)
);
CREATE INDEX IF NOT EXISTS conversation_fiction_scope ON conversation_fiction_scenes(scope_id,status);
-- A participant's deletion owns the reply derivation, not the bot actor. Keep
-- this cleanup in the fiction module, including when a backup replays deletion
-- before the module is constructed. Only the reply's own bot source is removed.
CREATE TRIGGER IF NOT EXISTS conversation_fiction_reply_source_delete
BEFORE DELETE ON memories
WHEN old.kind='fiction' AND old.epistemic_type='fiction'
  AND old.subject_id=(SELECT bot_id FROM scopes WHERE scope_id=old.source_scope)
BEGIN
  DELETE FROM raw_events WHERE scope_id=old.source_scope AND sequence=old.source_sequence
    AND actor_id=old.subject_id AND kind='fiction' AND platform_id LIKE 'fiction-reply:%';
END;
`;

const FACT_KEY_MAX = 160;
const text = (value, max = 4000) => typeof value === 'string' && value.trim() && value.length <= max
  && !/[\u0000-\u001f]/u.test(value) ? value.trim() : null;

function parseFactCommand(content) {
  const match = /^(记住|更正|撤回)事实\s+([^=：:]{1,160}?)(?:\s*(?:=|：|:)\s*(.{1,1000}))?[。！!]?$/u.exec(String(content || '').trim());
  if (!match) return null;
  const action = match[1] === '记住' ? 'remember' : match[1] === '更正' ? 'correct' : 'retract';
  const key = normalizeText(match[2]).slice(0, FACT_KEY_MAX);
  const value = match[3]?.trim() || '';
  if (!key || (action !== 'retract' && !value) || (action === 'retract' && value)) throw memoryError('INVALID_INPUT');
  return { action, key, value };
}

export class MemoryV2Conversation {
  #turnSources = new WeakMap();

  constructor(store, { now = store.now, invalidate = () => {} } = {}) {
    this.store = store; this.db = store.db; this.now = now; this.invalidate = invalidate;
    store.transaction(() => this.db.exec(SCHEMA));
  }

  isCommand(content) {
    return Boolean(parseFactCommand(content)
      || /^同意共同虚构\s*[：:]\s*\S/u.test(String(content || '').trim())
      || /^退出共同虚构[。！!]?$/u.test(String(content || '').trim()));
  }

  handleIngress(ctx, event) {
    this.store.assertContext(ctx);
    const content = String(event.content || '').trim();
    const consent = /^同意共同虚构\s*[：:]\s*(.{1,80})$/u.exec(content);
    if (consent) return { handled: true, reply: this.#consent(ctx, consent[1]) };
    if (/^退出共同虚构[。！!]?$/u.test(content)) return { handled: true, reply: this.#exit(ctx) };
    const fact = parseFactCommand(content);
    if (fact) return { handled: true, reply: this.#fact(ctx, event, fact) };

    const scene = this.#activeScene(ctx);
    if (!scene || !this.#isParticipant(scene.scene_id, ctx.actorId)) return null;
    const fictionEvent = content ? event : event.hasImages === true
      ? { ...event, content: '【共同虚构场景图片】' } : null;
    if (!fictionEvent) return null;
    const written = this.#writeFiction(ctx, fictionEvent, scene.scene_id);
    return { handled: false, eventKind: 'fiction', sceneId: scene.scene_id, duplicate: written.duplicate === true };
  }

  #fact(ctx, event, fact) {
    const source = this.store.transaction(() => {
      const current = this.store.retrieve(ctx, { factKey: fact.key, subjectId: ctx.actorId, mode: 'current', limit: 1 })[0] || null;
      if (fact.action === 'correct' && !current) throw memoryError('FACT_NOT_FOUND');
      if (fact.action === 'retract' && !current) throw memoryError('FACT_NOT_FOUND');
      const recorded = this.store.recordEvent(ctx, { ...event, kind: 'user' });
      if (!recorded) throw memoryError('NO_STORE');
      const memory = this.store.reviseMemory(ctx, { sourceId: recorded.event_id,
        factKey: fact.key, content: fact.action === 'retract' ? '（此事实已撤回）' : fact.value,
        expectedRevision: current?.revision || 0, kind: 'semantic', epistemicType: 'self_report' });
      return { source: recorded, memory, current };
    });
    this.invalidate(ctx);
    const action = fact.action === 'retract' ? '已撤回' : source.current ? '已更正' : '已记录';
    return `${action}事实“${fact.key}”（修订 ${source.memory.revision}，证据 ${source.source.event_id}）。`;
  }

  #consent(ctx, labelInput) {
    if (ctx.kind !== 'group') throw memoryError('GROUP_SCENE_REQUIRED');
    const label = text(labelInput, 80);
    if (!label || /[\u0000-\u001f]/u.test(label)) throw memoryError('INVALID_INPUT');
    // Labels fit the store's bounded safe-text contract; use its existing
    // validator rather than maintaining a second sensitive-content expression.
    this.store.minimalReminderText(label);
    return this.store.transaction(() => {
      let active = this.#activeScene(ctx);
      if (active && normalizeText(active.label) !== normalizeText(label)) throw memoryError('SCENE_ALREADY_ACTIVE');
      let scene = active || this.db.prepare("SELECT * FROM conversation_fiction_scenes WHERE scope_id=? AND label=? AND status='pending' ORDER BY created_at DESC LIMIT 1")
        .get(ctx.scopeId, label);
      if (!scene) {
        const sceneId = randomUUID();
        this.db.prepare("INSERT INTO conversation_fiction_scenes VALUES (?,?,?,'pending',?,NULL)")
          .run(sceneId, ctx.scopeId, label, this.now());
        scene = this.db.prepare('SELECT * FROM conversation_fiction_scenes WHERE scene_id=?').get(sceneId);
      }
      this.db.prepare('INSERT OR IGNORE INTO conversation_fiction_participants VALUES (?,?,?)').run(scene.scene_id, ctx.actorId, this.now());
      const participants = this.db.prepare('SELECT count(*) AS n FROM conversation_fiction_participants WHERE scene_id=?').get(scene.scene_id).n;
      if (scene.status === 'pending' && participants >= 2) {
        this.db.prepare("UPDATE conversation_fiction_scenes SET status='active' WHERE scene_id=? AND status='pending'").run(scene.scene_id);
        this.store.touchScope(ctx);
        this.invalidate(ctx);
        return `共同虚构场景“${scene.label}”已开启。内容仅属于此群的虚构场景，不作为现实事实。`;
      }
      if (scene.status === 'active') {
        this.store.touchScope(ctx);
        this.invalidate(ctx);
        return `已记录你参与共同虚构场景“${scene.label}”的同意。`;
      }
      return `已记录你对“${scene.label}”的同意；还需至少另一位群成员明确同意后才会开启。`;
    });
  }

  #exit(ctx) {
    if (ctx.kind !== 'group') return '当前会话没有共同虚构场景。';
    const scene = this.#activeScene(ctx);
    if (!scene) return '当前没有启用的共同虚构场景。';
    this.store.transaction(() => {
      this.db.prepare("UPDATE conversation_fiction_scenes SET status='disabled',disabled_at=? WHERE scene_id=? AND status='active'")
        .run(this.now(), scene.scene_id);
      this.store.touchScope(ctx);
    });
    this.invalidate(ctx);
    return `共同虚构场景“${scene.label}”已退出并停用；其中内容不代表现实事实。`;
  }

  #activeScene(ctx) {
    return this.db.prepare("SELECT * FROM conversation_fiction_scenes WHERE scope_id=? AND status='active'").get(ctx.scopeId) || null;
  }
  #isParticipant(sceneId, actorId) {
    return Boolean(this.db.prepare('SELECT 1 FROM conversation_fiction_participants WHERE scene_id=? AND actor_id=?').get(sceneId, actorId));
  }

  #writeFiction(ctx, event, sceneId, { assistant = false } = {}) {
    this.store.assertContext(ctx);
    const scene = this.db.prepare("SELECT 1 FROM conversation_fiction_scenes WHERE scene_id=? AND scope_id=? AND status='active'").get(sceneId, ctx.scopeId);
    if (!scene || (!assistant && !this.#isParticipant(sceneId, ctx.actorId))) throw memoryError('SCENE_DISABLED');
    return this.store.transaction(() => {
      const source = this.store.recordEvent(ctx, { ...event, kind: 'fiction' });
      if (!source) throw memoryError('NO_STORE');
      return this.store.reviseMemory(ctx, { sourceId: source.event_id,
        factKey: `fiction.scene.${sceneId}.${source.event_id}`, content: source.content,
        kind: 'fiction', epistemicType: 'fiction', expectedRevision: 0 });
    });
  }

  #canUseSource(ctx, source) {
    if (!source || source.scope_id !== ctx.scopeId || this.store.isDeletedEvent(ctx, source.platform_id)) return false;
    const owner = source.actor_id === ctx.actorId ? ctx : this.store.context({ ...ctx, actorId: source.actor_id });
    return this.store.canStore(owner, source.content);
  }

  recordFictionReply(turn, sent) {
    if (!turn?.fictionSceneId || !Array.isArray(sent)) return;
    try {
      const ticket = this.store.transaction(() => {
        // The send may already have been accepted. Its acknowledgement cannot
        // authorize a new source after deletion, policy changes or scene exit.
        turn.guard();
        const dependencies = this.#turnSources.get(turn);
        if (!dependencies?.length) throw memoryError('DELETED_SOURCE');
        for (const source of dependencies) {
          const event = this.db.prepare('SELECT * FROM raw_events WHERE event_id=? AND scope_id=?')
            .get(source.eventId, turn.ctx.scopeId);
          if (!this.#canUseSource(turn.ctx, event)) throw memoryError('DELETED_SOURCE');
          if (source.memoryId && !this.db.prepare(`SELECT 1 FROM memories
            WHERE memory_id=? AND source_scope=? AND source_sequence=? AND status='active'`)
            .get(source.memoryId, turn.ctx.scopeId, event.sequence)) throw memoryError('DELETED_SOURCE');
        }
        const expected = { ...turn.ticket };
        const botContext = this.store.context({ ...turn.ctx, actorId: turn.ctx.botId });
        for (const item of sent) {
          if (item?.messageId == null || typeof item.text !== 'string' || !item.text.trim()) continue;
          const projection = this.#writeFiction(botContext, { platformId: `fiction-reply:${String(item.messageId)}`,
            content: item.text, occurredAt: this.now() }, turn.fictionSceneId, { assistant: true });
          if (!projection.duplicate) {
            expected.epoch++;
            const replySource = this.db.prepare('SELECT event_id FROM raw_events WHERE scope_id=? AND sequence=?')
              .get(turn.ctx.scopeId, projection.source_sequence);
            for (const source of dependencies) {
              for (const [type, id] of [['memory', source.memoryId], ['event', source.eventId]]) {
                if (!id) continue;
                this.db.prepare("INSERT OR IGNORE INTO memory_lineage(child_type,child_id,parent_type,parent_id) VALUES ('event',?,?,?)")
                  .run(replySource.event_id, type, id);
              }
            }
          }
          // Each new reviseMemory contributes exactly one epoch. Never adopt an
          // arbitrary latest ticket: an extra mutation rolls the projection back.
          this.store.assertEpoch(turn.ctx, expected);
        }
        return Object.freeze(expected);
      });
      turn.ticket = ticket;
    } catch { /* A delivered reply is never retried because its local fiction projection failed. */ }
  }

  prepareTurn(turn, entries = []) {
    const fictionEntries = entries.filter(entry => !entry.self && entry.eventKind === 'fiction' && entry.mid != null && entry.senderId);
    if (!fictionEntries.length) return null;
    turn.guard();
    const active = this.#activeScene(turn.ctx);
    const verifiedEntries = entries.flatMap(entry => {
      if (entry.self || entry.mid == null || !entry.senderId
        || ![undefined, 'message', 'fiction'].includes(entry.eventKind)) return [];
      const kind = entry.eventKind === 'fiction' ? 'fiction' : 'user';
      const source = this.db.prepare('SELECT * FROM raw_events WHERE scope_id=? AND platform_id=? AND actor_id=? AND kind=?')
        .get(turn.ctx.scopeId, String(entry.mid), String(entry.senderId), kind);
      if (!this.#canUseSource(turn.ctx, source)) return [];
      const clean = { id: source.event_id, mid: source.platform_id, ts: source.occurred_at,
        senderId: source.actor_id, senderName: source.actor_id, self: false, text: source.content,
        reply: null, media: [], eventKind: kind === 'fiction' ? 'fiction' : 'message' };
      return [{ entry: clean, source }];
    });
    const verified = verifiedEntries.filter(item => item.source.kind === 'fiction');
    const ordinary = verifiedEntries.filter(item => item.source.kind === 'user');
    const ordinaryEntries = ordinary.map(item => item.entry);
    if (!verified.length) return { triggerEntries: ordinaryEntries, store: { recent: () => [] }, clarification: '' };
    const current = active && this.#isParticipant(active.scene_id, turn.ctx.actorId)
      ? verified.flatMap(item => {
        const memory = this.db.prepare('SELECT memory_id FROM memories WHERE source_scope=? AND epistemic_type=? AND fact_key=? AND status=\'active\'')
          .get(turn.ctx.scopeId, 'fiction', `fiction.scene.${active.scene_id}.${item.source.event_id}`);
        return memory ? [{ ...item, memoryId: memory.memory_id }] : [];
      }) : [];
    if (!active || !current.length) {
      return { triggerEntries: ordinaryEntries,
        store: { recent: () => [] }, clarification: '【共同虚构场景已关闭；以下内容不作为现实事实，也不加载旧场景内容。】' };
    }
    turn.fictionSceneId = active.scene_id;
    turn.markSensitive();
    const memories = this.db.prepare(`SELECT m.memory_id,e.* FROM memories m
       JOIN raw_events e ON e.sequence=m.source_sequence AND e.scope_id=m.source_scope
       WHERE m.source_scope=? AND m.disclosure_scope=? AND m.epistemic_type='fiction' AND m.status='active'
         AND e.kind='fiction'
         AND m.fact_key LIKE ? ORDER BY m.source_sequence DESC LIMIT 10`)
      .all(turn.ctx.scopeId, turn.ctx.scopeId, `fiction.scene.${active.scene_id}.%`).reverse()
      .filter(source => this.#canUseSource(turn.ctx, source));
    this.#turnSources.set(turn, [...new Map([
      ...memories.map(memory => [memory.event_id, { memoryId: memory.memory_id, eventId: memory.event_id }]),
      ...current.map(item => [item.source.event_id, { memoryId: item.memoryId, eventId: item.source.event_id }]),
      ...ordinary.map(item => [item.source.event_id, { eventId: item.source.event_id }])
    ]).values()]);
    const sceneText = memories.map(memory => `${memory.actor_id === turn.ctx.botId ? '我' : memory.actor_id}：${memory.content}`).join('\n');
    const currentSources = new Set(current.map(item => item.source.event_id));
    const triggerEntries = verifiedEntries.filter(item => item.source.kind === 'user' || currentSources.has(item.source.event_id))
      .map(item => item.entry);
    return { triggerEntries,
      store: { recent: () => [] },
      clarification: `【共同虚构场景：${active.label}】以下内容均为本群参与者同意的虚构演绎，不是现实事实或现实证据。\n${sceneText}` };
  }
}
