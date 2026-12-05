import { randomUUID } from 'node:crypto';
import { memoryError } from './error.js';

// The deletion journal remains IDs only. This separate table in its independently
// retained database owns ONLY explicitly supplied replacement reminder text and
// delivery fences. Restoring the data directory cannot restore an old payload or
// roll an accepted/uncertain send back to an unsent occurrence.
export class ReminderContinuations {
  constructor(store) {
    this.store = store;
    this.db = store.journal?.db || store.db;
    this.db.exec('PRAGMA secure_delete=ON');
    this.db.exec(`CREATE TABLE IF NOT EXISTS reminder_continuations (
      link_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, bot_id TEXT NOT NULL, actor_id TEXT NOT NULL,
      scheduler_id TEXT NOT NULL UNIQUE, request_key TEXT NOT NULL, occurrence_id TEXT NOT NULL,
      at INTEGER NOT NULL, timezone TEXT NOT NULL, text TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('scheduled','dispatching','needs_reconcile','completed','canceled','expired','failed'))
    )`);
    this.db.exec("UPDATE reminder_continuations SET status='needs_reconcile' WHERE status='dispatching'");
    for (const entry of this.all()) store.context({ botId: entry.bot_id, kind: 'private', peerId: entry.actor_id, actorId: entry.actor_id });
  }
  all() { return this.db.prepare('SELECT * FROM reminder_continuations').all(); }
  actors(scopeId) { return this.db.prepare('SELECT DISTINCT actor_id FROM reminder_continuations WHERE scope_id=?').all(scopeId).map(entry => entry.actor_id); }
  get(linkId) { return this.db.prepare('SELECT * FROM reminder_continuations WHERE link_id=?').get(linkId); }
  links(ctx) {
    return this.db.prepare('SELECT * FROM reminder_continuations WHERE scope_id=? AND actor_id=?').all(ctx.scopeId, ctx.actorId)
      .map(entry => ({ ...entry, retained: true, source_id: null,
        status: entry.status === 'dispatching' ? 'scheduled' : entry.status,
        payload: JSON.stringify({ at: entry.at, timezone: entry.timezone, text: entry.text }) }));
  }
  prepare(ctx, links, minimal, { reminders, effects, inFlight }) {
    if (!Array.isArray(minimal) || minimal.length !== links.length) throw memoryError('TASK_CHOICE_REQUIRED');
    const seen = new Set();
    return links.map(link => {
      const input = minimal.find(entry => entry?.reminderId === link.id);
      if (!input || Object.keys(input).some(key => !['reminderId', 'text'].includes(key))
        || seen.has(input.reminderId)) throw memoryError('INVALID_INPUT');
      seen.add(input.reminderId);
      const current = this.store.db.prepare('SELECT * FROM reminder_links WHERE link_id=? AND scope_id=? AND actor_id=?')
        .get(link.id, ctx.scopeId, ctx.actorId);
      if (!current || !['pending', 'scheduled', 'paused_by_forget', 'needs_reconcile'].includes(current.status)) throw memoryError('CONFLICT');
      const item = reminders?.items.find(entry => entry.id === current.scheduler_id);
      const effect = item?.occurrenceId && effects?.get('reminder', `reminder:${item.id}:${item.occurrenceId}`);
      if (current.status === 'needs_reconcile' || inFlight.has(current.scheduler_id)
        || item?.error === 'needs_reconcile' || ['unknown', 'planned', 'sent', 'skipped'].includes(effect?.state)) throw memoryError('RECONCILIATION_REQUIRED');
      if (current.scheduler_id && (!item || item.chatKey !== `private:${ctx.actorId}`
        || item.memoryV2?.linkId !== current.link_id || item.memoryV2?.botId !== ctx.botId
        || item.memoryV2?.actorId !== ctx.actorId || item.memoryV2?.scopeId !== ctx.scopeId
        || item.requestKey !== current.request_key || item.repeat
        || ['fired', 'expired', 'failed'].includes(item.status))) throw memoryError('CONFLICT');
      const payload = JSON.parse(current.payload);
      return { ...current, bot_id: ctx.botId, text: this.store.minimalReminderText(input.text),
        at: item?.originalAt ?? item?.at ?? payload.at, timezone: payload.timezone,
        scheduler_id: current.scheduler_id || randomUUID(), occurrence_id: item?.occurrenceId || randomUUID() };
    });
  }
  record(entries) {
    for (const entry of entries) {
      const previous = this.get(entry.link_id);
      const fields = ['scope_id', 'bot_id', 'actor_id', 'scheduler_id', 'request_key', 'occurrence_id', 'at', 'timezone', 'text'];
      if (previous && fields.some(key => previous[key] !== entry[key])) throw memoryError('CONFLICT');
      this.db.prepare(`INSERT INTO reminder_continuations
      VALUES(?,?,?,?,?,?,?,?,?,?,'scheduled') ON CONFLICT(link_id) DO NOTHING`).run(entry.link_id, entry.scope_id,
        entry.bot_id, entry.actor_id, entry.scheduler_id, entry.request_key, entry.occurrence_id,
        entry.at, entry.timezone, entry.text);
    }
  }
  begin(linkId) {
    const entry = this.get(linkId);
    if (!entry) return;
    if (!['scheduled', 'dispatching'].includes(entry.status)) throw memoryError('CANCELED');
    this.db.prepare("UPDATE reminder_continuations SET status='dispatching' WHERE link_id=?").run(linkId);
  }
  settle(ctx, linkId, status) {
    const entry = this.get(linkId);
    if (!entry || entry.scope_id !== ctx.scopeId || entry.actor_id !== ctx.actorId) throw memoryError('DENIED');
    if (['completed', 'canceled', 'expired', 'failed'].includes(entry.status)) return entry.status === status;
    return Boolean(this.db.prepare(`UPDATE reminder_continuations SET status=?,
      text=CASE WHEN ? IN ('completed','canceled','expired','failed') THEN '' ELSE text END WHERE link_id=?`)
      .run(status, status, linkId).changes);
  }
}
