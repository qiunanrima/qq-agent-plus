import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/core/sqlite.js';
import { ResourceLedger } from '../src/memory-v2/resource-ledger.js';

test('workers share reservations across restarts and settle once without double counting cached input', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'memory-v2-ledger-'));
  t.after(() => fs.rmSync(dir,{ recursive:true,force:true }));
  const dbs = [0,1].map(() => openDatabase(path.join(dir,'test.db')));
  try {
    const a = new ResourceLedger(dbs[0]);
    const opts = { tier:'extract',provider:'fixture',model:'fixture',tokens:80,cap:100,now:0 };
    const id = a.reserve(opts);
    assert.ok(id);
    dbs.pop().close();
    dbs.push(openDatabase(path.join(dir,'test.db')));
    const b = new ResourceLedger(dbs[1]);
    assert.equal(b.reserve(opts),null);
    assert.throws(() => b.settle(id,{input:1,cached:2,output:0}));
    assert.equal(b.settle(id,{input:12,cached:10,output:8,embeddings:1}),true);
    assert.equal(a.settle(id,{input:0,output:0}),false);
    assert.ok(b.reserve(opts));
    assert.ok(a.reserve({...opts,tier:'chat'}));
    assert.ok(a.reserve({...opts,now:86400000}));
    const row = a.totals('1970-01-01').find(x => x.tier === 'extract');
    assert.deepEqual([row.reserved,row.input,row.cached,row.output,row.embeddings],[80,12,10,8,1]);
  } finally { dbs.forEach(db => db.close()); }
});
