import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { codexCompletion, codexStatus } from '../src/codex-cli/index.js';
import { antigravityCompletion, antigravityStatus, closeAntigravityProcesses } from '../src/antigravity-cli/index.js';
import { createMcpHostRun } from '../src/cli/mcp-run.js';
import { blocksToolFinish } from '../src/tools/tool-outcome.js';

// Only local IPC and in-memory child streams: no CLI, model, or network server.
async function brokerClient(server) {
  const env = Object.fromEntries(server.env.map(({ name, value }) => [name, value]));
  const socket = net.createConnection(env.QQ_AGENT_RUN_PIPE);
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  let nextId = 0, buffer = '';
  const pending = new Map();
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buffer += chunk;
    let boundary;
    while ((boundary = buffer.indexOf('\n')) >= 0) {
      const result = JSON.parse(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 1);
      const resolve = pending.get(result.id);
      pending.delete(result.id);
      resolve?.(result);
    }
  });
  const call = (method, params) => new Promise(resolve => {
    const id = ++nextId;
    pending.set(id, resolve);
    socket.write(JSON.stringify({ token: env.QQ_AGENT_RUN_TOKEN, message: { jsonrpc: '2.0', id, method, params } }) + '\n');
  });
  await call('initialize', {});
  await call('tools/list', {});
  return { call: (name, args = {}) => call('tools/call', { name: `qq_${name}`, arguments: args }), close: () => socket.destroy() };
}

function fakeChild(handle) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let buffer = '', closed = false;
  child.close = (code = 0) => {
    if (closed) return;
    closed = true;
    child.emit('close', code);
  };
  child.kill = () => { queueMicrotask(() => child.close()); return true; };
  child.stdin = new Writable({ write(chunk, _encoding, callback) {
    buffer += chunk.toString();
    let boundary;
    while ((boundary = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 1);
      Promise.resolve().then(() => handle(message, child)).catch(error => child.emit('error', error));
    }
    callback();
  } });
  return child;
}

function fakeAcp(scenario, inspect = () => {}) {
  return (_executable, _args, options) => {
    inspect(options);
    let broker;
    const child = fakeChild(async (message, process) => {
      const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
      if (message.method === 'initialize') reply({ protocolVersion: 1 });
      else if (message.method === 'session/new') {
        broker = await brokerClient(message.params.mcpServers[0]);
        reply({ sessionId: 'fake-session', modes: { availableModes: [{ id: 'default' }, { id: 'read-only' }] },
          configOptions: [
            { id: 'reasoning_effort', options: [{ value: 'low' }] },
            { id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }] }
          ] });
      } else if (message.method === 'session/prompt') {
        await scenario(broker, text => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update',
          params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }) + '\n'));
        reply({ stopReason: 'end_turn' });
        setImmediate(() => process.close());
      } else if (message.id != null) reply({});
    });
    child.once('close', () => broker?.close());
    return child;
  };
}

async function setup(t, { partial = false, error = false, validation = false, failFirstOnly = false } = {}) {
  // Match the Codex fixture suite: the Windows user temp tree inherits the
  // user's .codex/config.toml and is intentionally rejected by the real guard.
  const tempRoot = path.resolve('.codex');
  await fs.mkdir(tempRoot, { recursive: true });
  const workspace = await fs.mkdtemp(path.join(tempRoot, 'cli-consistency-'));
  await fs.mkdir(path.join(workspace, 'codex-home'));
  t.after(async () => { await closeAntigravityProcesses(); await fs.rm(workspace, { recursive: true, force: true }); });
  const transcript = { messages: [], auditMessages: [], toolResults: [], imageUserMessages: [] };
  const calls = [];
  let priorFailure = false, deliveries = 0, sends = 0;
  const run = createMcpHostRun({ chatKey: workspace, runId: 'consistency-test', signal: new AbortController().signal,
    allowed: () => true, transcript, execute: async call => {
      const name = call.function.name;
      calls.push(name);
      let result;
      if (name === 'finish') result = priorFailure ? { isError: true, content: 'finish rejected after prior failure' } : { content: 'finished' };
      else if (validation) result = { isError: true, errorCode: 'INVALID_TOOL_ARGUMENTS', noEffect: true, content: 'invalid arguments' };
      else {
        const fail = !failFirstOnly || ++sends === 1;
        if (!error || !fail) deliveries++;
        result = { content: error && fail ? 'send failed' : 'sent', ...(partial && fail ? { partialFailure: true } : {}), ...(error && fail ? { isError: true } : {}) };
      }
      priorFailure ||= blocksToolFinish(result);
      transcript.toolResults.push({ role: 'tool', tool_call_id: call.id, content: result.content });
      return result;
    } });
  run.approvalAllowed = () => false;
  const request = { config: { enabled: true, workspace, timeoutMs: 5000 }, messages: [{ role: 'user', content: 'offline' }],
    tools: ['send_message', 'finish'].map(name => ({ type: 'function', function: { name, parameters: { type: 'object' } } })), mcpRun: run };
  return { workspace, request, run, calls, deliveries: () => deliveries };
}

for (const backend of ['codex', 'agy']) {
  const complete = (request, spawnProcess) => backend === 'codex' ? codexCompletion(request, { spawnProcess })
    : antigravityCompletion({ ...request, config: { ...request.config, agent: '' } }, { spawnProcess, verifyNative: async () => {} });
  for (const failure of ['partial', 'error']) {
    test(`${backend}: ${failure} send plus refused finish cannot become ACP SUCCESS`, { timeout: 10000 }, async t => {
      const state = await setup(t, { [failure]: true });
      await assert.rejects(complete(state.request, fakeAcp(async broker => {
        const send = await broker.call('send_message', { messages: ['first', 'second'] });
        assert.equal(send.result.isError, failure === 'error');
        const finish = await broker.call('finish');
        assert.equal(finish.result.isError, true);
      })), error => error.code === (backend === 'codex' ? 'CODEX_NO_RETRY' : 'ANTIGRAVITY_NO_RETRY') && /unhandled tool failure/.test(error.message));
      assert.deepEqual(state.calls, ['send_message', 'finish']);
      assert.equal(state.deliveries(), failure === 'partial' ? 1 : 0);
      assert.equal(state.run.isFinished(), false);
      assert.equal(state.run.hasUnhandledFailure(), true);
    });
  }
  test(`${backend}: partial send remains blocking without an attempted finish`, { timeout: 10000 }, async t => {
    const state = await setup(t, { partial: true });
    await assert.rejects(complete(state.request, fakeAcp(broker => broker.call('send_message'))), /unhandled tool failure/);
    assert.deepEqual(state.calls, ['send_message']);
  });
  test(`${backend}: successful host tool without finish keeps the compatibility contract`, { timeout: 10000 }, async t => {
    const state = await setup(t);
    const result = await complete(state.request, fakeAcp(broker => broker.call('send_message')));
    assert.equal(result.raw.status, 'SUCCESS');
    assert.equal(state.run.isFinished(), false);
    assert.equal(state.deliveries(), 1);
  });
  test(`${backend}: confirmed finish is observed before the polling guard`, { timeout: 10000 }, async t => {
    const state = await setup(t);
    const result = await complete(state.request, fakeAcp(broker => broker.call('finish')));
    assert.equal(result.raw.status, 'HOST_FINISHED');
    assert.deepEqual(state.calls, ['finish']);
  });
  test(`${backend}: certified validation failure can be followed by successful finish`, { timeout: 10000 }, async t => {
    const state = await setup(t, { validation: true });
    const result = await complete(state.request, fakeAcp(async broker => { await broker.call('send_message'); await broker.call('finish'); }));
    assert.equal(result.raw.status, 'HOST_FINISHED');
    assert.equal(state.run.hasUnhandledFailure(), false);
  });
}

test('Codex cleanup failure preserves confirmed success and releases the queue with a safe warning', { timeout: 10000 }, async t => {
  const state = await setup(t);
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  t.mock.method(fs, 'rm', async target => {
    if (path.basename(target).startsWith('codex-run-')) throw Object.assign(new Error('secret filesystem diagnostics'), { code: 'EBUSY' });
    throw new Error('unexpected cleanup target');
  });
  const result = await codexCompletion(state.request, { spawnProcess: fakeAcp(async broker => { await broker.call('send_message'); await broker.call('finish'); }) });
  assert.equal(result.raw.status, 'HOST_FINISHED');
  assert.equal(state.deliveries(), 1);
  assert.deepEqual(state.calls, ['send_message', 'finish']);
  assert.deepEqual(codexStatus(), { active: 0, queued: 0, driver: 'acp' });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /cleanup failed \(EBUSY\)/);
  assert.doesNotMatch(warnings[0], /secret|cli-consistency-/);
  t.mock.restoreAll();
});

test('Codex cleanup failure preserves the original non-retryable business failure', { timeout: 10000 }, async t => {
  const state = await setup(t, { partial: true });
  t.mock.method(console, 'warn', () => {});
  t.mock.method(fs, 'rm', async () => { throw Object.assign(new Error('cleanup failed'), { code: 'EBUSY' }); });
  await assert.rejects(codexCompletion(state.request, { spawnProcess: fakeAcp(broker => broker.call('send_message')) }),
    error => error.code === 'CODEX_NO_RETRY' && /unhandled tool failure/.test(error.message));
  assert.equal(codexStatus().active, 0);
  t.mock.restoreAll();
});

test('AGY stream close reads confirmed host finish without a later event or 100ms guard tick', { timeout: 10000 }, async t => {
  const state = await setup(t);
  // Hold polling back deterministically, including on slow CI machines.
  t.mock.method(globalThis, 'setInterval', () => undefined);
  const result = await antigravityCompletion(state.request, { spawnProcess: (_exe, _args, options) => fakeChild(async (_message, child) => {
    child.stdout.write(JSON.stringify({ event: 'init', init: { tools: [], permission_mode: 'request-review' } }) + '\n');
    const config = JSON.parse(await fs.readFile(path.join(options.cwd, '.agents', 'mcp_config.json'), 'utf8'));
    const server = config.mcpServers.qq_run;
    const broker = await brokerClient({ ...server, env: Object.entries(server.env).map(([name, value]) => ({ name, value })) });
    await broker.call('finish');
    child.close(7);
    broker.close();
  }) });
  assert.equal(result.raw.status, 'HOST_FINISHED');
  assert.equal(result.usage, undefined);
  assert.equal(result.raw.usageUnavailable, true);
  assert.deepEqual(state.calls, ['finish']);
  assert.equal(antigravityStatus().active, 0);
});

test('host completion failure state survives a later successful send and refused finish', async t => {
  const state = await setup(t, { partial: true, failFirstOnly: true });
  const signal = new AbortController().signal;
  await state.run.execute('send_message', {}, signal);
  assert.equal((await state.run.execute('send_message', {}, signal)).partialFailure, undefined);
  await state.run.execute('finish', {}, signal);
  assert.equal(state.run.hasUnhandledFailure(), true);
  assert.equal(state.run.isFinished(), false);
});

test('only an accepted audited finish clears a recoverable host failure', async () => {
  const transcript = { messages: [], auditMessages: [], toolResults: [], imageUserMessages: [] };
  const run = createMcpHostRun({ chatKey: 'recovery', runId: 'recovery', signal: new AbortController().signal, allowed: () => true,
    transcript, execute: async call => {
      const result = call.function.name === 'finish' ? { content: 'host accepted acknowledgement' } : { isError: true, content: 'OCR failed' };
      transcript.toolResults.push({ role: 'tool', tool_call_id: call.id, content: result.content });
      return result;
    } });
  const signal = new AbortController().signal;
  await run.execute('read_image_text', {}, signal);
  assert.equal(run.hasUnhandledFailure(), true);
  await run.execute('finish', { errorAcknowledged: true }, signal);
  assert.equal(run.isFinished(), true);
  assert.equal(run.hasUnhandledFailure(), false);
});

test('an unknown executor outcome remains blocked and never reports host finish', async () => {
  const run = createMcpHostRun({ chatKey: 'unknown', runId: 'unknown', signal: new AbortController().signal, allowed: () => true,
    transcript: { messages: [], auditMessages: [], toolResults: [], imageUserMessages: [] },
    execute: async () => { throw new Error('unknown write outcome'); } });
  await assert.rejects(run.execute('send_message', {}, new AbortController().signal), /unknown write outcome/);
  assert.equal(run.hasUnhandledFailure(), true);
  assert.equal(run.isFinished(), false);
});
