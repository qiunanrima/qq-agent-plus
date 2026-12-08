// Real tools -> SendQueue -> OneBot serialization; transport and storage stay in memory.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

// Configuration can read/write during imports: isolate it before loading application modules.
const tempRoot = path.join(os.tmpdir(), 'opencode');
fs.mkdirSync(tempRoot, { recursive: true });
const dataDir = fs.mkdtempSync(path.join(tempRoot, 'qq-send-message-transient-'));
const previousDataDir = process.env.QQ_AGENT_DATA_DIR;
process.env.QQ_AGENT_DATA_DIR = dataDir;
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { buildToolDefs, executeTool, toOpenAiTools } = await import('../src/tools/tools.js');
const { SendQueue } = await import('../src/onebot/sender.js');
const { OneBotClient } = await import('../src/onebot/onebot.js');
const { normalizeHostToolArguments, createMcpHostRun } = await import('../src/cli/mcp-run.js');
const { requestCliApproval, listCliApprovals, decideCliApproval } = await import('../src/antigravity-cli/approvals.js');

after(() => {
  if (previousDataDir === undefined) delete process.env.QQ_AGENT_DATA_DIR;
  else process.env.QQ_AGENT_DATA_DIR = previousDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected real network'); });
  const config = structuredClone(DEFAULT_CONFIG);
  config.runtime.mode = 'active';
  config.runtime.paused = false;
  config.allow.private = ['2'];
  config.allow.groups = ['1'];
  config.allowAllWhenEmpty = false;
  config.timeControl.enabled = false;
  config.humanize.enabled = false;
  config.send.typingIndicator = false;
  config.send.minGapMs = 200;
  config.send.maxGapMs = 200;
  config.send.byLengthMs = 0;
  setRuntimeConfig(config);
});

const noLabel = value => assert.doesNotMatch(JSON.stringify(value), /inner_thought|不服|着急/u);

function fixture(chatKey = 'private:2') {
  const calls = [], outbox = [], history = [], notices = [], events = [], incidents = [];
  const store = {
    beginSend(chat, runId, payload) {
      outbox.push({ chatKey: chat, runId, payload: structuredClone(payload) });
      return outbox.length - 1;
    },
    finishSend(id, result) { Object.assign(outbox[id], result); },
    hasUncertainEffects() { return false; },
    appendSelf(chat, entry) { history.push({ chatKey: chat, ...entry }); },
    findByMid() { return null; }
  };
  const onebot = new OneBotClient({
    wsUrl: 'ws://onebot.invalid', httpUrl: 'http://onebot.invalid', heartbeat: 'off'
  });
  // Never connect. Mock the transport boundary, preserving real sendText/sendRichText/sendSegments.
  onebot.call = async (action, params) => {
    calls.push({ action, params: structuredClone(params) });
    if (action === 'get_group_info') return { group_all_shut: 0 };
    if (!['send_private_msg', 'send_group_msg'].includes(action)) throw new Error(`Unexpected action: ${action}`);
    return { message_id: 100 + calls.length };
  };
  const sender = new SendQueue({
    onebot, store,
    onSent: event => notices.push(event),
    onIncident: (error, info) => incidents.push({ message: error.message, ...info })
  });
  const ctx = {
    chatKey, kind: chatKey.split(':')[0], sender, store,
    session: { id: 'synthetic-label-test', leaseId: 'synthetic-lease', sent: [], messages: [] },
    emit: (...args) => events.push(args)
  };
  return { ctx, calls, outbox, history, notices, events, incidents };
}

test('send_message schema requires the short label before messages, including OpenAI tools', () => {
  const defs = buildToolDefs();
  for (const schema of [
    defs.find(def => def.name === 'send_message').parameters,
    toOpenAiTools(defs).find(def => def.function.name === 'send_message').function.parameters
  ]) {
    assert.deepEqual(Object.keys(schema.properties).slice(0, 2), ['inner_thought', 'messages']);
    assert.ok(schema.required.includes('inner_thought'));
    assert.ok(schema.required.includes('messages'));
    assert.equal(schema.properties.inner_thought.type, 'string');
    assert.equal(schema.properties.inner_thought.maxLength, 15);
    assert.match(schema.properties.inner_thought.description, /语气|第一反应/u);
    assert.match(schema.properties.inner_thought.description, /不写推理过程/u);
  }
});

for (const chatKey of ['private:2', 'group:1']) {
  for (const args of [
    { inner_thought: '不服', messages: '收到正文' },
    { messages: '收到正文' },
    { inner_thought: '着急', messages: ['收到正文', '第二条正文'] },
    { messages: ['收到正文', '第二条正文'] }
  ]) {
    test(`${chatKey}: ${Object.hasOwn(args, 'inner_thought') ? 'labeled' : 'legacy'} ${Array.isArray(args.messages) ? 'array' : 'string'} sends only body through real OneBot serialization`, async () => {
      const f = fixture(chatKey);
      const input = structuredClone(args);
      const expected = Array.isArray(args.messages) ? args.messages : [args.messages];
      const result = await executeTool(buildToolDefs(), f.ctx, 'send_message', JSON.stringify(input));
      assert.notEqual(result.isError, true, result.content);
      const sends = f.calls.filter(call => call.action.startsWith('send_'));
      assert.equal(sends.length, expected.length);
      assert.deepEqual(sends.map(call => call.action), expected.map(() => chatKey.startsWith('private:') ? 'send_private_msg' : 'send_group_msg'));
      assert.deepEqual(sends.map(call => call.params.message), expected.map(text => [{ type: 'text', data: { text } }]));
      assert.deepEqual(f.ctx.session.sent.map(row => row.text), expected);
      assert.deepEqual(f.history.map(row => row.text), expected);
      assert.deepEqual(f.notices.map(row => row.text), expected);
      assert.deepEqual(f.outbox.map(row => row.payload.text), expected);
      assert.deepEqual(result.parsedArgs, { messages: args.messages });
      assert.equal(JSON.parse(result.content).sent, expected.length);
      assert.equal(f.incidents.length, 0);
      noLabel({ result, session: f.ctx.session, calls: f.calls, outbox: f.outbox, history: f.history, notices: f.notices, events: f.events });
      assert.deepEqual(input, args, 'normalization must not mutate the caller input');
    });
  }
}

test('recursive metadata and JSON argument strings disappear from parsedArgs', async () => {
  const f = fixture();
  const result = await executeTool(buildToolDefs(), f.ctx, 'send_message', JSON.stringify({
    inner_thought: '不服', messages: '收到正文',
    metadata: { inner_thought: '着急', nested: [{ inner_thought: '不服', keep: true }] },
    arguments: JSON.stringify({ inner_thought: '着急', messages: ['另一个正文'] })
  }));
  assert.notEqual(result.isError, true, result.content);
  assert.deepEqual(result.parsedArgs, {
    messages: '收到正文', metadata: { nested: [{ keep: true }] },
    arguments: JSON.stringify({ messages: ['另一个正文'] })
  });
  noLabel({ result, session: f.ctx.session, calls: f.calls });
});

test('MCP normalizes canonical, legacy aliases, and exact dispatcher envelopes before audit', () => {
  const variants = [
    { inner_thought: '不服', messages: ['收到正文'] },
    { inner_thought: '着急', text: '收到正文' },
    { inner_thought: '不服', content: '收到正文' },
    { inner_thought: '着急', message: '收到正文' },
    { ServerName: 'qq_run', ToolName: 'qq_send_message', Arguments: { inner_thought: '不服', messages: ['收到正文'] } },
    { ServerName: 'qq_run', ToolName: 'qq_send_message', Arguments: JSON.stringify({ inner_thought: '着急', messages: ['收到正文'] }) },
    { messages: ['收到正文'] }
  ];
  for (const args of variants) {
    const before = structuredClone(args);
    const normalized = normalizeHostToolArguments('send_message', args);
    assert.deepEqual(normalized, { messages: ['收到正文'] });
    noLabel(normalized);
    assert.deepEqual(args, before);
  }
});

test('MCP host transcript and execution keep only the body', async () => {
  const f = fixture();
  const transcript = { messages: [], auditMessages: f.ctx.session.messages, toolResults: [], imageUserMessages: [] };
  const host = createMcpHostRun({
    chatKey: f.ctx.chatKey, runId: f.ctx.session.id,
    signal: new AbortController().signal, allowed: () => true, transcript,
    execute: async (call, signal) => {
      noLabel(call);
      const result = await executeTool(buildToolDefs(), { ...f.ctx, signal }, call.function.name, call.function.arguments);
      transcript.toolResults.push({ role: 'tool', tool_call_id: call.id, content: result.content });
      return result;
    }
  });
  const result = await host.execute('send_message', { inner_thought: '不服', text: '收到正文' }, new AbortController().signal);
  assert.notEqual(result.isError, true, result.content);
  assert.deepEqual(result.parsedArgs, { messages: ['收到正文'] });
  assert.deepEqual(JSON.parse(transcript.auditMessages[0].tool_calls[0].function.arguments), { messages: ['收到正文'] });
  assert.equal(f.history[0].text, '收到正文');
  noLabel({ transcript, result, session: f.ctx.session, calls: f.calls, history: f.history, notices: f.notices });
});

test('invalid send_message JSON does not echo transient labels into tool results', async () => {
  const f = fixture();
  const result = await executeTool(buildToolDefs(), f.ctx, 'send_message', '{"inner_thought":"着急","messages":["收到正文"],}');
  assert.equal(result.isError, true);
  assert.equal(result.errorCode, 'INVALID_TOOL_ARGUMENTS');
  assert.equal(result.noEffect, true);
  assert.equal(f.calls.length, 0);
  noLabel(result);
});

test('ordinary message text can mention the field name without being mistaken for metadata', async () => {
  const { ctx, calls } = fixture();
  const text = 'inner_thought 是字段名，正文仍正常显示';
  const result = await executeTool(buildToolDefs(), ctx, 'send_message', JSON.stringify({ inner_thought: '着急', messages: text }));
  assert.notEqual(result.isError, true);
  assert.equal(result.parsedArgs.messages, text);
  assert.equal(calls[0].params.message[0].data.text, text);
});

test('field examples in message bodies are preserved while escaped metadata keys are removed', async () => {
  const { stripTransientToolLabels } = await import('../src/tools/transient-label.js');
  const text = '字段示例："inner_thought":"着急"';
  const input = { messages: [text, '{"inner_thought":"正文示范"}'] };
  assert.equal(stripTransientToolLabels(input), input);
  const escaped = '{"inner\\u005fthought":"不服","messages":["正文"]}';
  assert.deepEqual(JSON.parse(stripTransientToolLabels(escaped)), { messages: ['正文'] });
  const response = { content: text, tool_calls: [{ function: { name: 'send_message', arguments: escaped } }] };
  assert.equal(stripTransientToolLabels(response).content, text);
  noLabel(stripTransientToolLabels(response).tool_calls);
});

test('QQ approval previews and notifications omit the label before it can be sent publicly', async () => {
  const notifications = [];
  const approved = requestCliApproval({ category: 'qq', chatKey: 'private:2', runId: 'synthetic',
    tool: 'send_message', args: { inner_thought: '着急', messages: ['收到正文'] },
    notify: id => { notifications.push(listCliApprovals()); decideCliApproval(id, true); } });
  noLabel(listCliApprovals());
  assert.deepEqual(JSON.parse(listCliApprovals()[0].preview), { messages: ['收到正文'] });
  assert.equal(await approved, true);
  assert.equal(notifications.length, 1);
  noLabel(notifications);
});
