import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { cliTextCompletion } from '../src/llm/cli-text-completion.js';
import { closeAntigravityProcesses } from '../src/antigravity-cli/index.js';

// Real CLI modules and their authenticated MCP brokers; only the child process
// protocol is simulated. No executable, model service, HTTP API or sender runs.
async function brokerClient(server) {
  const env = Array.isArray(server.env) ? Object.fromEntries(server.env.map(({ name, value }) => [name, value])) : server.env;
  assert.match(env.QQ_AGENT_RUN_PIPE, process.platform === 'win32' ? /^\\\\\.\\pipe\\qq-agent-/ : /qq-agent-.*\.sock$/);
  const socket = net.createConnection(env.QQ_AGENT_RUN_PIPE);
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  let nextId = 0, buffer = '';
  const pending = new Map();
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buffer += chunk;
    let boundary;
    while ((boundary = buffer.indexOf('\n')) >= 0) {
      const response = JSON.parse(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 1);
      pending.get(response.id)?.(response);
      pending.delete(response.id);
    }
  });
  const request = (method, params) => new Promise(resolve => {
    const id = ++nextId;
    pending.set(id, resolve);
    socket.write(JSON.stringify({ token: env.QQ_AGENT_RUN_TOKEN, message: { jsonrpc: '2.0', id, method, params } }) + '\n');
  });
  await request('initialize', {});
  const catalog = (await request('tools/list', {})).result.tools;
  return { catalog, call: (name, args = {}) => request('tools/call', { name: `qq_${name}`, arguments: args }),
    close: () => socket.destroy() };
}

function fakeChild(handle) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let buffer = '', closed = false;
  child.close = () => { if (!closed) { closed = true; child.emit('close', 0); } };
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

function fakeAcp(scenario) {
  return (_exe, _args, options) => {
    assert.equal(options.shell, false);
    let broker, nativeId = 0;
    const pending = new Map();
    const child = fakeChild(async (message, process) => {
      if (!message.method) { pending.get(message.id)?.(message); pending.delete(message.id); return; }
      const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
      const clientRequest = (method, params) => new Promise(resolve => {
        const id = `native-${++nativeId}`;
        pending.set(id, resolve);
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
      if (message.method === 'initialize') {
        assert.deepEqual(message.params.clientCapabilities, {});
        reply({ protocolVersion: 1 });
      } else if (message.method === 'session/new') {
        assert.equal(message.params.mcpServers.length, 1);
        broker = await brokerClient(message.params.mcpServers[0]);
        reply({ sessionId: 'offline-session', modes: { availableModes: [{ id: 'default' }, { id: 'read-only' }] },
          configOptions: [
            { id: 'reasoning_effort', options: [{ value: 'low' }] },
            { id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }] }
          ] });
      } else if (message.method === 'session/prompt') {
        assert.match(message.params.prompt[0].text, /isolated text completion/);
        await scenario({ broker, clientRequest, text: text => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update',
          params: { sessionId: 'offline-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }) + '\n') });
        reply({ stopReason: 'end_turn' });
        setImmediate(() => process.close());
      } else if (message.id != null) reply({});
    });
    child.once('close', () => broker?.close());
    return child;
  };
}

function fakeStream(scenario) {
  return (_exe, args, options) => {
    assert.equal(options.shell, false);
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.deepEqual(settings.permissions.allow, ['mcp(qq_run/*)']);
    assert.ok(settings.permissions.deny.includes('command(*)'));
    assert.ok(settings.permissions.deny.includes('write_file(*)'));
    assert.ok(settings.permissions.deny.includes('read_file(*)'));
    assert.ok(settings.permissions.deny.includes('read_url(*)'));
    assert.ok(settings.permissions.deny.includes('execute_url(*)'));
    let broker;
    const child = fakeChild(async (message, process) => {
      assert.match(message.message.content, /isolated text completion/);
      process.stdout.write(JSON.stringify({ event: 'init', init: { tools: [], permission_mode: 'request-review' } }) + '\n');
      const cfg = JSON.parse(await fs.readFile(path.join(options.cwd, '.agents', 'mcp_config.json'), 'utf8'));
      broker = await brokerClient(cfg.mcpServers.qq_run);
      let response = '';
      await scenario({ broker, text: text => { response += text; }, nativeEvent: () => {
        process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command' } }) + '\n');
      } });
      process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response } }) + '\n');
      setImmediate(() => process.close());
    });
    child.once('close', () => broker?.close());
    return child;
  };
}

async function setup(t, driver, tools = []) {
  // A .codex parent without config.toml avoids inheriting the user's Codex
  // project config from the Windows profile's temporary directory.
  const root = path.resolve('.codex');
  await fs.mkdir(root, { recursive: true });
  const workspace = await fs.mkdtemp(path.join(root, 'completion-proposals-'));
  await fs.mkdir(path.join(workspace, 'codex-home'));
  t.after(async () => { await closeAntigravityProcesses(); await fs.rm(workspace, { recursive: true, force: true }); });
  let apiRequests = 0;
  t.mock.method(globalThis, 'fetch', async () => { apiRequests++; throw new Error('Forbidden network API access'); });
  const request = { backend: driver === 'codex' ? 'codex' : 'agy',
    config: { enabled: true, workspace, timeoutMs: 5000, agent: driver === 'agy-stream' ? 'qq-mcp' : '',
      nativeApproval: true, qqApproval: true, maxToolCalls: 8 },
    messages: [{ role: 'user', content: 'synthetic private context' }], tools };
  const complete = scenario => cliTextCompletion(request, { spawnProcess: driver === 'agy-stream' ? fakeStream(scenario) : fakeAcp(scenario),
    verifyNative: async config => { assert.equal(config.nativeApproval, false); assert.equal(config.qqApproval, false); } });
  return { request, complete, workspace, apiRequests: () => apiRequests };
}

const tool = name => ({ type: 'function', function: { name, description: name,
  parameters: { type: 'object', properties: {}, additionalProperties: true } } });

for (const driver of ['codex', 'agy-acp', 'agy-stream']) {
  test(`${driver}: disabling after a proposal discards the completion before handing calls to its caller`, { timeout: 10000 }, async t => {
    // The response may beat the polling guard. Exercise that ordering directly.
    t.mock.method(globalThis, 'setInterval', () => ({ unref() {} }));
    const f = await setup(t, driver, [tool('send_message')]);
    let enabled = true;
    f.request.isEnabled = () => enabled;
    await assert.rejects(f.complete(async ({ broker, text }) => {
      assert.equal((await broker.call('send_message', { messages: ['proposal before stop'] })).result.isError, false);
      enabled = false;
      assert.ok((await broker.call('send_message', { messages: ['must be denied'] })).error);
      text('finished after stop');
    }), { code: 'RUN_CANCELLED' });
    assert.equal(f.apiRequests(), 0);
  });

  test(`${driver}: cancellation during workspace cleanup discards previously collected proposals`, { timeout: 10000 }, async t => {
    const f = await setup(t, driver, [tool('send_message')]);
    const controller = new AbortController();
    const reason = new Error('cancelled while closing CLI');
    f.request.signal = controller.signal;
    const realRm = fs.rm;
    let triggered = false;
    t.mock.method(fs, 'rm', async (target, options) => {
      if (!triggered && (/^(codex-run-|qq-run-)/.test(path.basename(target)) || path.basename(target) === '.qq-images')) {
        triggered = true;
        controller.abort(reason);
      }
      return realRm(target, options);
    });
    await assert.rejects(f.complete(async ({ broker }) => {
      assert.equal((await broker.call('send_message', { messages: ['proposal before cancellation'] })).result.isError, false);
    }), error => error === reason);
    assert.equal(triggered, true);
    assert.equal(f.apiRequests(), 0);
  });

  test(`${driver}: auxiliary completion without a host run or tools returns plain text`, { timeout: 10000 }, async t => {
    const f = await setup(t, driver);
    const result = await f.complete(async ({ broker, text }) => {
      assert.deepEqual(broker.catalog, []);
      assert.ok((await broker.call('send_message', { messages: ['must not send'] })).error);
      text('offline text result');
    });
    assert.equal(result.message.content, 'offline text result');
    assert.equal(result.message.tool_calls, undefined);
    assert.equal(result.finishReason, 'stop');
    assert.equal(result.toolsExecutedViaMcp, false);
    assert.equal(f.apiRequests(), 0);
  });

  test(`${driver}: real MCP calls become caller-owned proposals including Memory and sends, with no actual effects`, { timeout: 10000 }, async t => {
    const f = await setup(t, driver, ['recall_memory', 'send_message'].map(tool));
    const sentinel = path.join(f.workspace, 'external-write-must-not-exist');
    const result = await f.complete(async ({ broker, text }) => {
      assert.deepEqual(broker.catalog.map(item => item.name), ['qq_recall_memory', 'qq_send_message']);
      assert.ok((await broker.call('plugin_call', {})).error, 'ordinary host tools are absent');
      assert.ok((await broker.call('finish', {})).error, 'finish is not implicitly granted');
      for (const [name, args] of [['recall_memory', { query: 'private text' }], ['send_message', { messages: ['proposal only'], path: sentinel }]]) {
        const response = await broker.call(name, args);
        assert.equal(response.result.isError, false);
        assert.match(response.result.content[0].text, /Nothing was executed/);
      }
      text('waiting for caller');
    });
    assert.deepEqual(result.message.tool_calls.map(call => call.function.name), ['recall_memory', 'send_message']);
    assert.deepEqual(JSON.parse(result.message.tool_calls[0].function.arguments), { query: 'private text' });
    assert.equal(result.finishReason, 'tool_calls');
    assert.equal(result.toolsExecutedViaMcp, false);
    assert.equal(new Set(result.message.tool_calls.map(call => call.id)).size, 2);
    await assert.rejects(fs.access(sentinel), { code: 'ENOENT' });
    assert.equal(f.apiRequests(), 0);
  });

  test(`${driver}: forced tool choice restricts MCP discovery and proposals`, { timeout: 10000 }, async t => {
    const f = await setup(t, driver, ['recall_memory', 'send_message'].map(tool));
    f.request.toolChoice = { type: 'function', function: { name: 'recall_memory' } };
    const result = await f.complete(async ({ broker }) => {
      assert.deepEqual(broker.catalog.map(item => item.name), ['qq_recall_memory']);
      assert.ok((await broker.call('send_message', {})).error);
      await broker.call('recall_memory', { query: 'requested' });
    });
    assert.equal(result.message.tool_calls[0].function.name, 'recall_memory');
    assert.equal(result.finishReason, 'tool_calls');
    assert.equal(f.apiRequests(), 0);
  });

  test(`${driver}: toolChoice none publishes no tools`, { timeout: 10000 }, async t => {
    const f = await setup(t, driver, ['recall_memory', 'send_message'].map(tool));
    f.request.toolChoice = 'none';
    const result = await f.complete(async ({ broker, text }) => {
      assert.deepEqual(broker.catalog, []);
      assert.ok((await broker.call('recall_memory', {})).error);
      text('no tools');
    });
    assert.equal(result.message.tool_calls, undefined);
    assert.equal(f.apiRequests(), 0);
  });

  test(`${driver}: inherited native approvals cannot authorize auxiliary shell, file or network operations`, { timeout: 10000 }, async t => {
    const f = await setup(t, driver);
    const sentinel = path.join(f.workspace, 'native-write-must-not-exist');
    const scenario = async ({ broker, clientRequest, nativeEvent, text }) => {
      assert.deepEqual(broker.catalog, []);
      if (nativeEvent) { nativeEvent(); return; }
      const permission = await clientRequest('session/request_permission', { sessionId: 'offline-session',
        toolCall: { toolCallId: 'native-shell', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'must-not-execute' } },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }] });
      assert.notEqual(permission.result?.outcome?.optionId, 'allow');
      for (const [method, params] of [
        ['fs/write_text_file', { path: sentinel, content: 'must not write' }],
        ['fs/read_text_file', { path: sentinel }],
        ['terminal/create', { command: 'must-not-execute', args: [] }],
        ['read_url', { url: 'https://forbidden.invalid' }]
      ]) {
        const response = await clientRequest(method, { sessionId: 'offline-session', ...params });
        assert.ok(response.error, `${method} must be refused`);
      }
      text('native operations denied');
    };
    if (driver === 'agy-stream') await assert.rejects(f.complete(scenario), /rejected tool: run_command/);
    else assert.equal((await f.complete(scenario)).message.content, 'native operations denied');
    await assert.rejects(fs.access(sentinel), { code: 'ENOENT' });
    assert.equal(f.apiRequests(), 0);
  });
}
