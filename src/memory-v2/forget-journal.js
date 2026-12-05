import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { openDatabase } from '../core/sqlite.js';

// Keep this SQLite file outside the backup being restored. Only internal IDs
// belong here. The owner must freeze reads and workers before record/replay.
export class ForgetJournal {
  static create(file) {
    const fd = fs.openSync(file,'wx',0o600);
    fs.closeSync(fd);
    const db = openDatabase(file);
    try {
      db.exec(`BEGIN;
        CREATE TABLE journal_identity(id TEXT PRIMARY KEY);
        CREATE TABLE deletions(seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL,
          target TEXT NOT NULL, UNIQUE(scope,kind,target));`);
      db.prepare('INSERT INTO journal_identity VALUES(?)').run(randomUUID());
      db.exec('COMMIT');
      return new ForgetJournal(db);
    } catch (e) { db.close(); throw e; }
  }

  static open(file, expectedId) {
    // Open without CREATE. A missing journal must never turn into an empty one.
    const fd = fs.openSync(file,'r+');
    fs.closeSync(fd);
    const db = openDatabase(file);
    try {
      const journal = new ForgetJournal(db);
      if (journal.id !== expectedId) throw new Error('Deletion journal identity mismatch');
      return journal;
    } catch (e) { db.close(); throw e; }
  }

  constructor(db) {
    this.db = db;
    db.exec('PRAGMA synchronous=FULL');
    this.id = db.prepare('SELECT id FROM journal_identity').get().id;
  }

  record(targets) {
    if (!Array.isArray(targets) || !targets.length) throw new TypeError('Missing deletion targets');
    const stmt = this.db.prepare('INSERT INTO deletions(scope,kind,target) VALUES(?,?,?) ON CONFLICT DO NOTHING');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const {scope,kind,target} of targets) {
        if (![scope,kind,target].every(v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(v))) {
          throw new TypeError('Expected internal identifiers');
        }
        stmt.run(scope,kind,target);
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  // apply is synchronous and idempotent. Replay every deletion, including those
  // recorded before the snapshot, before opening any consumer of the restored DB.
  replayInto(db,apply) {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of this.db.prepare('SELECT scope,kind,target FROM deletions ORDER BY seq').iterate()) {
        if (apply(db,row) !== true) throw new Error('Deletion replay not confirmed');
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  close() { this.db.close(); }
}
