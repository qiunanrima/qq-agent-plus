// Local ACP peer: records effects only after the client selects allow_once.
import readline from 'node:readline';
import { McpStdioClient } from '../../src/mcp/client.js';
import { setTimeout as delay } from 'node:timers/promises';
const mode = process.argv[2];
if (process.env.ACP_TEST_STARTUP_DELAY_MS) await delay(Number(process.env.ACP_TEST_STARTUP_DELAY_MS));
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
let promptId, mcp, sessionId = 'session', sessionCount = 0;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (!message.method) {
    if (mode === 'hang') continue;
    const allowed = message.result?.outcome?.optionId === 'once';
    if ((allowed || mode === 'mcp-only') && mcp) {
      const result = await mcp.callTool('qq_probe', {});
      if (result.isError || result.content?.[0]?.text !== 'host-probe-ok') process.exit(4);
    }
    if (mode === 'pool-cancel') continue;
    send({ method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: mode === 'mcp-only' ? 'native-denied-mcp-ok' : allowed ? 'effect-confirmed' : 'effect-blocked' }
    } } });
    send({ id: promptId, result: { stopReason: 'end_turn' } });
    continue;
  }
  const { method, id } = message;
  if (method === 'initialize') send({ id, result: { protocolVersion: 1,
    ...(mode === 'prompt-image' ? { agentCapabilities: { promptCapabilities: { image: true } } } : {}),
    ...(process.env.ACP_CLOSE_TEST ? { agentCapabilities: { sessionCapabilities: { close: {} } } } : {}) } });
  else if (method === 'session/close') {
    if (process.env.ACP_CLOSE_TEST === 'hang') continue;
    if (process.env.ACP_CLOSE_TEST === 'fail') { send({ id, error: { code: -32603, message: 'close failed' } }); continue; }
    await mcp?.stop(); mcp = null;
    send({ id, result: {} });
  }
  else if (method === 'session/new') {
    if (mode === 'pool-probe' || mode === 'pool-cancel') sessionId = `session-${++sessionCount}`;
    const server = message.params?.mcpServers?.[0];
    if (message.params?.mcpServers?.length !== 1 || server?.name !== 'qq_run' || !server.command || !Array.isArray(server.env)) process.exit(3);
    if (['mcp-probe', 'pool-probe', 'pool-cancel', 'mcp-only', 'send-then-hang'].includes(mode)) {
      mcp = new McpStdioClient({ id: server.name, command: server.command, args: server.args,
        env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])), timeoutMs: 15000,
        log: { info() {}, warn() {}, error() {} } });
      await mcp.start();
      const expectedTool = mode === 'send-then-hang' ? 'qq_send_message' : 'qq_probe';
      if (!mcp.tools.some(tool => tool.name === expectedTool)) process.exit(5);
    }
    send({ id, result: { sessionId,
    modes: { availableModes: [{ id: 'default' }] },
    models: { currentModelId: 'fake-model', availableModels: [{ modelId: 'fake-model' }] },
    configOptions: [{ id: 'thought_level', options: [{ value: 'low' }] }] } });
  }
  else if (method === 'session/cancel') send({ id: promptId, result: { stopReason: 'cancelled' } });
  else if (method === 'session/prompt') {
    promptId = id;
    if (mode === 'send-then-hang') {
      await mcp.callTool('qq_send_message', { messages: ['offline reply'] });
      process.stderr.write('ACP_TEST_SEND_CONFIRMED\n');
      continue;
    }
    if (mode === 'prompt-image') {
      const image = message.params.prompt.find(part => part.type === 'image');
      if (image?.mimeType !== 'image/png' || image.data !== 'YQ==') process.exit(6);
      send({ method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'image-confirmed' }
      } } });
      send({ id, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (mode === 'executor-empty') {
      send({ id, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (mode === 'executor-error' || mode === 'invalid-output') {
      send({ method: 'session/update', params: { sessionId: 'session', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: mode === 'invalid-output'
          ? '\n⚠ Model produced invalid output.\nUnsent draft' : '⚠ Agent execution terminated due to error.' }
      } } });
      send({ id, result: { stopReason: 'end_turn' } });
      continue;
    }
    send({ id: 900, method: 'session/request_permission', params: { sessionId,
      toolCall: mode === 'mcp-only' ? { toolCallId: 'tool-1', name: 'read_file', kind: 'read', rawInput: { Path: '/not-authorized' } }
        : { toolCallId: 'tool-1', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'echo offline-probe' } },
      options: [{ kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'once' },
        ...(mode === 'mcp-only' ? [{ kind: 'reject_once', optionId: 'deny' }] : [])] } });
  } else send({ id, result: {} });
}
