import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';

// Run the real Orchestrator, MemoryV2, tool executor and API serializer/parser.
// Only HTTP, CLI transports and linux-container's net connection are replaced.
// In particular, containerRequest and linux_shell.execute remain real code.
const tempBase = process.platform === 'win32' && process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir();
fs.mkdirSync(tempBase, { recursive: true });
const root = fs.mkdtempSync(path.join(tempBase, 'qq-memory-linux-shell-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const transportKey = 'qq-test-memory-linux-shell';
const containerUrl = new URL('../src/tools/linux-container.js', import.meta.url).href;
const cliModules = new Map([
  [new URL('../src/antigravity-cli/index.js', import.meta.url).href, 'antigravityCompletion'],
  [new URL('../src/codex-cli/index.js', import.meta.url).href, 'codexCompletion']
]);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'node:net' && context.parentURL === containerUrl) {
      const source = `export default { createConnection(options) {
        return globalThis[Symbol.for('${transportKey}')].connect(options);
      } };`;
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    const resolved = nextResolve(specifier, context);
    const exported = cliModules.get(resolved.url);
    if (!exported) return resolved;
    const source = `export async function ${exported}() {
      throw new Error('UNEXPECTED_CLI_TRANSPORT');
    }`;
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  }
});
let MemoryV2, Orchestrator, ChatStore, SessionRegistry, DEFAULT_CONFIG, setRuntimeConfig;
try {
  ({ MemoryV2 } = await import('../src/memory-v2/index.js'));
  ({ Orchestrator } = await import('../src/core/orchestrator.js'));
  ({ ChatStore } = await import('../src/core/store.js'));
  ({ SessionRegistry } = await import('../src/core/sessions.js'));
  ({ DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js'));
} finally { hooks.deregister(); }

const owner = '10001';
const identity = { botId: '88888', kind: 'private', peerId: owner, actorId: owner };
const command = 'printf SYNTHETIC_CONTAINER_OUTPUT';
const output = 'SYNTHETIC_CONTAINER_OUTPUT';
const names = body => (body.tools || []).map(tool => tool.function.name);
let serial = 0;
const call = (name, args = {}) => ({ id: `synthetic-${++serial}`, type: 'function',
  function: { name, arguments: JSON.stringify(args) } });
const finishCalls = () => [call('send_message', { messages: ['合成容器检查完成'] }),
  call('finish', { summary: 'Synthetic container check complete' })];

function fixture(t, { memoryEnabled = true, automaticEnabled = false, scheduler = false,
  containerEnabled = true, peerId = owner, evolution = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(root, 'case-'));
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime.mode = 'active'; cfg.runtime.paused = false;
  cfg.allow.private = [peerId];
  cfg.admin.ownerUin = owner;
  cfg.linuxContainer = { enabled: containerEnabled, allowGroup: false };
  cfg.codexCli.enabled = false; cfg.antigravityCli.enabled = false;
  cfg.modelFallback = { enabled: false, graduated: false, order: ['api', 'agy', 'codex'] };
  Object.assign(cfg.api, { provider: '', baseUrl: 'https://synthetic.invalid/v1',
    apiKey: 'synthetic-key', model: 'synthetic-api', thinking: 'off',
    extraBody: { store: true, prompt_cache_key: 'must-be-removed-when-private' } });
  cfg.api.fallback = { enabled: false };
  cfg.memoryV2 = { enabled: memoryEnabled, graduated: false,
    retrieval: { automaticEnabled, vectorsEnabled: false }, evolution: { enabled: evolution, maxContextChars: 800 } };
  cfg.toolSchedulerPilot = { enabled: scheduler, maxParallelReads: 4 };
  for (const key of ['sticker', 'pacing', 'humanize', 'proactive', 'plugins', 'groupGame']) cfg[key].enabled = false;
  cfg.conversation.replyGuardEnabled = false;
  cfg.conversation.mode = 'lifecycle';
  cfg.send.typingIndicator = false;
  setRuntimeConfig(cfg);

  const chatKey = `private:${peerId}`;
  const actor = { ...identity, peerId, actorId: peerId };
  const http = [], sockets = [], requests = [], sent = [];
  let responder = () => finishCalls();
  const socketResponse = { code: 0, output };
  globalThis[Symbol.for(transportKey)] = { connect(options) {
    assert.equal(options.path, '/run/qq-agent-linux-container.sock');
    assert.ok(options.signal instanceof AbortSignal);
    const socket = new EventEmitter();
    socket.setEncoding = encoding => { assert.equal(encoding, 'utf8'); return socket; };
    socket.setTimeout = ms => { assert.equal(ms, 45000); return socket; };
    socket.destroy = error => { if (error) queueMicrotask(() => socket.emit('error', error)); };
    socket.write = bytes => {
      assert.equal(typeof bytes, 'string');
      assert.ok(bytes.endsWith('\n'));
      requests.push(JSON.parse(bytes));
      queueMicrotask(() => {
        const json = JSON.stringify(socketResponse);
        // Exercise the actual containerRequest chunk assembly and JSON parser.
        socket.emit('data', json.slice(0, 8));
        socket.emit('data', json.slice(8));
        socket.emit('end');
      });
      return true;
    };
    sockets.push(socket);
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  } };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://synthetic.invalid/v1/chat/completions');
    assert.equal(options.method, 'POST');
    const body = JSON.parse(options.body);
    http.push(body);
    const toolCalls = await responder(body, http.length);
    return Response.json({ model: 'synthetic-api', choices: [{ finish_reason: 'tool_calls',
      message: { role: 'assistant', content: null, tool_calls: toolCalls } }],
    usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 } });
  });
  const sender = { async sendTextBatch(key, parts, options = {}) {
    options.beforeSend?.();
    sent.push({ chatKey: key, parts });
    return { sent: parts.map(text => ({ text, at: Date.now(), messageId: `OUT-${++serial}` })), failed: [] };
  } };
  let now = Date.now();
  const administrator = Object.freeze({ session: 'synthetic-administrator' });
  const memory = new MemoryV2({ dataDir, config: () => cfg, sender, now: () => now,
    authorizeConsole: request => request === administrator ? 'synthetic-administrator' : null });
  memory.sync();
  const store = new ChatStore(0, { dataDir: path.join(dataDir, 'chat') });
  const sessions = new SessionRegistry();
  const runner = new Orchestrator({ store, sessions, memoryV2: memory, sender, stickers: {},
    onebot: { selfId: identity.botId, selfNickname: 'Synthetic bot' } });
  t.after(async () => {
    await runner.abortAll(); memory.stop(); await memory.drain();
    await sessions.drain(); memory.close(); store.close();
    delete globalThis[Symbol.for(transportKey)];
    setRuntimeConfig(structuredClone(DEFAULT_CONFIG));
  });
  const wake = async (text = '请在容器执行合成检查') => {
    const previous = new Set(sessions.index.map(entry => entry.id));
    const platformId = `IN-${++serial}`;
    const ingress = await memory.handleIngress({ ...actor, platformId, content: text, occurredAt: now });
    assert.notEqual(ingress?.handled, true);
    store.appendIncoming(chatKey, { mid: platformId, ts: now, text, senderId: peerId, senderName: '秋楠' });
    await runner.wake(chatKey);
    const completed = sessions.index.filter(entry => !previous.has(entry.id));
    assert.equal(completed.length, 1);
    return sessions.get(completed[0].id);
  };
  const seed = () => {
    const ctx = memory.context(actor);
    const source = memory.store.recordEvent(ctx, { platformId: `SEED-${++serial}`,
      content: '星河灯塔是在雨夜一起修好的蓝色灯 PRIVATE_SYNTHETIC_MEMORY', occurredAt: now });
    return memory.store.reviseMemory(ctx, { sourceId: source.event_id,
      content: '星河灯塔是在雨夜一起修好的蓝色灯 PRIVATE_SYNTHETIC_MEMORY' });
  };
  const seedGrowth = async () => {
    const ctx = memory.context(actor);
    const operate = (action, input) => memory.evolution.operate(administrator, ctx, action, input);
    const baseline = operate('defineBaseline', { name: 'synthetic-baseline',
      text: 'Administrator owned core.', tendencies: { patience: 0 } });
    let growth;
    for (let i = 0; i < 3; i++) {
      if (i) now += 7 * 86400000;
      const platformId = `GROWTH-${++serial}`;
      await memory.handleIngress({ ...actor, platformId,
        content: 'Independent synthetic drawing practice.', occurredAt: now });
      const source = memory.store.db.prepare('SELECT event_id FROM raw_events WHERE platform_id=?').get(platformId);
      growth = operate('recordGrowth', { ...(growth ? { familyId: growth.familyId }
        : { name: 'drawing', domain: 'knowledge', baselineId: baseline.id }),
      behavior: 'PRIVATE_SYNTHETIC_MEMORY: compare large shapes before detail.',
      source: { type: 'event', id: source.event_id }, expectedVersion: growth?.version || 0 });
    }
    assert.equal(growth.status, 'active');
  };
  return { cfg, memory, store, http, sockets, requests, sent, wake, seed, seedGrowth,
    containerOutput: text => { socketResponse.output = text; },
    advance: ms => { now += ms; },
    respond: handler => { responder = handler; },
    apply: () => setRuntimeConfig(cfg) };
}

test('sensitive memory still permits discovered summarize_mail without permitting external tools', async t => {
  const f = fixture(t);
  f.seed();
  const summary = t.mock.method(f.memory, 'summarizeMail', async turn => {
    assert.equal(turn.sensitive, true);
    return { readOnly: true, items: [{ id: 'synthetic-mail', summary: 'fixture only' }] };
  });
  f.respond((_body, round) => round === 1 ? [call('recall_memory', { query: '星河灯塔' })]
    : round === 2 ? [call('discover_tools', { group: 'office' })]
      : round === 3 ? [call('discover_tools', { tool: 'summarize_mail', args: {} })] : finishCalls());
  const session = await f.wake('星河灯塔，整理我的邮件');
  assertCompleted(f, session, 4);
  assert.equal(session.privateContext, true);
  assert.equal(summary.mock.callCount(), 1);
  assert.match(toolResults(f.http[3], 'discover_tools').at(-1).content, /synthetic-mail/);
  assert.equal(f.sockets.length, 0);
});

test('API strips the transient send label from raw response, audit, provider history and sender', async t => {
  const f = fixture(t, { memoryEnabled: false });
  f.respond(() => [call('send_message', { inner_thought: '有点不服', messages: ['合成容器检查完成'] }),
    call('finish', { summary: 'synthetic finish' })]);
  const session = await f.wake('合成发泄输入：这事真气人');
  assertCompleted(f, session, 1);
  assert.doesNotMatch(JSON.stringify(session.messages), /inner_thought|有点不服/);
  assert.doesNotMatch(JSON.stringify(f.sent), /inner_thought|有点不服/);
  assert.doesNotMatch(JSON.stringify(f.store.getThreadTurns(session.threadId)), /inner_thought|有点不服/);
});

test('history exclusion skips lifecycle reuse without deleting archived messages or the previous transcript', async t => {
  const f = fixture(t, { memoryEnabled: false });
  const first = await f.wake('SYNTHETIC_EXCLUDED_BATCH');
  assert.equal(first.error, null);
  const thread = f.store.getConversationThread('private:' + owner);
  const originalTranscript = f.store.getThreadTurns(thread.threadId);
  assert.match(JSON.stringify(originalTranscript), /SYNTHETIC_EXCLUDED_BATCH/);
  const archived = f.store.recent('private:' + owner, { limit: 100, scope: 'chat' });
  const old = archived.find(entry => entry.text === 'SYNTHETIC_EXCLUDED_BATCH');
  f.cfg.conversation.promptHistoryExclusion = { enabled: true, chatKey: 'private:' + owner,
    ranges: [{ from: old.ts - 1000, to: old.ts + 1000 }] };
  f.apply();
  f.advance(60000);
  const second = await f.wake('合成追问：刚才没说清的部分呢？');
  assert.equal(second.error, null);
  assert.equal(second.lifecycleContinuation, false);
  assert.equal(second.promptLayout, 'stable-prefix-v2');
  assert.doesNotMatch(JSON.stringify(f.http.at(-1).messages), /SYNTHETIC_EXCLUDED_BATCH/);
  assert.match(JSON.stringify(f.http.at(-1).messages), /秋楠/);
  assert.ok(f.store.recent('private:' + owner, { limit: 100, scope: 'chat' }).some(entry => entry.id === old.id));
  assert.deepEqual(f.store.getThreadTurns(thread.threadId).slice(0, originalTranscript.length), originalTranscript);
});

function toolResults(body, name) {
  return body.messages.filter(message => message.role === 'tool' && message.name === name);
}
function assertCompleted(f, session, rounds) {
  assert.equal(session.error, null);
  assert.equal(session.model, 'synthetic-api');
  assert.equal(session.rounds, rounds);
  assert.equal(f.http.length, rounds);
  assert.equal(globalThis.fetch.mock.callCount(), rounds);
  assert.deepEqual(f.sent.map(item => item.parts), [['合成容器检查完成']]);
  assert.ok(f.http.every(body => body.stream === false && body.tool_choice === 'auto'));
}

const residentLinuxCases = [
  { name: 'linux_find_workspace_files', args: { directory: '/workspace/fixture', keywords: ['notes'] },
    output: '1790000000\t13\t/workspace/fixture/notes.txt\0', result: { paths: ['/workspace/fixture/notes.txt'] } },
  { name: 'linux_read_workspace_material', args: { directory: '/workspace/fixture', file: '/workspace/fixture/notes.txt' },
    output: 'FAKE material', result: { excerpt: 'FAKE material' } }
];

for (const item of residentLinuxCases) {
  for (const memoryEnabled of [false, true]) {
    test(`resident ${item.name} executes directly through the real API and executor with memory=${memoryEnabled}`, async t => {
      const f = fixture(t, { memoryEnabled, scheduler: true });
      f.containerOutput(item.output);
      f.respond((_body, round) => round === 1 ? [call(item.name, item.args)] : finishCalls());
      const session = await f.wake('请查阅 /workspace/fixture 中的 notes 资料');
      assertCompleted(f, session, 2);
      assert.deepEqual(names(f.http[0]).filter(name => name.startsWith('linux_')).sort(),
        ['linux_find_workspace_files', 'linux_read_workspace_material']);
      assert.equal(f.requests.length, 1);
      assert.equal(f.requests[0].action, 'exec');
      assert.match(f.requests[0].command, /\/workspace\/fixture/);
      const result = JSON.parse(toolResults(f.http[1], item.name)[0].content);
      for (const [key, expected] of Object.entries(item.result)) assert.deepEqual(result[key], expected);
    });
  }

  test(`resident ${item.name} rejects a directory absent from the current request`, async t => {
    const f = fixture(t, { memoryEnabled: false });
    f.respond((_body, round) => round === 1 ? [call(item.name, { ...item.args, directory: '/workspace/other' })] : finishCalls());
    const session = await f.wake('请查阅 /workspace/fixture 中的 notes 资料');
    assertCompleted(f, session, 2);
    assert.match(toolResults(f.http[1], item.name)[0].content, /本轮明确/);
    assert.equal(f.sockets.length, 0);
  });

  test(`resident ${item.name} rechecks container permission after mounting`, async t => {
    const f = fixture(t, { memoryEnabled: false });
    f.respond((_body, round) => {
      if (round !== 1) return finishCalls();
      f.cfg.linuxContainer.enabled = false; f.apply();
      return [call(item.name, item.args)];
    });
    const session = await f.wake('请查阅 /workspace/fixture 中的 notes 资料');
    assertCompleted(f, session, 2);
    assert.ok(names(f.http[0]).includes(item.name));
    assert.equal(toolResults(f.http[1], item.name)[0].content, '容器访问已关闭');
    assert.equal(f.sockets.length, 0);
  });

  test(`resident ${item.name} cannot export sensitive recalled memory`, async t => {
    const f = fixture(t);
    f.seed();
    f.respond((_body, round) => round === 1 ? [call('recall_memory', { query: '星河灯塔' })]
      : round === 2 ? [call(item.name, item.args)] : finishCalls());
    const session = await f.wake('星河灯塔，请查阅 /workspace/fixture 中的 notes 资料');
    assertCompleted(f, session, 3);
    assert.equal(session.privateContext, true);
    assert.match(toolResults(f.http[1], 'recall_memory')[0].content, /PRIVATE_SYNTHETIC_MEMORY/);
    assert.equal(toolResults(f.http[2], item.name)[0].content, '错误：PRIVATE_TOOL_DENIED');
    assert.deepEqual(f.requests, []);
    assert.equal(f.sockets.length, 0);
  });
}

for (const options of [
  { memoryEnabled: false, scheduler: false },
  { memoryEnabled: true, scheduler: false },
  { memoryEnabled: true, scheduler: true }
]) {
  test(`API discovers linux_shell and executes with memory=${options.memoryEnabled}, scheduler=${options.scheduler}`, async t => {
    const f = fixture(t, options);
    const shellCall = call('discover_tools', { tool: 'linux_shell', args: { command } });
    f.respond((_body, round) => round === 1 ? [call('discover_tools', { group: 'linux' })]
      : round === 2 ? [shellCall] : finishCalls());
    const session = await f.wake();
    assertCompleted(f, session, 3);
    assert.ok(f.http.every(body => !names(body).includes('linux_shell')));
    const shell = JSON.parse(toolResults(f.http[1], 'discover_tools')[0].content).tools.find(tool => tool.name === 'linux_shell');
    assert.deepEqual(shell.parameters.required, ['command']);
    assert.equal(shell.parameters.properties.command.type, 'string');
    assert.equal(names(f.http[0]).includes('recall_memory'), options.memoryEnabled);
    assert.deepEqual(f.requests, [{ action: 'exec', command }]);
    assert.equal(f.sockets.length, 1);
    const result = toolResults(f.http[2], 'discover_tools').find(row => row.tool_call_id === shellCall.id);
    assert.deepEqual(result, { role: 'tool', tool_call_id: shellCall.id,
      name: 'discover_tools', content: `退出码 0\n${output}` });
    assert.equal(session.messages.find(message => message.toolCall?.resolvedTool === 'linux_shell').toolCall.isError, false);
    assert.notEqual(session.privateContext, true);
  });
}

test('discovery of another category cannot authorize linux_shell execution', async t => {
  const f = fixture(t);
  f.respond((_body, round) => round === 1 ? [call('discover_tools', { group: 'lookup' })]
    : round === 2 ? [call('discover_tools', { tool: 'linux_shell', args: { command } })] : finishCalls());
  const session = await f.wake();
  assertCompleted(f, session, 3);
  assert.ok(f.http.every(body => !names(body).includes('linux_shell')));
  assert.ok(names(f.http[0]).includes('discover_tools'));
  const discovered = JSON.parse(toolResults(f.http[1], 'discover_tools')[0].content);
  assert.ok(discovered.tools.some(tool => tool.name === 'get_user_info'));
  assert.ok(!discovered.tools.some(tool => tool.name === 'linux_shell'));
  assert.deepEqual(f.requests, []);
  assert.match(toolResults(f.http[2], 'discover_tools').at(-1).content, /工具未查询/);
});

for (const options of [{ containerEnabled: false }, { peerId: '10002' }]) {
  test(`API omits linux_shell when ${options.containerEnabled === false ? 'container is disabled' : 'sender is not the administrator'}`, async t => {
    const f = fixture(t, options);
    f.respond((_body, round) => round === 1 ? [call('discover_tools', { group: 'linux' })] : finishCalls());
    const session = await f.wake();
    assertCompleted(f, session, 2);
    assert.ok(names(f.http[0]).every(name => !name.startsWith('linux_')));
    assert.deepEqual(JSON.parse(toolResults(f.http[1], 'discover_tools')[0].content).tools, []);
    assert.deepEqual(f.requests, []);
    assert.equal(f.sockets.length, 0);
  });
}

test('a container disabled after discovery is rejected without opening a socket', async t => {
  const f = fixture(t);
  f.respond((_body, round) => {
    if (round === 1) return [call('discover_tools', { group: 'linux' })];
    if (round === 2) {
      f.cfg.linuxContainer.enabled = false; f.apply();
      return [call('discover_tools', { tool: 'linux_shell', args: { command } })];
    }
    return finishCalls();
  });
  const session = await f.wake();
  assertCompleted(f, session, 3);
  assert.ok(!names(f.http[0]).includes('linux_shell'));
  assert.equal(toolResults(f.http[2], 'discover_tools').at(-1).content, '容器访问已关闭');
  assert.equal(session.messages.find(message => message.toolCall?.resolvedTool === 'linux_shell').toolCall.isError, true);
  assert.equal(f.sockets.length, 0);
});

for (const sensitiveSource of ['automatic association', 'recall_memory', 'mature growth']) {
  test(`discovered linux_shell remains denied by MemoryV2 after ${sensitiveSource}`, async t => {
    const automaticEnabled = sensitiveSource === 'automatic association';
    const evolution = sensitiveSource === 'mature growth';
    const f = fixture(t, { automaticEnabled, evolution });
    if (evolution) await f.seedGrowth();
    else f.seed();
    const discoveryRound = sensitiveSource === 'recall_memory' ? 2 : 1;
    const shellRound = discoveryRound + 1;
    const shellCall = call('discover_tools', { tool: 'linux_shell', args: { command } });
    f.respond((_body, round) => round < discoveryRound ? [call('recall_memory', { query: '星河灯塔' })]
      : round === discoveryRound ? [call('discover_tools', { group: 'linux' })]
        : round === shellRound ? [shellCall] : finishCalls());
    // Keep optional-memory cases conversational so a separately owned operation
    // isolation policy cannot intentionally skip their sensitive context.
    const session = await f.wake(automaticEnabled ? '星河灯塔'
      : evolution ? '请继续普通合成聊天' : '星河灯塔，请在容器执行合成检查');
    assertCompleted(f, session, shellRound + 1);
    assert.equal(session.privateContext, true);
    assert.ok(f.http.every(body => !names(body).includes('linux_shell')));
    if (automaticEnabled || evolution) assert.match(JSON.stringify(f.http[0].messages), /PRIVATE_SYNTHETIC_MEMORY/);
    else assert.match(toolResults(f.http[1], 'recall_memory')[0].content, /PRIVATE_SYNTHETIC_MEMORY/);
    assert.deepEqual(toolResults(f.http[shellRound], 'discover_tools').find(row => row.tool_call_id === shellCall.id), {
      role: 'tool', tool_call_id: shellCall.id, name: 'discover_tools', content: '错误：PRIVATE_TOOL_DENIED'
    });
    assert.equal(f.sockets.length, 0);
    assert.deepEqual(f.requests, []);
    assert.ok(f.http.slice(shellRound - 1).every(body => body.store === false && !('prompt_cache_key' in body)));
  });
}
