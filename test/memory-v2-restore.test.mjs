import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, backup } from '../src/core/sqlite.js';
import { ForgetJournal } from '../src/memory-v2/forget-journal.js';

test('restore an older online backup with a separately retained deletion journal before allowing reads', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'memory-v2-restore-'));
  t.after(() => fs.promises.rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
  const file = path.join(dir,'deletions.db');
  let journal = ForgetJournal.create(file);
  const identity = journal.id;
  const snapshot = path.join(dir,'snapshot.db');
  const db = openDatabase(':memory:');
  try {
    db.exec("CREATE TABLE evidence(id TEXT PRIMARY KEY,scope TEXT); INSERT INTO evidence VALUES('x','a'),('y','b')");
    await backup(db,snapshot);
    const target = {scope:'a',kind:'evidence',target:'x'};
    journal.record([target,target]);
    assert.throws(() => journal.record([{...target,target:'y'}, {...target,scope:'invalid scope'}]));
  } finally { journal.close(); db.close(); }
  assert.throws(() => ForgetJournal.open(file,'wrong-id'));
  assert.throws(() => ForgetJournal.open(file+'.missing',identity));
  assert.equal(fs.existsSync(file+'.missing'),false);
  journal = ForgetJournal.open(file,identity);
  const restored = openDatabase(snapshot);
  try {
    const apply = (db,row) => {
      if (row.kind !== 'evidence') return false;
      db.prepare('DELETE FROM evidence WHERE id=? AND scope=?').run(row.target,row.scope);
      return true;
    };
    assert.throws(() => journal.replayInto(restored,(db,row) => { apply(db,row); return false; }));
    assert.equal(restored.prepare('SELECT COUNT(*) n FROM evidence').get().n,2);
    journal.replayInto(restored,apply);
    journal.replayInto(restored,apply);
    assert.deepEqual(restored.prepare('SELECT id FROM evidence').all().map(r=>r.id),['y']);
  } finally { restored.close(); journal.close(); }
});

test('actual v2 snapshots taken before and after ingestion cannot resurrect a later forgotten event', async t => {
  const { MemoryV2Store } = await import('../src/memory-v2/store.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'memory-v2-real-restore-'));
  t.after(() => fs.promises.rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
  const before = path.join(dir,'before.sqlite'), after = path.join(dir,'after.sqlite');
  const identity = {botId:'B',actorId:'U',kind:'private',peerId:'U'};
  const event = {platformId:'M1',content:'fixture private marker',occurredAt:10,kind:'user'};
  const live = new MemoryV2Store({filename:path.join(dir,'live.sqlite')});
  try {
    await live.backup(before);
    const ctx = live.context(identity);
    const source = live.recordEvent(ctx,event);
    const memory = live.reviseMemory(ctx,{sourceId:source.event_id,factKey:'pref',content:event.content});
    const other = live.context({...identity,actorId:'V',peerId:'V'});
    const retained = live.recordEvent(other,{...event,content:'independent fixture'});
    live.reviseMemory(other,{sourceId:retained.event_id,factKey:'pref',content:'independent fixture'});
    const job = live.enqueue(ctx,{batchKey:'extract',sourceIds:[source.event_id],payload:{text:event.content}});
    const snapshot = live.saveSnapshot(ctx,{ticket:live.ticket(ctx),sourceIds:[memory.memory_id],content:event.content});
    await live.backup(after);
    // Both caches expire before the user asks to forget. Their ids are unknown
    // to the live deletion planner but still present in the older backup.
    live.db.prepare('DELETE FROM async_jobs WHERE job_id=?').run(job.job_id);
    live.db.prepare('DELETE FROM compiled_snapshots WHERE snapshot_id=?').run(snapshot);
    live.db.prepare('DELETE FROM memory_lineage WHERE child_id IN (?,?)').run(job.job_id,snapshot);
    live.commitForget(ctx,live.planForget(ctx,memory.memory_id));
  } finally { live.close(); }
  for (const filename of [before,after]) {
    const restored = new MemoryV2Store({filename});
    try {
      const ctx = restored.context(identity);
      assert.equal(restored.retrieve(ctx,{factKey:'pref'}).length,0);
      assert.throws(() => restored.recordEvent(ctx,event),{code:'DELETED_SOURCE'});
      assert.equal(restored.db.prepare('SELECT count(*) n FROM raw_events WHERE scope_id=?').get(ctx.scopeId).n,0);
      if (filename === after) {
        assert.equal(restored.db.prepare('SELECT count(*) n FROM async_jobs').get().n,0);
        assert.equal(restored.db.prepare('SELECT count(*) n FROM compiled_snapshots').get().n,0);
        const other = restored.context({...identity,actorId:'V',peerId:'V'});
        assert.equal(restored.retrieve(other,{factKey:'pref'})[0].content,'independent fixture');
      }
    } finally { restored.close(); }
  }
  assert.throws(() => new MemoryV2Store({filename:after,journalDir:path.join(dir,'missing')}),{code:'ENOENT'});
});
