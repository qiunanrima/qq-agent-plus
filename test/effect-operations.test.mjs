// Generic per-operation guard rotation, using synthetic local SQLite state only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Worker } from 'node:worker_threads';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-effect-operations-'));
process.env.QQ_AGENT_DATA_DIR = root;
const { ChatStore } = await import('../src/core/store.js');
const { EffectLedger } = await import('../src/core/effects.js');
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));

function fresh() {
  const dataDir = fs.mkdtempSync(path.join(root, 'db-'));
  const store = new ChatStore(0, { dataDir });
  return { store, dataDir, ledger: new EffectLedger(store.db) };
}

const input = operationKey => ({ kind: 'synthetic-write', idemKey: 'shared-fingerprint', operationKey,
  chatKey: 'chat:1', detail: { audit: 'retain-me' } });

test('rotation keeps original id/state/audit and completed operations stay deduplicated', () => {
  const { store, ledger } = fresh();
  try {
    const a = ledger.beginOperation(input('run-A'));
    ledger.settle(a.id, 'sent', { receipt: 'synthetic-receipt-A' });
    const before = store.db.prepare('SELECT * FROM effects WHERE id=?').get(a.id);
    assert.equal(ledger.beginOperation(input('run-A')).action, 'done');
    const b = ledger.beginOperation(input('run-B'));
    assert.equal(b.action, 'proceed');
    assert.notEqual(b.id, a.id);
    const archived = store.db.prepare('SELECT * FROM effects WHERE id=?').get(a.id);
    assert.notEqual(archived.idem_key, before.idem_key);
    assert.equal(archived.state, 'sent');
    assert.equal(archived.created_at, before.created_at);
    assert.equal(archived.settled_at, before.settled_at);
    assert.deepEqual(JSON.parse(archived.detail), JSON.parse(before.detail));
    assert.equal(ledger.beginOperation(input('run-A')).action, 'in-flight');
    ledger.settle(b.id, 'sent');
    assert.equal(ledger.beginOperation(input('run-A')).id, a.id);
    assert.equal(ledger.beginOperation(input('run-B')).id, b.id);
    assert.equal(ledger.list().length, 2);
  } finally { store.close(); }
});

test('unresolved guard wins over archived success; resolve must precede an explicit new operation', () => {
  const { store, ledger } = fresh();
  try {
    const a = ledger.beginOperation(input('run-A'));
    ledger.settle(a.id, 'sent');
    const b = ledger.beginOperation(input('run-B'));
    ledger.settle(b.id, 'unknown', { reason: 'synthetic timeout' });
    for (const operation of ['run-A', 'run-B', 'run-C', '']) {
      const blocked = ledger.beginOperation(input(operation));
      assert.equal(blocked.action, 'review');
      assert.equal(blocked.id, b.id);
    }
    assert.equal(ledger.list().length, 2);
    assert.equal(ledger.resolve(b.id, 'sent', { reason: 'synthetic verified' }), true);
    assert.equal(ledger.list().length, 2, 'resolution does not replay');
    const c = ledger.beginOperation(input('run-C'));
    assert.equal(c.action, 'proceed');
    assert.notEqual(c.id, b.id);
    const oldB = ledger.list().find(row => row.id === b.id);
    assert.equal(oldB.state, 'sent');
    assert.equal(oldB.detail.resolvedBy, 'manual');
    assert.equal(oldB.detail.reason, 'synthetic verified');
  } finally { store.close(); }
});

test('failed is retriable without faking a failure for completed operations; legacy/missing scope stays conservative', () => {
  const { store, ledger } = fresh();
  try {
    const legacy = ledger.begin({ kind: input('').kind, idemKey: input('').idemKey, detail: { originalAudit: 1 } });
    ledger.settle(legacy.id, 'sent');
    assert.equal(ledger.beginOperation(input('')).action, 'done');
    const a = ledger.beginOperation(input('run-A'));
    assert.equal(a.action, 'proceed');
    assert.notEqual(a.id, legacy.id);
    assert.equal(ledger.list().find(row => row.id === legacy.id).detail.originalAudit, 1);
    assert.equal(ledger.list().find(row => row.id === legacy.id).detail.guardKey, 'shared-fingerprint');
    ledger.settle(a.id, 'failed');
    const retry = ledger.beginOperation(input('run-B'));
    assert.equal(retry.action, 'proceed');
    assert.equal(retry.id, a.id);
    ledger.settle(retry.id, 'sent');
    assert.equal(ledger.beginOperation(input('')).action, 'done');
    assert.ok(ledger.list().every(row => row.state === 'sent'));
  } finally { store.close(); }
});

test('archive and successor creation roll back atomically on failure and respect an outer transaction', () => {
  const { store, ledger } = fresh();
  try {
    const a = ledger.beginOperation(input('run-A'));
    ledger.settle(a.id, 'sent');
    store.db.exec(`CREATE TRIGGER synthetic_insert_failure BEFORE INSERT ON effects
      BEGIN SELECT RAISE(ABORT, 'synthetic insert failure'); END;`);
    assert.throws(() => ledger.beginOperation(input('run-B')), /synthetic insert failure/);
    assert.equal(ledger.get(input('').kind, input('').idemKey).id, a.id);
    assert.equal(ledger.list().length, 1);
    store.db.exec('DROP TRIGGER synthetic_insert_failure');
    store.db.exec('BEGIN IMMEDIATE');
    const b = ledger.beginOperation(input('run-B'));
    assert.equal(b.action, 'proceed');
    store.db.exec('ROLLBACK');
    assert.equal(ledger.get(input('').kind, input('').idemKey).id, a.id);
    assert.equal(ledger.list().length, 1);
    assert.equal(ledger.beginOperation(input('run-B')).action, 'proceed');
  } finally { store.close(); }
});

async function compete(dataDir, operationKeys) {
  const gate = new SharedArrayBuffer(4);
  const workers = operationKeys.map(operationKey => new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    (async () => {
      const { EffectLedger } = await import(workerData.module);
      const db = new DatabaseSync(workerData.file);
      db.exec('PRAGMA busy_timeout=10000');
      const ledger = new EffectLedger(db, { sweep: false });
      parentPort.postMessage({ ready: true });
      Atomics.wait(new Int32Array(workerData.gate), 0, 0);
      const result = ledger.beginOperation(workerData.input);
      db.close();
      parentPort.postMessage({ result });
    })().catch(error => { throw error; });
  `, { eval: true, workerData: { gate, module: new URL('../src/core/effects.js', import.meta.url).href,
    file: path.join(dataDir, 'messages.sqlite'), input: input(operationKey) } }));
  const ready = workers.map(worker => new Promise((resolve, reject) => {
    worker.on('message', message => { if (message.ready) resolve(); });
    worker.on('error', reject);
  }));
  const outcomes = workers.map(worker => new Promise((resolve, reject) => {
    worker.on('message', message => { if (message.result) resolve(message.result); });
    worker.on('error', reject);
  }));
  try {
    await Promise.all(ready);
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0);
    return await Promise.all(outcomes);
  } finally { await Promise.all(workers.map(worker => worker.terminate())); }
}

test('independent SQLite connections racing to rotate a success or recover a failure admit exactly one operation', async () => {
  const { store, ledger, dataDir } = fresh();
  try {
    const a = ledger.beginOperation(input('run-A'));
    ledger.settle(a.id, 'sent');
    const rotated = await compete(dataDir, ['run-B', 'run-B', 'run-C', 'run-D']);
    assert.equal(rotated.filter(row => row.action === 'proceed').length, 1);
    assert.equal(rotated.filter(row => row.action === 'in-flight').length, 3);
    assert.equal(new Set(rotated.map(row => row.id)).size, 1);
    assert.equal(ledger.list().length, 2, 'one archive and one new guard');
    assert.equal(ledger.list().find(row => row.id === a.id).state, 'sent');
    const winner = rotated[0].id;
    ledger.settle(winner, 'unknown');
    const blocked = await compete(dataDir, ['run-A', 'run-B', 'run-C', 'run-D']);
    assert.ok(blocked.every(row => row.action === 'review' && row.id === winner));
    assert.equal(ledger.resolve(winner, 'failed', { reason: 'synthetic verified absent' }), true);
    const retried = await compete(dataDir, ['run-B', 'run-B', 'run-C', 'run-D']);
    assert.equal(retried.filter(row => row.action === 'proceed').length, 1);
    assert.equal(retried.filter(row => row.action === 'in-flight').length, 3);
    assert.ok(retried.every(row => row.id === winner));
  } finally { store.close(); }
});
