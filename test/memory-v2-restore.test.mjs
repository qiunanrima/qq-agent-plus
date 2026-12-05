import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, backup } from '../src/core/sqlite.js';
import { ForgetJournal } from '../src/memory-v2/forget-journal.js';

test('restore an older online backup with a separately retained deletion journal before allowing reads', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'memory-v2-restore-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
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
