import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const BASE = Date.parse('2026-12-05T00:00:00Z');
const workerFile = fileURLToPath(new URL('./helpers/memory-v2-case22-worker.mjs', import.meta.url));

async function fixture(t, { accept = true } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-v2-case22-'));
  const serviceFile = path.join(directory, 'synthetic-mail-service.json');
  const service = { posts: [], accepted: [], queries: [] };
  let hold = true, visibility = 'known', child = null, serial = 0;
  let arrival;
  const arrived = new Promise(resolve => { arrival = resolve; });
  const pending = new Map();
  const persist = () => fs.writeFileSync(serviceFile, JSON.stringify(service));
  persist();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && url.pathname === '/send') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = JSON.parse(Buffer.concat(chunks));
      assert.deepEqual(request.args, { to: 'case22@example.invalid', body: 'Synthetic case 22 mail' });
      service.posts.push(request.idemKey);
      // Deliberately no provider idempotency: a duplicate POST would really add
      // another synthetic acceptance, so the executor must prevent it itself.
      const receipt = { id: `synthetic-mail-${service.accepted.length + 1}`, summary: 'Synthetic mail accepted', artifacts: [] };
      if (accept || !hold) service.accepted.push({ key: request.idemKey, receipt });
      persist();
      arrival(request.idemKey);
      if (hold) return; // Parent kills the executor before any HTTP receipt.
      res.end(JSON.stringify(receipt));
    } else if (req.method === 'GET' && url.pathname === '/status') {
      const key = url.searchParams.get('key');
      service.queries.push(key); persist();
      const known = service.accepted.find(item => item.key === key);
      // Only this synthetic service's authoritative journal can assert not_sent.
      res.end(JSON.stringify(visibility === 'unknown' ? { outcome: 'unknown' }
        : known ? { outcome: 'sent', receipt: known.receipt } : { outcome: 'not_sent' }));
    } else { res.statusCode = 404; res.end('{}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
    }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  async function start(now = BASE) {
    let stderr = '';
    child = fork(workerFile, [], { execPath: process.execPath, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, QQ_AGENT_DATA_DIR: directory, CASE22_DIRECTORY: directory,
        CASE22_ENDPOINT: endpoint, CASE22_NOW: String(now) } });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const ready = new Promise((resolve, reject) => {
      child.on('message', message => {
        if (message.ready) resolve(message);
        else {
          const waiting = pending.get(message.id);
          if (waiting) { pending.delete(message.id); waiting.resolve(message); }
        }
      });
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        reject(new Error(`Worker exited before ready: ${code}/${signal}: ${stderr}`));
        for (const waiting of pending.values()) waiting.resolve({ terminated: true });
        pending.clear();
      });
    });
    const result = await ready;
    assert.notEqual(result.pid, process.pid);
    assert.equal(result.node, process.version);
    return result.pid;
  }
  async function command(type, data = {}) {
    const id = ++serial;
    const result = new Promise(resolve => pending.set(id, { resolve }));
    child.send({ id, type, ...data });
    const response = await result;
    if (response.error) throw new Error(response.error);
    return response.terminated ? response : response.value;
  }
  async function crash() {
    await command('seed'); await command('approve', { validMs: 60000 });
    const running = command('run');
    const key = await arrived;
    // Read the service's independent on-disk journal before killing the worker.
    const durable = JSON.parse(fs.readFileSync(serviceFile, 'utf8'));
    assert.deepEqual(durable.posts, [key]);
    assert.equal(durable.accepted.length, accept ? 1 : 0);
    const dispatch = await command('snapshot');
    assert.equal(dispatch.run.status, 'dispatching_external');
    assert.equal(dispatch.step.status, 'dispatching_external');
    assert.equal(dispatch.step.receipt, null);
    assert.equal(dispatch.effect.state, 'planned');
    assert.deepEqual(dispatch.approvals.map(row => row.status), ['consumed']);
    const oldPid = child.pid;
    const exited = once(child, 'exit');
    assert.equal(child.kill('SIGKILL'), true);
    const [code, signal] = await exited;
    assert.equal(signal, 'SIGKILL');
    assert.notEqual(code, 0);
    assert.deepEqual(await running, { terminated: true });
    assert.equal(service.accepted.length, accept ? 1 : 0);
    assert.notEqual(await start(BASE + 2000), oldPid);
    return dispatch;
  }
  return { start, command, crash, service,
    resumeResponses() { hold = false; },
    visibility(value) { visibility = value; } };
}

function healthy(state) {
  assert.equal(state.integrity, 'ok');
  assert.deepEqual(state.foreignKeys, []);
}

test('case 22: real SIGKILL after local mail acceptance recovers by reconciliation without another POST', { timeout: 20000 }, async t => {
  const f = await fixture(t); await f.start();
  const before = await f.crash();
  let state = await f.command('run');
  assert.equal(state.run.status, 'needs_reconcile');
  assert.equal(state.step.status, 'needs_reconcile');
  assert.equal(state.step.receipt, null);
  assert.equal(state.effect.state, 'unknown');
  assert.equal(state.executions[0].status, 'needs_reconcile');
  assert.equal(state.executions[0].finished_at, BASE + 2000);
  assert.equal(state.effect.id, before.effect.id);
  assert.equal(f.service.posts.length, 1);
  assert.equal(f.service.queries.length, 0);
  state = await f.command('reconcile');
  assert.equal(state.step.status, 'completed');
  assert.equal(state.executions[0].status, 'completed');
  assert.equal(JSON.parse(state.step.receipt).id, f.service.accepted[0].receipt.id);
  state = await f.command('run');
  assert.equal(state.run.status, 'completed');
  assert.equal((await f.command('run')).run.status, 'completed');
  assert.deepEqual(f.service.queries, [before.step.idem_key]);
  assert.deepEqual(f.service.posts, [before.step.idem_key]);
  assert.equal(f.service.accepted.length, 1);
  assert.equal(state.step.attempt_count, 1);
  healthy(state);
});

test('case 22: unknown service result stays blocked across repeated recovery and cannot be approved for retry', { timeout: 20000 }, async t => {
  const f = await fixture(t); await f.start(); await f.crash();
  await f.command('run'); f.visibility('unknown');
  for (let i = 0; i < 3; i++) {
    let state = await f.command('reconcile');
    assert.equal(state.run.status, 'needs_reconcile');
    state = await f.command('run');
    assert.equal(state.run.status, 'needs_reconcile');
    assert.equal(state.step.receipt, null);
    assert.equal(state.step.attempt_count, 1);
    assert.equal(state.executions[0].status, 'needs_reconcile');
    await assert.rejects(f.command('approve', { validMs: 60000 }), /APPROVAL_MISMATCH/);
    healthy(state);
  }
  assert.equal(f.service.posts.length, 1); assert.equal(f.service.accepted.length, 1);
  f.visibility('known'); await f.command('reconcile');
  assert.equal((await f.command('run')).run.status, 'completed');
  assert.equal(f.service.posts.length, 1);
});

test('case 22: confirmed not-sent requires fresh unexpired approval and current permission before retry', { timeout: 20000 }, async t => {
  const f = await fixture(t, { accept: false }); await f.start();
  const before = await f.crash(); await f.command('run');
  let state = await f.command('reconcile');
  assert.equal(state.run.status, 'waiting_user'); assert.equal(state.effect.state, 'failed');
  assert.equal(state.executions[0].status, 'failed');
  assert.equal((await f.command('run')).run.status, 'waiting_user');
  assert.equal(f.service.posts.length, 1);
  await assert.rejects(f.command('approve', { validMs: 0 }), /INVALID_TIME/);
  await f.command('approve', { validMs: 100 }); await f.command('clock', { ms: 101 });
  assert.equal((await f.command('run')).run.status, 'waiting_user');
  assert.equal(f.service.posts.length, 1);
  await f.command('approve', { validMs: 60000 });
  await f.command('permission', { allowed: false });
  state = await f.command('run');
  assert.notEqual(state.run.status, 'completed'); assert.equal(f.service.posts.length, 1);
  await f.command('permission', { allowed: true });
  f.resumeResponses(); state = await f.command('run');
  assert.equal(state.run.status, 'completed');
  assert.equal(state.step.attempt_count, 2);
  assert.deepEqual(state.executions.map(row => row.status), ['failed', 'completed']);
  assert.equal(state.effect.id, before.effect.id);
  assert.deepEqual(f.service.posts, [before.step.idem_key, before.step.idem_key]);
  assert.equal(f.service.accepted.length, 1);
  assert.deepEqual(state.approvals.map(row => row.status), ['consumed', 'revoked', 'consumed']);
  assert.equal((await f.command('run')).run.status, 'completed');
  assert.equal(f.service.posts.length, 2);
  healthy(state);
});
