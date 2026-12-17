import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { PassThrough, Writable } from 'node:stream';

// In-process NDJSON peers replace executable spawning, not CLI adapters, their
// parsers, the host MCP broker, authorization, or the real tool executor.
export function programChild(backend, argv, options, { complete, observe }) {
  assert.equal(options.shell, false);
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  let closed = false, buffer = '', pipe, rpcSerial = 0;
  let resolveClosed;
  child.closed = new Promise(resolve => { resolveClosed = resolve; });
  const pending = new Map();
  const rejectPending = error => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    rejectPending(new Error('Synthetic CLI transport closed'));
    const done = () => queueMicrotask(() => {
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
      try { child.emit('close', 0); } finally { resolveClosed(); }
    });
    if (pipe && !pipe.closed) {
      pipe.once('close', done);
      pipe.destroy();
    } else done();
  };
  child.kill = close;
  const emit = value => child.stdout.write(JSON.stringify(value) + '\n');
  const configOptions = [{ id: 'model', category: 'model', options: [{ value: 'synthetic-codex' }] },
    { id: 'reasoning_effort', options: [{ value: 'low' }] }];
  const mcpCall = (method, params = {}) => new Promise((resolve, reject) => {
    if (closed || pipe.destroyed) { reject(new Error('Synthetic MCP transport closed')); return; }
    const id = ++rpcSerial; pending.set(id, { resolve, reject });
    pipe.write(JSON.stringify({ token: pipe.token, message: { jsonrpc: '2.0', id, method, params } }) + '\n');
  });
  async function connectMcp(server) {
    const env = Object.fromEntries(server.env.map(entry => [entry.name, entry.value]));
    pipe = net.createConnection(env.QQ_AGENT_RUN_PIPE); pipe.token = env.QQ_AGENT_RUN_TOKEN;
    let input = '';
    pipe.on('data', data => {
      input += data;
      for (;;) {
        const end = input.indexOf('\n'); if (end < 0) break;
        const reply = JSON.parse(input.slice(0, end)); input = input.slice(end + 1);
        const waiter = pending.get(reply.id); pending.delete(reply.id);
        if (reply.error) waiter?.reject(new Error(reply.error.message)); else waiter?.resolve(reply.result);
      }
    });
    pipe.on('error', rejectPending);
    pipe.on('close', () => rejectPending(new Error('Synthetic MCP peer disconnected')));
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        pipe.off('connect', connected); pipe.off('error', failed); pipe.off('close', disconnected);
      };
      const connected = () => { cleanup(); resolve(); };
      const failed = error => { cleanup(); reject(error); };
      const disconnected = () => failed(new Error('Synthetic MCP closed before connecting'));
      pipe.once('connect', connected); pipe.once('error', failed); pipe.once('close', disconnected);
    });
    await mcpCall('initialize');
    return (await mcpCall('tools/list')).tools;
  }
  let catalog;
  async function handle(message) {
    if (backend === 'agy') {
      assert.ok(argv.includes('--json-schema'));
      const raw = message.message.content;
      const body = JSON.parse(raw.slice(raw.indexOf('\n') + 1));
      observe(backend, body);
      const calls = await complete(body);
      emit({ event: 'init', init: { permission_mode: 'strict', tools: [] } });
      emit({ event: 'result', result: { status: 'SUCCESS', structured_output: {
        content: '', tool_calls: calls.map(call => call.function)
      }, usage: { input_tokens: 20, output_tokens: 4, total_tokens: 24 } } });
      return;
    }
    const { id, method, params } = message;
    let result = {};
    if (method === 'initialize') result = { protocolVersion: 1 };
    else if (method === 'session/new') {
      catalog = await connectMcp(params.mcpServers[0]);
      result = { sessionId: 'synthetic-acp', modes: { availableModes: [{ id: 'read-only' }] }, configOptions };
    } else if (method === 'session/set_config_option') result = { configOptions };
    else if (method === 'session/prompt') {
      const raw = params.prompt[0].text;
      const body = JSON.parse(raw.slice(raw.indexOf('\n') + 1));
      body.tools = catalog.map(tool => ({ type: 'function', function: {
        name: tool.name.replace(/^qq_/u, ''), description: tool.description, parameters: tool.inputSchema
      } }));
      for (let round = 0; round < 10; round++) {
        observe(backend, structuredClone(body));
        const calls = await complete(body);
        body.messages.push({ role: 'assistant', content: null, tool_calls: calls });
        for (const call of calls) {
          const tool = await mcpCall('tools/call', { name: 'qq_' + call.function.name,
            arguments: JSON.parse(call.function.arguments) });
          body.messages.push({ role: 'tool', name: call.function.name, tool_call_id: call.id,
            content: tool.content.map(part => part.text || '').join('\n') });
          if (call.function.name === 'finish') {
            emit({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
            setImmediate(close);
            return;
          }
        }
      }
      throw new Error('Synthetic ACP exceeded scripted rounds');
    }
    emit({ jsonrpc: '2.0', id, result });
  }
  child.stdin = new Writable({ write(chunk, encoding, callback) {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf('\n'); if (end < 0) break;
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      Promise.resolve().then(() => {
        if (!closed) return handle(JSON.parse(line));
      }).catch(error => {
        try { if (!closed) child.emit('error', error); } finally { close(); }
      });
    }
    callback();
  }, final(callback) { close(); callback(); } });
  return child;
}

export function containerSocket(options, execute) {
  assert.equal(options.path, '/run/qq-agent-linux-container.sock');
  assert.ok(options.signal instanceof AbortSignal);
  const socket = new EventEmitter();
  socket.setEncoding = () => socket; socket.setTimeout = () => socket;
  socket.destroy = error => { if (error) queueMicrotask(() => socket.emit('error', error)); };
  let request;
  socket.write = bytes => {
    if (!request) {
      assert.equal(typeof bytes, 'string'); assert.ok(bytes.endsWith('\n'));
      request = JSON.parse(bytes);
      if (request.action === 'import') return true;
    }
    const result = execute(request, request.action === 'import' ? Buffer.from(bytes) : undefined);
    queueMicrotask(() => {
      const encoded = JSON.stringify(result);
      socket.emit('data', encoded.slice(0, 7)); socket.emit('data', encoded.slice(7)); socket.emit('end');
    });
    return true;
  };
  queueMicrotask(() => socket.emit('connect'));
  return socket;
}
