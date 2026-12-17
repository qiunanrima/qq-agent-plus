import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createAcpPermissionHandler } from '../src/antigravity-cli/acp-permissions.js';
import { nativeHookDecision } from '../src/antigravity-cli/native-ask-hook.js';
import { acpCompletion } from '../src/antigravity-cli/acp-completion.js';
import { listCliApprovals, decideCliApproval } from '../src/antigravity-cli/approvals.js';
import fs from 'node:fs/promises';
import { isIntentionalCancellation } from '../src/core/run-cancellation.js';
import { verifyNativeHooks } from '../src/antigravity-cli/verify-native-hooks.js';
import { antigravityCompletion, antigravityStatus, closeAntigravityProcesses } from '../src/antigravity-cli/index.js';
import { controlledAcpDeadline, waitForAcpState } from './fixtures/acp-lifecycle.mjs';

const run = { chatKey: 'private:1', runId: 'test', allowed: () => true, approvalAllowed: () => true };

test('ACP timeout finalizes only a host-confirmed send and never repeats delivery', async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-finish-timeout-'));
  t.after(async () => { await closeAntigravityProcesses(); await fs.rm(workspace, { recursive: true, force: true }); });
  for (const confirmed of [true, false]) {
    const deadline = controlledAcpDeadline(t);
    const sent = Promise.withResolvers();
    let sends = 0, timeoutChecks = 0;
    const pending = antigravityCompletion({
      config: { enabled: true, nativeApproval: true, workspace, timeoutMs: deadline.timeoutMs },
      messages: [{ role: 'user', content: 'offline prompt' }],
      tools: [{ function: { name: 'send_message', parameters: { type: 'object' } } }],
      mcpRun: { ...run, approvalAllowed: category => category === 'native',
        execute: async () => { sends++; return { content: 'sent' }; },
        canFinalizeDeliveredReply: () => { timeoutChecks++; return confirmed && sends === 1; } }
    }, {
      verifyNative: async () => {},
      spawnProcess: (_exe, _args, opts) => {
        deadline.captureHostDeadline();
        const child = spawn(process.execPath,
          [fileURLToPath(new URL('./fixtures/antigravity-acp.mjs', import.meta.url)), 'send-then-hang'], opts);
        let diagnostics = '';
        child.stderr.on('data', chunk => {
          diagnostics += chunk;
          if (diagnostics.includes('ACP_TEST_SEND_CONFIRMED\n')) sent.resolve();
        });
        return child;
      }
    });
    const rejection = confirmed ? undefined : assert.rejects(pending, /timed out .*phase=session\/prompt; hostCalls=1; pendingPermissions=0/);
    await waitForAcpState(sent.promise, pending);
    assert.equal(sends, 1);
    deadline.expire();
    assert.equal(timeoutChecks, 1, 'the host timeout must check delivery immediately');
    if (confirmed) assert.equal((await pending).raw.status, 'HOST_FINALIZED_AFTER_TIMEOUT');
    else await rejection;
    assert.equal(sends, 1);
    assert.equal(antigravityStatus().active, 0);
  }
});

test('ACP attaches preloaded images in the first prompt without native file calls', async () => {
  let loads = 0;
  const result = await acpCompletion({ config: { executable: process.execPath, agent: 'qq-mcp', effort: 'low', timeoutMs: 3000, maxToolCalls: 8 },
    invocation: { workspace: os.tmpdir(), acpMcpServers: fakeServers, mcpReady: () => true, calls: () => 0,
      finished: () => false, policyChanged: () => false,
      promptImages: async () => { loads++; return [{ type: 'image', mimeType: 'image/png', data: 'YQ==' }]; } },
    prompt: 'offline', mcpRun: run, isEnabled: () => true,
    spawnProcess: (_exe, _args, opts) => spawn(process.execPath, [fileURLToPath(new URL('./fixtures/antigravity-acp.mjs', import.meta.url)), 'prompt-image'], opts)
  }, { verify: async () => {} });
  assert.equal(result.message.content, 'image-confirmed'); assert.equal(loads, 1);
  assert.deepEqual(listCliApprovals(), []);
});

test('official default agent uses restricted ACP and the host MCP without a custom profile', async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-default-'));
  t.after(async () => { await closeAntigravityProcesses(); await fs.rm(workspace, { recursive: true, force: true }); });
  let executed = 0;
  const result = await antigravityCompletion({
    config: { enabled: true, agent: '', workspace, timeoutMs: 5000 },
    messages: [{ role: 'user', content: 'hello' }],
    tools: [{ function: { name: 'probe', parameters: { type: 'object' } } }],
    mcpRun: { ...run, approvalAllowed: () => false,
      execute: async () => { executed++; return { content: 'host-probe-ok' }; } }
  }, {
    verifyNative: async (_config, invocation) => {
      assert.ok(invocation.hookCommand);
      await assert.rejects(fs.stat(path.join(invocation.workspace, '.agents', 'agents')), { code: 'ENOENT' });
    },
    spawnProcess: (_exe, args, opts) => {
      assert.equal(args[0], 'acp');
      assert.ok(!args.includes('--agent'));
      return spawn(process.execPath, [fileURLToPath(new URL('./fixtures/antigravity-acp.mjs', import.meta.url)), 'mcp-only'], opts);
    }
  });
  assert.equal(executed, 1);
  assert.equal(result.message.content, 'native-denied-mcp-ok');
});

test('MCP-only ACP allows its run-scoped MCP request while cancelling native reads', async () => {
  const permit = createAcpPermissionHandler({ sessionId: () => 'session', mcpRun: { ...run, approvalAllowed: () => false },
    workspace: os.tmpdir(), signal: new AbortController().signal, isEnabled: () => true, maxCalls: 8 });
  const options = [{ kind: 'allow_once', optionId: 'once' }];
  const native = await permit({ sessionId: 'session', options, toolCall: { toolCallId: 'native', name: 'read_file', rawInput: { Path: '/forbidden' } } });
  assert.equal(native.outcome.outcome, 'cancelled');
  const rejected = await permit({ sessionId: 'session', options: [...options, { kind: 'reject_once', optionId: 'deny' }],
    toolCall: { toolCallId: 'native-reject', name: 'read_file', rawInput: { Path: '/forbidden' } } });
  assert.equal(rejected.outcome.optionId, 'deny', 'an explicit tool rejection must not be reported as cancellation of the conversation');
  const mcp = await permit({ sessionId: 'session', options, toolCall: { toolCallId: 'mcp', name: 'call_mcp_tool', rawInput: { ServerName: 'qq_run' } } });
  assert.equal(mcp.outcome.optionId, 'once');
  assert.equal(listCliApprovals().length, 0);
});

test('WeChat adapter uses ACP with native permission disabled and can continue after a denied file read', async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'wechat-acp-'));
  t.after(async () => { await closeAntigravityProcesses(); await fs.rm(workspace, { recursive: true, force: true }); });
  let executed = 0, verified = false;
  const result = await antigravityCompletion({ config: { enabled: true, nativeApproval: true, workspace, timeoutMs: 5000 },
    messages: [{ role: 'user', content: 'hello' }], tools: [{ function: { name: 'probe', parameters: { type: 'object' } } }],
    mcpRun: { ...run, platform: 'wechat', approvalAllowed: () => false,
      execute: async () => { executed++; return { content: 'host-probe-ok' }; } }
  }, { verifyNative: async (config, invocation) => {
    assert.equal(config.nativeApproval, false); assert.equal(config.qqApproval, false);
    assert.ok(invocation.hookCommand); verified = true;
  }, spawnProcess: (_exe, args, opts) => {
    assert.equal(args[0], 'acp');
    return spawn(process.execPath, [fileURLToPath(new URL('./fixtures/antigravity-acp.mjs', import.meta.url)), 'mcp-only'], opts);
  } });
  assert.equal(verified, true); assert.equal(executed, 1);
  assert.equal(result.raw.driver, 'acp'); assert.equal(result.message.content, 'native-denied-mcp-ok');
  assert.equal(listCliApprovals().length, 0);
});
const options = [{ kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'once' }];
test('WeChat native approval can be enabled independently and still requires a single administrator decision', async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'wechat-native-'));
  t.after(async () => { await closeAntigravityProcesses(); await fs.rm(workspace, { recursive: true, force: true }); });
  let calls = 0;
  const approvalReady = Promise.withResolvers();
  const completion = antigravityCompletion({ config: { enabled: true, nativeApproval: false, workspace, timeoutMs: 30000 },
    messages: [{ role: 'user', content: 'offline' }], tools: [{ function: { name: 'probe', parameters: { type: 'object' } } }],
    mcpRun: { ...run, platform: 'wechat', approvalAllowed: category => category === 'native', notifyApproval: approvalReady.resolve,
      execute: async () => { calls++; return { content: 'host-probe-ok' }; } }
  }, { verifyNative: async config => { assert.equal(config.nativeApproval, true); assert.equal(config.qqApproval, false); },
    spawnProcess: (_exe, _args, opts) => spawn(process.execPath, [fileURLToPath(new URL('./fixtures/antigravity-acp.mjs', import.meta.url)), 'mcp-probe'], opts) });
  const id = await waitForAcpState(approvalReady.promise, completion);
  const [entry] = listCliApprovals(); assert.equal(listCliApprovals().length, 1); assert.equal(entry.id, id);
  assert.equal(calls, 0); assert.equal(decideCliApproval(id, true), true); assert.equal(decideCliApproval(id, true), false);
  const result = await completion; assert.equal(calls, 1); assert.equal(result.raw.driver, 'acp');
});
const fakeServers = [{ name: 'qq_run', command: 'offline-only', args: [], env: [] }];
const params = (id = 'call') => ({ sessionId: 'session', toolCall: { toolCallId: id, name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'echo offline' } }, options });
async function waitPending() {
  for (let i = 0; i < 100; i++) {
    const entry = listCliApprovals().find(p => p.category === 'native');
    if (entry) return entry;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('No native approval');
}
test('native hooks force approval every time and never autoapprove native tools', () => {
  for (const name of ['read_file', 'view_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'run_command'])
    assert.equal(nativeHookDecision({ toolCall: { name, args: {} } }).decision, 'force_ask');
  for (const name of ['invoke_subagent', 'read_url_content', 'send_message', 'unknown'])
    assert.equal(nativeHookDecision({ toolCall: { name, args: {} } }).decision, 'deny');
});
test('ACP grants only once after explicit decision, binds session and prevents replay', async () => {
  const controller = new AbortController();
  const permit = createAcpPermissionHandler({ sessionId: () => 'session', mcpRun: run, workspace: os.tmpdir(), signal: controller.signal, isEnabled: () => true, maxCalls: 8 });
  const pending = permit(params()); const entry = await waitPending();
  assert.equal(entry.category, 'native'); assert.match(entry.preview, /echo offline/);
  decideCliApproval(entry.id, true);
  assert.deepEqual(await pending, { outcome: { outcome: 'selected', optionId: 'once' } });
  assert.equal((await permit(params())).outcome.outcome, 'cancelled');
  assert.equal((await permit({ ...params('two'), sessionId: 'other' })).outcome.outcome, 'cancelled');
  assert.equal((await permit({ ...params('three'), options: [{ kind: 'allow_always', optionId: 'always' }] })).outcome.outcome, 'cancelled');
  const denied = permit(params('four')); const deniedEntry = await waitPending(); decideCliApproval(deniedEntry.id, false);
  assert.equal((await denied).outcome.outcome, 'cancelled');
  const aborted = permit(params('five')); const abortedEntry = await waitPending(); controller.abort();
  assert.equal((await aborted).outcome.outcome, 'cancelled'); assert.equal(decideCliApproval(abortedEntry.id, true), false);
});
test('protected files, unknown native tools and persistent commands cannot be approved', async () => {
  const permit = createAcpPermissionHandler({ sessionId: () => 'session', mcpRun: run, workspace: os.tmpdir(), signal: new AbortController().signal, isEnabled: () => true, maxCalls: 8 });
  for (const [name, rawInput] of [['unknown', { CommandLine: 'echo x' }], ['view_file', { AbsolutePath: path.join(os.homedir(), '.ssh') }], ['run_command', { CommandLine: 'echo x', RunPersistent: true }], ['run_command', { CommandLine: 'echo x', IsDaemon: true }]]) {
    assert.equal((await permit({ ...params(name), toolCall: { toolCallId: `${name}:${JSON.stringify(rawInput)}`, name, rawInput } })).outcome.outcome, 'cancelled');
  }
  for (const file of [path.join(os.homedir(), '.ssh'), path.join(os.homedir(), '.gemini'), os.homedir()]) {
    const request = { ...params(`read:${file}`), toolCall: { toolCallId: `read:${file}`, name: 'read_file', rawInput: { Path: file } } };
    if (file === os.homedir()) {
      const pending = permit(request);
      const entry = await waitPending();
      assert.equal(entry.tool, 'read_file');
      assert.match(entry.preview, /Path/);
      decideCliApproval(entry.id, false);
      assert.equal((await pending).outcome.outcome, 'cancelled');
    } else assert.equal((await permit(request)).outcome.outcome, 'cancelled');
  }
});
test('real offline ACP subprocess waits for approval, rejection produces no effect', async () => {
  for (const approved of [true, false]) {
    const completion = acpCompletion({ config: { executable: process.execPath, agent: 'qq-mcp', effort: 'low', timeoutMs: 3000, maxToolCalls: 8, model: 'fake-model' },
      invocation: { workspace: os.tmpdir(), acpMcpServers: fakeServers, mcpReady: () => true, calls: () => 0, finished: () => false, policyChanged: () => false },
      prompt: 'offline', mcpRun: run, isEnabled: () => true,
      spawnProcess: (_exe, _args, opts) => spawn(process.execPath, [fileURLToPath(new URL('./fixtures/antigravity-acp.mjs', import.meta.url))], opts)
    }, { verify: async () => {} });
    const entry = await waitPending(); decideCliApproval(entry.id, approved);
    const result = await completion;
    assert.equal(result.message.content, approved ? 'effect-confirmed' : 'effect-blocked');
    assert.equal(result.raw.driver, 'acp'); assert.equal(result.usage, undefined);
  }
});

test('executor failure banner with end_turn must never be recorded as SUCCESS', async () => {
  await assert.rejects(acpCompletion({ config: { executable: process.execPath, agent: 'qq-mcp', effort: 'low', timeoutMs: 3000, maxToolCalls: 8 },
    invocation: { workspace: os.tmpdir(), acpMcpServers: fakeServers, mcpReady: () => true, calls: () => 0, finished: () => false, policyChanged: () => false },
    prompt: 'offline', mcpRun: run, isEnabled: () => true,
    spawnProcess: (_exe, _args, opts) => spawn(process.execPath, [fileURLToPath(new URL('./fixtures/antigravity-acp.mjs', import.meta.url)), 'executor-error'], opts)
  }, { verify: async () => {} }), { code: 'ANTIGRAVITY_ACP_EXECUTION_FAILED' });
  assert.deepEqual(listCliApprovals(), []);
});

test('invalid model output followed by an unsent draft is not a successful ACP turn', async () => {
  await assert.rejects(acpCompletion({ config: { executable: process.execPath, agent: 'qq-mcp', effort: 'low', timeoutMs: 3000, maxToolCalls: 8 },
    invocation: { workspace: os.tmpdir(), acpMcpServers: fakeServers, mcpReady: () => true, calls: () => 0, finished: () => false, policyChanged: () => false },
    prompt: 'offline', mcpRun: run, isEnabled: () => true,
    spawnProcess: (_exe, _args, opts) => spawn(process.execPath, [fileURLToPath(new URL('./fixtures/antigravity-acp.mjs', import.meta.url)), 'invalid-output'], opts)
  }, { verify: async () => {} }), { code: 'ANTIGRAVITY_ACP_INVALID_OUTPUT' });
  assert.deepEqual(listCliApprovals(), []);
});

for (const [channel, mcpRun] of [['QQ', run], ['WeChat', { ...run, platform: 'wechat' }], ['Bilibili', { ...run, platform: 'bilibili' }]]) {
  test(`${channel} rejects an empty ACP end_turn with no host calls`, async () => {
    await assert.rejects(acpCompletion({ config: { executable: process.execPath, agent: '', effort: 'low', timeoutMs: 3000, maxToolCalls: 8 },
      invocation: { workspace: os.tmpdir(), acpMcpServers: fakeServers, mcpReady: () => true, calls: () => 0, finished: () => false, policyChanged: () => false },
      prompt: 'offline', mcpRun, isEnabled: () => true,
      spawnProcess: (_exe, _args, opts) => spawn(process.execPath, [fileURLToPath(new URL('./fixtures/antigravity-acp.mjs', import.meta.url)), 'executor-empty'], opts)
    }, { verify: async () => {} }), { code: 'ANTIGRAVITY_ACP_EMPTY_RESULT' });
    assert.deepEqual(listCliApprovals(), []);
  });
}

test('host disabling or changing policy cancels ACP without reporting a provider failure', async () => {
  for (const policy of [false, true]) {
    const approvalReady = Promise.withResolvers();
    let changed = false;
    const completion = acpCompletion({ config: { executable: process.execPath, agent: 'qq-mcp', effort: 'low', timeoutMs: 30000, maxToolCalls: 8 },
      invocation: { workspace: os.tmpdir(), acpMcpServers: fakeServers, mcpReady: () => true, calls: () => 0, finished: () => false, policyChanged: () => policy && changed },
      prompt: 'offline', mcpRun: { ...run, notifyApproval: approvalReady.resolve }, isEnabled: () => policy || !changed,
      spawnProcess: (_exe, _args, opts) => spawn(process.execPath, [fileURLToPath(new URL('./fixtures/antigravity-acp.mjs', import.meta.url)), 'hang'], opts)
    }, { verify: async () => {} });
    const approvalId = await waitForAcpState(approvalReady.promise, completion);
    changed = true;
    await assert.rejects(completion, error => isIntentionalCancellation(new Error('wrapped', { cause: error })) && error.cancelReason === (policy ? 'cli-policy-changed' : 'cli-disabled'));
    assert.equal(decideCliApproval(approvalId, true), false);
    assert.deepEqual(listCliApprovals(), []);
  }
});

test('ACP deadline revokes unanswered approval and kills the subprocess', async t => {
  const deadline = controlledAcpDeadline(t);
  const approvalReady = Promise.withResolvers();
  const completion = acpCompletion({ config: { executable: process.execPath, agent: 'qq-mcp', effort: 'low', timeoutMs: deadline.timeoutMs, maxToolCalls: 8 },
    invocation: { workspace: os.tmpdir(), acpMcpServers: fakeServers, mcpReady: () => true, calls: () => 0, finished: () => false, policyChanged: () => false },
    prompt: 'offline', mcpRun: { ...run, notifyApproval: approvalReady.resolve }, isEnabled: () => true,
    spawnProcess: (_exe, _args, opts) => {
      deadline.captureHostDeadline();
      return spawn(process.execPath, [fileURLToPath(new URL('./fixtures/antigravity-acp.mjs', import.meta.url)), 'hang'], opts);
    }
  }, { verify: async () => {} });
  const rejection = assert.rejects(completion, /timed out .*phase=session\/prompt; hostCalls=0; pendingPermissions=1/);
  const id = await waitForAcpState(approvalReady.promise, completion);
  assert.equal(listCliApprovals().length, 1);
  deadline.expire();
  await rejection; assert.equal(decideCliApproval(id, true), false);
  assert.deepEqual(listCliApprovals(), []);
});

test('missing MCP discovery never starts a model prompt', async t => {
  const deadline = controlledAcpDeadline(t);
  const discoveryReady = Promise.withResolvers();
  let prompted = false;
  const completion = acpCompletion({ config: { executable: process.execPath, agent: 'qq-mcp', effort: 'low', timeoutMs: deadline.timeoutMs, maxToolCalls: 8 },
    invocation: { workspace: os.tmpdir(), acpMcpServers: fakeServers, mcpReady: () => { discoveryReady.resolve(); return false; },
      calls: () => 0, finished: () => false, policyChanged: () => false }, prompt: 'offline', mcpRun: run, isEnabled: () => true,
    spawnProcess: (_exe, _args, opts) => {
      deadline.captureHostDeadline();
      const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/antigravity-acp.mjs', import.meta.url))], opts);
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (...args) => { if (String(args[0]).includes('session/prompt')) prompted = true; return write(...args); };
      return child;
    }
  }, { verify: async () => {} });
  const rejection = assert.rejects(completion, /timed out .*phase=MCP discovery; hostCalls=0; pendingPermissions=0/);
  await waitForAcpState(discoveryReady.promise, completion);
  deadline.expire();
  await rejection;
  assert.equal(prompted, false); assert.deepEqual(listCliApprovals(), []);
});

test('confirmed host finish wins over ACP executor failure before the finish guard runs', async () => {
  const result = await acpCompletion({ config: { executable: process.execPath, agent: 'qq-mcp', effort: 'low', timeoutMs: 3000, maxToolCalls: 8 },
    invocation: { workspace: os.tmpdir(), acpMcpServers: fakeServers, mcpReady: () => true, calls: () => 1, finished: () => true, policyChanged: () => false },
    prompt: 'offline', mcpRun: run, isEnabled: () => true,
    spawnProcess: (_exe, _args, opts) => spawn(process.execPath, [fileURLToPath(new URL('./fixtures/antigravity-acp.mjs', import.meta.url)), 'executor-error'], opts)
  }, { verify: async () => {} });
  assert.equal(result.raw.status, 'HOST_FINISHED');
  assert.deepEqual(listCliApprovals(), []);
});

test('native hook verification rejects other hooks and paid-credit profile without model calls', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'native-profile-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const invocation = { workspace: home, hookCommand: 'trusted-command' };
  let queries = 0, extra = false;
  const metadata = async (_exe, args) => {
    queries++;
    if (args[0] === '--version') return { stdout: '1.4.12' };
    assert.ok(args.includes('/hooks'));
    return { stdout: JSON.stringify({ status: 'SUCCESS', num_turns: 0, command: { name: 'hooks', data: { hooks: [
      { name: 'qq-run-approval', source: path.join(home, '.agents/hooks.json'), actions: [{ event: 'PreToolUse', matcher: '*', command: 'trusted-command' }] },
      ...(extra ? [{ name: 'other' }] : [])
    ] } } }) };
  };
  await verifyNativeHooks({ executable: 'unused', agent: 'qq-mcp' }, invocation, { run: metadata, home });
  extra = true;
  await assert.rejects(verifyNativeHooks({ executable: 'unused' }, invocation, { run: metadata, home }), /Unexpected inherited/);
  await fs.mkdir(path.join(home, '.gemini/config'), { recursive: true });
  await fs.writeFile(path.join(home, '.gemini/config/config.json'), JSON.stringify({ userSettings: { useG1Credits: true } }));
  const count = queries;
  await assert.rejects(verifyNativeHooks({}, invocation, { run: metadata, home }), /credit spending/);
  assert.equal(queries, count);
});

test('normal adapter selects ACP only on opt-in and cleans isolated workspace and lock', async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'native-adapter-'));
  t.after(async () => { await closeAntigravityProcesses(); await fs.rm(workspace, { recursive: true, force: true }); });
  let checked = false, executed = 0;
  const completion = antigravityCompletion({ config: { enabled: true, nativeApproval: true, workspace, executable: process.execPath },
    messages: [{ role: 'user', content: 'offline probe' }], tools: [{ function: { name: 'probe', parameters: { type: 'object' } } }], mcpRun: { ...run,
      execute: async name => { assert.equal(name, 'probe'); executed++; return { content: 'host-probe-ok' }; },
      approvalAllowed: category => category === 'native' } }, {
    verifyNative: async (_config, invocation) => {
      const agent = await fs.readFile(path.join(invocation.workspace, '.agents/agents/qq-mcp/agent.md'), 'utf8');
      assert.match(agent, /inheritCustomizations: true/); assert.doesNotMatch(agent, /commandExecutionPolicy: off/);
      assert.match(agent, /commandExecutionPolicy: sandbox/);
      // Dynamic MCP dispatchers are not static built-in component names in CLI 1.4.
      // A restrictive static list hides dispatch; naming it explicitly crashes the executor.
      assert.doesNotMatch(agent, /^tools:/m);
      const mcpConfig = JSON.parse(await fs.readFile(path.join(invocation.workspace, '.agents/mcp_config.json'), 'utf8'));
      assert.equal(mcpConfig.mcpServers.qq_run.tools.qq_probe.eager, true);
      assert.equal(invocation.acpMcpServers[0]._meta.antigravity.forceAllToolsEager, true);
      for (const obsolete of ['view_file', 'multi_replace_file_content']) assert.ok(!agent.includes(`  - ${obsolete}`));
      const hooks = JSON.parse(await fs.readFile(path.join(invocation.workspace, '.agents/hooks.json'), 'utf8'));
      assert.equal(hooks['qq-run-approval'].PreToolUse[0].hooks[0].command, invocation.hookCommand);
      checked = true;
    },
    spawnProcess: (_exe, args, opts) => {
      assert.equal(args[0], 'acp');
      assert.ok(args.includes('--include-default-customizations=false'));
      assert.ok(args.includes('--process-per-session'));
      assert.ok(!args.includes('--dangerously-skip-permissions'));
      return spawn(process.execPath, [fileURLToPath(new URL('./fixtures/antigravity-acp.mjs', import.meta.url)), 'mcp-probe'], opts);
    }
  });
  const entry = await waitPending(); decideCliApproval(entry.id, true);
  const result = await completion;
  assert.equal(result.raw.driver, 'acp'); assert.equal(checked, true);
  assert.equal(result.raw.mcpCalls, 1); assert.equal(executed, 1);
  await closeAntigravityProcesses();
  assert.deepEqual(await fs.readdir(workspace), []);
  assert.deepEqual(antigravityStatus(), { active: 0, queued: 0 });
});
