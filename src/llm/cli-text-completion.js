import { randomUUID } from 'node:crypto';
import { codexCompletion } from '../codex-cli/index.js';
import { antigravityCompletion } from '../antigravity-cli/index.js';
import { runCancelled } from '../core/run-cancellation.js';

const INSTRUCTIONS = 'This is an isolated text completion, not a live chat run. '
  + 'Follow the supplied system messages and return the next assistant turn as text. '
  + 'The qq_run catalog contains only the supplied function proposals. Calling one only records a request for the caller; '
  + 'it does not execute the operation, retrieve data, send a message or finish a chat. '
  + 'After proposing the needed calls, return your assistant turn and wait for actual tool results in a later request. '
  + 'Do not repeat proposals, invent tool results or claim an operation succeeded. '
  + 'If the catalog is empty, simply return text. Never use native tools, commands or files.';

/**
 * Give a temporary completion a real, revocable MCP capability. Its entire
 * executor records proposals; it never imports the host tool executor or binds
 * to a QQ conversation. The caller executes returned OpenAI tool_calls later.
 */
export async function cliTextCompletion({ backend, config, messages, tools = null, toolChoice = 'auto',
  signal, isEnabled = () => true }, cliOptions = {}) {
  const selected = (tools || []).filter(tool => toolChoice !== 'none'
    && (!toolChoice?.function?.name || tool.function?.name === toolChoice.function.name));
  const names = new Set(selected.map(tool => tool.function?.name));
  const calls = [];
  let active = true;
  const allowed = () => active && !signal?.aborted && isEnabled() === true;
  const id = randomUUID();
  const mcpRun = {
    chatKey: `completion:${id}`, runId: id,
    allowed, channelEnabled: allowed, approvalAllowed: () => false,
    isFinished: () => false, hasUnhandledFailure: () => false,
    execute: async (name, args, callSignal) => {
      signal?.throwIfAborted();
      callSignal?.throwIfAborted();
      if (!allowed() || !names.has(name) || !args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('Completion tool proposal not authorized');
      }
      if (calls.length >= (config.maxToolCalls ?? 16)) throw new Error('Completion tool proposal limit exceeded');
      calls.push({ id: `call_${randomUUID()}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
      return { content: 'Proposal recorded for the caller. Nothing was executed. Return this assistant turn without repeating the proposal.' };
    }
  };
  // Temporary completions never inherit native or administrator approval flows.
  const cliConfig = backend === 'agy' ? { ...config, transport: 'mcp', nativeApproval: false, qqApproval: false } : config;
  try {
    const complete = backend === 'codex' ? codexCompletion : antigravityCompletion;
    const result = await complete({ config: cliConfig,
      messages: [{ role: 'system', content: INSTRUCTIONS }, ...messages], tools: selected, toolChoice,
      signal, isEnabled: allowed, mcpRun }, cliOptions);
    // Cleanup awaits after the CLI response. A revocation during that interval
    // invalidates the whole completion, including proposals collected earlier.
    signal?.throwIfAborted();
    if (!allowed()) throw runCancelled('cli-disabled');
    if ((toolChoice === 'required' || toolChoice?.function?.name) && !calls.length) {
      throw new Error('CLI omitted required completion tool proposal');
    }
    return { ...result, message: { ...result.message, ...(calls.length ? { tool_calls: calls } : {}) },
      finishReason: calls.length ? 'tool_calls' : 'stop', toolsExecutedViaMcp: false };
  } finally { active = false; }
}
