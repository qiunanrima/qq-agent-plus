// All filesystem mutations and child processes below are confined to mkdtemp fixtures.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { acquireInstanceLock } from '../src/core/instance-lock.js';

const moduleUrl = new URL('../src/core/instance-lock.js', import.meta.url).href;
const hostId = crypto.createHash('sha256').update(os.hostname()).digest('hex');
const worker = `
  import fs from 'node:fs';
  import path from 'node:path';
  const [dir, controls, phasesText, fallback] = process.argv.slice(1);
  const file = path.join(dir, '.server.lock');
  const phases = new Set(phasesText.split(','));
  function emit(event, extra = {}) { fs.writeSync(1, JSON.stringify({ event, ...extra }) + '\\n'); }
  function pause(phase) {
    if (!phases.delete(phase)) return;
    emit(phase);
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(path.join(controls, phase))) {
      if (Date.now() > deadline) throw new Error('barrier timed out: ' + phase);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  const mkdir = fs.mkdirSync;
  fs.mkdirSync = function(p, ...args) {
    const name = path.basename(String(p));
    if (name.startsWith('ticket-')) pause('ticket');
    const result = mkdir.call(this, p, ...args);
    if (/^v1-/.test(name)) pause('registered');
    if (name === 'held') pause('held');
    return result;
  };
  const readdir = fs.readdirSync;
  fs.readdirSync = function(p, ...args) {
    const result = readdir.call(this, p, ...args);
    // Pause two reapers after both took a snapshot of the same dead registration.
    const owner = /^v1-[a-f0-9]{64}-([0-9]+)-/.exec(path.basename(String(p)));
    if (owner) {
      try { process.kill(Number(owner[1]), 0); } catch (error) {
        if (error.code === 'ESRCH') pause('reaping');
      }
    }
    return result;
  };
  const unlink = fs.unlinkSync;
  fs.unlinkSync = function(p, ...args) {
    const result = unlink.call(this, p, ...args);
    if (String(p) === file) pause('removed');
    return result;
  };
  const link = fs.linkSync;
  fs.linkSync = function(from, to, ...args) {
    if (fallback === 'yes') throw Object.assign(new Error('synthetic unsupported hardlink'), { code: 'ENOTSUP' });
    const result = link.call(this, from, to, ...args);
    if (String(to) === file) pause('published');
    return result;
  };
  const open = fs.openSync;
  fs.openSync = function(p, flags, ...args) {
    const result = open.call(this, p, flags, ...args);
    if (String(p) === file && flags === 'wx') pause('fallback-open');
    return result;
  };
  // No rename of the shared lock is permitted, including the old move/restore protocol.
  const rename = fs.renameSync;
  fs.renameSync = function(from, ...args) {
    if (String(from) === file) throw new Error('shared lock must never be renamed');
    return rename.call(this, from, ...args);
  };
  const { acquireInstanceLock } = await import(${JSON.stringify(moduleUrl)});
  let handle;
  process.on('message', (message) => {
    if (message === 'release') {
      emit('released', { result: handle.release() });
      process.exit(0);
    }
  });
  try {
    if (phases.has('legacy')) {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, hostname: (await import('node:os')).hostname(), startedAt: 1 }));
      handle = { release: () => { fs.unlinkSync(file); return true; } };
    } else {
      handle = acquireInstanceLock(dir, { log: () => pause('stale') });
    }
    emit('acquired');
  } catch (error) {
    emit('failed', { code: error.code, message: error.message });
    process.exit(3);
  }
`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-lock-takeover-'));
  const dir = path.join(root, 'data');
  fs.mkdirSync(dir);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, dir, file: path.join(dir, '.server.lock') };
}

function stale(file) {
  fs.writeFileSync(file, JSON.stringify({ pid: 2147483647, hostname: os.hostname(), startedAt: 1 }));
}

function contender(t, fixture, label, phases = '', fallback = false) {
  const controls = path.join(fixture.root, label);
  fs.mkdirSync(controls);
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker,
    fixture.dir, controls, phases, fallback ? 'yes' : 'no'], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const events = [];
  let stdout = '';
  let stderr = '';
  const listeners = new Set();
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    let newline;
    while ((newline = stdout.indexOf('\n')) >= 0) {
      events.push(JSON.parse(stdout.slice(0, newline)));
      stdout = stdout.slice(newline + 1);
    }
    for (const listener of listeners) listener();
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });
  function wait(names) {
    const wanted = names.split(',');
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        listeners.delete(check);
        reject(new Error(label + ' missing ' + names + ': ' + JSON.stringify(events) + stderr));
      }, 10000);
      function check() {
        const event = events.find((item) => wanted.includes(item.event));
        if (!event) return;
        clearTimeout(timeout);
        listeners.delete(check);
        resolve(event);
      }
      listeners.add(check);
      check();
    });
  }
  return { child, events, closed, wait,
    resume: (phase) => fs.writeFileSync(path.join(controls, phase), ''),
    release: () => child.send('release'),
    async crash() { child.kill('SIGKILL'); await closed; }
  };
}

test('A pauses after stale observation and removal: B/C cannot publish through either interval', async (t) => {
  const f = fixture(t);
  stale(f.file);
  const a = contender(t, f, 'A', 'stale,removed,published');
  await a.wait('stale');
  const b = contender(t, f, 'B');
  assert.equal((await b.wait('failed')).code, 'E_INSTANCE_LOCKED');
  a.resume('stale');
  await a.wait('removed');
  assert.equal(fs.existsSync(f.file), false, 'only the stale lock was removed, A still holds guard');
  const c = contender(t, f, 'C');
  assert.equal((await c.wait('failed')).code, 'E_INSTANCE_LOCKED');
  a.resume('removed');
  await a.wait('published');
  const published = fs.readFileSync(f.file, 'utf8');
  assert.equal(JSON.parse(published).pid, a.child.pid);
  a.resume('published');
  await a.wait('acquired');
  assert.equal(fs.readFileSync(f.file, 'utf8'), published);
  a.release();
  assert.equal((await a.wait('released')).result, true);
});

test('already published A remains present while B and C attempt stale takeover', async (t) => {
  const f = fixture(t);
  stale(f.file);
  const a = contender(t, f, 'A');
  await a.wait('acquired');
  const original = fs.readFileSync(f.file, 'utf8');
  const b = contender(t, f, 'B', 'registered');
  await b.wait('registered');
  const c = contender(t, f, 'C');
  b.resume('registered');
  const outcomes = await Promise.all([b.wait('failed'), c.wait('failed')]);
  assert.deepEqual(outcomes.map((item) => item.code), ['E_INSTANCE_LOCKED', 'E_INSTANCE_LOCKED']);
  assert.equal(fs.readFileSync(f.file, 'utf8'), original, 'no live-lock disappearance/restoration window');
});

test('three choosing contenders with equal tickets elect exactly one holder', async (t) => {
  const f = fixture(t);
  stale(f.file);
  const a = contender(t, f, 'A', 'ticket');
  await a.wait('ticket');
  const b = contender(t, f, 'B', 'ticket');
  await b.wait('ticket');
  const c = contender(t, f, 'C', 'ticket');
  await c.wait('ticket');
  for (const item of [c, b, a]) item.resume('ticket');
  const results = await Promise.all([a, b, c].map((item) => item.wait('acquired,failed')));
  assert.equal(results.filter((item) => item.event === 'acquired').length, 1, JSON.stringify(results));
  assert.equal(results.filter((item) => item.code === 'E_INSTANCE_LOCKED').length, 2, JSON.stringify(results));
});

test('late registration during A choosing cannot overtake an unseen ticket', async (t) => {
  const f = fixture(t);
  const a = contender(t, f, 'A', 'ticket');
  await a.wait('ticket');
  // A has finished its initial directory snapshot before B even registers.
  const b = contender(t, f, 'B', 'ticket');
  await b.wait('ticket');
  b.resume('ticket');
  const c = contender(t, f, 'C', 'ticket');
  await c.wait('ticket');
  c.resume('ticket');
  a.resume('ticket');
  const results = await Promise.all([a, b, c].map((item) => item.wait('acquired,failed')));
  assert.equal(results.filter((item) => item.event === 'acquired').length, 1, JSON.stringify(results));
  assert.equal(results.filter((item) => item.code === 'E_INSTANCE_LOCKED').length, 2, JSON.stringify(results));
});

for (const phase of ['registered', 'ticket', 'held', 'removed', 'published', 'fallback-open']) {
  test(`crash recovery at ${phase} reclaims only a dead unique registration`, async (t) => {
    const f = fixture(t);
    stale(f.file);
    const a = contender(t, f, 'A', phase, phase === 'fallback-open');
    await a.wait(phase);
    await a.crash();
    if (phase === 'fallback-open') {
      assert.equal(fs.readFileSync(f.file, 'utf8'), '');
      const old = new Date(Date.now() - 10000);
      fs.utimesSync(f.file, old, old);
    }
    const b = contender(t, f, 'B');
    await b.wait('acquired');
    const c = contender(t, f, 'C');
    assert.equal((await c.wait('failed')).code, 'E_INSTANCE_LOCKED');
    assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).pid, b.child.pid);
    b.release();
    await b.wait('released');
    assert.deepEqual(fs.readdirSync(`${f.file}.guard`), [], 'guard root remains, unique entries are reclaimed');
  });
}

test('two reapers of one dead registration cannot remove the replacement holder', async (t) => {
  const f = fixture(t);
  stale(f.file);
  const a = contender(t, f, 'A', 'held');
  await a.wait('held');
  const b = contender(t, f, 'B', 'ticket,reaping');
  await b.wait('ticket');
  const c = contender(t, f, 'C', 'ticket,reaping');
  await c.wait('ticket');
  await a.crash();
  b.resume('ticket');
  c.resume('ticket');
  await b.wait('reaping');
  await c.wait('reaping');
  const guardNames = fs.readdirSync(`${f.file}.guard`).sort();
  const firstName = guardNames.find((name) => name.includes(`-${b.child.pid}-`) || name.includes(`-${c.child.pid}-`));
  const [winner, loser] = firstName.includes(`-${b.child.pid}-`) ? [b, c] : [c, b];
  winner.resume('reaping');
  await winner.wait('acquired');
  const published = fs.readFileSync(f.file, 'utf8');
  loser.resume('reaping');
  assert.equal((await loser.wait('failed')).code, 'E_INSTANCE_LOCKED');
  assert.equal(fs.readFileSync(f.file, 'utf8'), published);
});

test('legacy live holder is respected; its unchanged on-disk format recovers after death', async (t) => {
  const f = fixture(t);
  const legacy = contender(t, f, 'legacy', 'legacy');
  await legacy.wait('acquired');
  const original = fs.readFileSync(f.file, 'utf8');
  assert.equal(JSON.parse(original).token, undefined);
  const b = contender(t, f, 'B');
  assert.equal((await b.wait('failed')).code, 'E_INSTANCE_LOCKED');
  assert.equal(fs.readFileSync(f.file, 'utf8'), original);
  await legacy.crash();
  const c = contender(t, f, 'C');
  await c.wait('acquired');
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).pid, c.child.pid);
});

test('unsupported hardlinks still serialize a partially published fallback lock', async (t) => {
  const f = fixture(t);
  const a = contender(t, f, 'A', 'fallback-open', true);
  await a.wait('fallback-open');
  // Even an old-looking incomplete file cannot be stolen while its guard owner lives.
  const old = new Date(Date.now() - 10000);
  fs.utimesSync(f.file, old, old);
  const b = contender(t, f, 'B', '', true);
  const c = contender(t, f, 'C', '', true);
  const results = await Promise.all([b.wait('failed'), c.wait('failed')]);
  assert.ok(results.every((item) => item.code === 'E_INSTANCE_LOCKED'));
  a.resume('fallback-open');
  await a.wait('acquired');
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).pid, a.child.pid);
});

test('legacy live/foreign holders and unknown guard identities fail closed', (t) => {
  const f = fixture(t);
  const legacy = JSON.stringify({ pid: process.pid, hostname: 'foreign-host', startedAt: 1 });
  fs.writeFileSync(f.file, legacy);
  assert.throws(() => acquireInstanceLock(f.dir), { code: 'E_INSTANCE_LOCKED' });
  assert.equal(fs.readFileSync(f.file, 'utf8'), legacy);
  fs.unlinkSync(f.file);
  const entry = path.join(`${f.file}.guard`, `v1-${hostId}-${process.pid}-${'a'.repeat(32)}`);
  fs.mkdirSync(entry);
  fs.mkdirSync(path.join(entry, 'ticket-1'));
  fs.mkdirSync(path.join(entry, 'held'));
  assert.throws(() => acquireInstanceLock(f.dir), { code: 'E_INSTANCE_LOCKED' });
  assert.ok(fs.existsSync(entry), 'same PID is not proof that a guard registration is stale');
  fs.rmSync(entry, { recursive: true });
  fs.mkdirSync(path.join(`${f.file}.guard`, 'unknown-protocol'));
  assert.throws(() => acquireInstanceLock(f.dir), { code: 'E_INSTANCE_LOCKED' });
});

test('EPERM probing a guard owner never authorizes deletion', (t) => {
  const f = fixture(t);
  const entry = path.join(`${f.file}.guard`, `v1-${hostId}-2147483647-${'b'.repeat(32)}`);
  fs.mkdirSync(entry, { recursive: true });
  fs.mkdirSync(path.join(entry, 'ticket-1'));
  fs.mkdirSync(path.join(entry, 'held'));
  const kill = process.kill;
  process.kill = function(pid, signal) {
    if (pid === 2147483647) throw Object.assign(new Error('synthetic access denied'), { code: 'EPERM' });
    return kill.call(this, pid, signal);
  };
  try {
    assert.throws(() => acquireInstanceLock(f.dir), { code: 'E_INSTANCE_LOCKED' });
    assert.ok(fs.existsSync(path.join(entry, 'held')));
    assert.equal(fs.existsSync(f.file), false);
  } finally { process.kill = kill; }
});

for (const operation of ['statSync', 'readFileSync']) {
  test(`${operation} access failure does not turn an unreadable lock into a stale lock`, (t) => {
    const f = fixture(t);
    stale(f.file);
    const original = fs.readFileSync(f.file, 'utf8');
    const implementation = fs[operation];
    fs[operation] = function(p, ...args) {
      if (String(p) === f.file) throw Object.assign(new Error('synthetic access denied'), { code: 'EACCES' });
      return implementation.call(this, p, ...args);
    };
    try { assert.throws(() => acquireInstanceLock(f.dir), { code: 'EACCES' }); }
    finally { fs[operation] = implementation; }
    assert.equal(fs.readFileSync(f.file, 'utf8'), original);
    assert.deepEqual(fs.readdirSync(`${f.file}.guard`), []);
  });
}

test('release token and handle identity never remove a replaced or later lock', (t) => {
  const f = fixture(t);
  const first = acquireInstanceLock(f.dir);
  const reentrant = acquireInstanceLock(f.dir);
  assert.equal(first.release(), true);
  assert.equal(first.release(), false);
  assert.ok(fs.existsSync(f.file));
  assert.equal(reentrant.release(), true);
  const second = acquireInstanceLock(f.dir);
  assert.equal(reentrant.release(), false);
  const replacement = JSON.stringify({ pid: process.pid, hostname: os.hostname(), token: 'someone-else' });
  fs.writeFileSync(f.file, replacement);
  assert.equal(second.release(), false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), replacement);
});
