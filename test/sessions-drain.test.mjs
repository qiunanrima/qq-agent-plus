import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const { SessionRegistry, sessionFile } = await import('../src/core/sessions.js');

after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(t) {
  const registry = new SessionRegistry(0, { compressAfterDays: 0, persistIntervalMs: 2000 });
  assert.equal(typeof registry.drain, 'function', 'SessionRegistry must expose an awaitable drain contract');
  const releases = [];
  t.after(async () => {
    for (const release of releases) release();
    await registry.drain();
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => { now += 2001; return now; });
  const gate = () => {
    const entered = deferred(), release = deferred();
    releases.push(release.resolve);
    return { entered: entered.promise, release: release.resolve,
      async wait() { entered.resolve(); await release.promise; } };
  };
  const create = () => registry.create({ chatKey: 'group:1', trigger: 'synthetic drain test' });
  const temporaryFiles = () => fs.readdirSync(path.join(root, 'sessions')).filter(name => name.endsWith('.tmp'));
  return { registry, gate, create, temporaryFiles };
}

async function assertPending(promise, message) {
  const nextTurn = new Promise(resolve => setImmediate(() => resolve('pending')));
  assert.equal(await Promise.race([promise.then(() => 'resolved'), nextTurn]), 'pending', message);
}

test('drain waits for the actual asynchronous session write', async t => {
  const { registry, gate, create, temporaryFiles } = fixture(t);
  const blocked = gate(), writeFile = fs.promises.writeFile;
  t.mock.method(fs.promises, 'writeFile', async (...args) => {
    await blocked.wait();
    return writeFile(...args);
  });
  const session = create();
  session.messages.push({ role: 'user', content: 'pending snapshot' });
  registry.update(session.id);
  await blocked.entered;
  const draining = registry.drain();
  await assertPending(draining, 'drain must not finish while writeFile is blocked');
  blocked.release();
  await draining;
  assert.equal(JSON.parse(fs.readFileSync(sessionFile(session.id), 'utf8')).messages[0].content, 'pending snapshot');
  assert.deepEqual(temporaryFiles(), []);
});

test('drain waits for finish-invalidated temporary file cleanup and preserves the synchronous final state', async t => {
  const { registry, gate, create, temporaryFiles } = fixture(t);
  const writing = gate(), removing = gate();
  const writeFile = fs.promises.writeFile, rm = fs.promises.rm;
  t.mock.method(fs.promises, 'writeFile', async (...args) => {
    await writing.wait();
    return writeFile(...args);
  });
  t.mock.method(fs.promises, 'rm', async (...args) => {
    if (String(args[0]).endsWith('.tmp')) await removing.wait();
    return rm(...args);
  });
  const session = create();
  registry.update(session.id);
  await writing.entered;
  registry.finish(session.id, 'done');
  const final = fs.readFileSync(sessionFile(session.id), 'utf8');
  assert.equal(JSON.parse(final).status, 'done', 'finish must still persist synchronously');
  const draining = registry.drain();
  writing.release();
  await removing.entered;
  assert.equal(temporaryFiles().length, 1);
  await assertPending(draining, 'invalidating a write must not skip its asynchronous tmp cleanup');
  removing.release();
  await draining;
  assert.equal(fs.readFileSync(sessionFile(session.id), 'utf8'), final, 'the stale running snapshot must never replace the final state');
  assert.deepEqual(temporaryFiles(), []);
});

test('drain follows dirty replacement writes scheduled by settle', async t => {
  const { registry, gate, create, temporaryFiles } = fixture(t);
  const first = gate(), second = gate(), writeFile = fs.promises.writeFile;
  let writes = 0;
  t.mock.method(fs.promises, 'writeFile', async (...args) => {
    writes += 1;
    await (writes === 1 ? first : second).wait();
    return writeFile(...args);
  });
  const session = create();
  registry.update(session.id);
  await first.entered;
  session.messages.push({ role: 'user', content: 'latest dirty snapshot' });
  registry.update(session.id);
  const draining = registry.drain();
  first.release();
  await second.entered;
  await assertPending(draining, 'the first write settling must not let drain escape its dirty successor');
  second.release();
  await draining;
  assert.equal(writes, 2);
  assert.equal(JSON.parse(fs.readFileSync(sessionFile(session.id), 'utf8')).messages[0].content, 'latest dirty snapshot');
  assert.deepEqual(temporaryFiles(), []);
});

test('concurrent drains include newly queued sessions and remain reusable', async t => {
  const { registry, gate, create, temporaryFiles } = fixture(t);
  const first = gate(), second = gate(), third = gate(), writeFile = fs.promises.writeFile;
  let writes = 0;
  t.mock.method(fs.promises, 'writeFile', async (...args) => {
    const blocked = [first, second, third][writes++];
    await blocked.wait();
    return writeFile(...args);
  });
  const a = create();
  registry.update(a.id);
  await first.entered;
  const drains = Promise.all([registry.drain(), registry.drain()]);
  const b = create();
  registry.update(b.id);
  await second.entered;
  first.release();
  await assertPending(drains, 'drains must rescan tasks queued while their original snapshot is pending');
  second.release();
  await drains;
  const c = create();
  registry.update(c.id);
  await third.entered;
  const again = registry.drain();
  await assertPending(again, 'draining must not permanently disable future persistence');
  third.release();
  await again;
  assert.equal(writes, 3);
  assert.deepEqual(temporaryFiles(), []);
});

test('drain waits for failed-write cleanup without changing persistence error handling', async t => {
  const { registry, gate, create, temporaryFiles } = fixture(t);
  const removing = gate(), writeFile = fs.promises.writeFile, rm = fs.promises.rm;
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  t.mock.method(fs.promises, 'writeFile', async (...args) => {
    await writeFile(...args);
    throw new Error('synthetic write failure');
  });
  t.mock.method(fs.promises, 'rm', async (...args) => {
    if (String(args[0]).endsWith('.tmp')) await removing.wait();
    return rm(...args);
  });
  const session = create();
  registry.update(session.id);
  await removing.entered;
  const draining = registry.drain();
  await assertPending(draining, 'failed writes still own their tmp cleanup until it completes');
  removing.release();
  await draining;
  assert.equal(errors.length, 1);
  assert.match(String(errors[0][1]), /synthetic write failure/);
  assert.deepEqual(temporaryFiles(), []);
});
