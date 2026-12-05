import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ForgetJournal } from './forget-journal.js';

// The binding is copied with the database. A separately retained, current journal
// is required even when the restored snapshot predates the first deletion.
export function bindJournal(db, directory, fresh) {
  if (fresh) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const filename = path.join(directory, randomUUID() + '.sqlite');
    const journal = ForgetJournal.create(filename);
    try {
      db.exec('CREATE TABLE deletion_journal_binding (name TEXT PRIMARY KEY, identity TEXT NOT NULL)');
      db.prepare('INSERT INTO deletion_journal_binding VALUES(?,?)').run(path.basename(filename),journal.id);
      return journal;
    } catch (error) { journal.close(); throw error; }
  }
  const binding = db.prepare('SELECT name,identity FROM deletion_journal_binding').get();
  if (!binding || !/^[0-9a-f-]{36}\.sqlite$/.test(binding.name)) throw new Error('Invalid memory deletion journal binding');
  return ForgetJournal.open(path.join(directory,binding.name),binding.identity);
}

const tables = {
  event:['raw_events','event_id','scope_id'], memory:['memories','memory_id','source_scope'],
  snapshot:['compiled_snapshots','snapshot_id','scope_id'], topic:['topic_slots','slot_id','scope_id'],
  job:['async_jobs','job_id','scope_id'], reminder:['reminder_links','link_id','scope_id']
};

export function replayDeletion(db, root) {
  const pending = [root];
  const seen = new Set();
  while (pending.length) {
    const row = pending.pop();
    const key = JSON.stringify([row.scope,row.kind,row.target]);
    if (seen.has(key)) continue;
    seen.add(key);
    // A historical snapshot can contain a derived job or cache that had already
    // expired on the live database when the delete was requested.
    for (const edge of db.prepare('SELECT child_type,child_id FROM memory_lineage WHERE parent_type=? AND parent_id=?').all(row.kind,row.target)) {
      pending.push({scope:row.scope,kind:edge.child_type,target:edge.child_id});
    }
    if (!erase(db,row)) return false;
  }
  return true;
}

function erase(db, { scope, kind, target }) {
  if (!Object.hasOwn(tables,kind) && kind !== 'platform_event') return false;
  const info = db.prepare('SELECT cache_epoch FROM scopes WHERE scope_id=?').get(scope);
  if (!info) {
    // No source existed in this snapshot. Prevent its platform echo even if the
    // conversation itself is first created after restore.
    if (kind === 'platform_event') db.prepare('INSERT OR IGNORE INTO forgotten_platform_events VALUES(?,?)').run(scope,target);
    return true;
  }
  const changed = db.prepare('INSERT OR IGNORE INTO tombstones VALUES(?,?,?,?,?)').run(kind,target,scope,info.cache_epoch+1,Date.now()).changes;
  if (!changed) return true;
  db.prepare('UPDATE scopes SET cache_epoch=cache_epoch+1 WHERE scope_id=?').run(scope);
  if (kind !== 'platform_event') {
    const [table,key,scopeKey] = tables[kind];
    db.prepare(`DELETE FROM ${table} WHERE ${key}=? AND ${scopeKey}=?`).run(target,scope);
    db.prepare('DELETE FROM memory_lineage WHERE (child_type=? AND child_id=?) OR (parent_type=? AND parent_id=?)').run(kind,target,kind,target);
  }
  return true;
}
