import assert from 'node:assert/strict';
import { after, test, mock } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { BASELINE_REVISION, CHAT_KEY, RESIDENT_NAMES, OFFICE_NAMES, MESSAGES_JSON_CHARS, fixtureConfig,
  fixtureContext, fixtureCatalog, fixtureMessages, catalogMetrics } from './fixtures/private-tool-catalog.mjs';

// Set isolation before importing any application module. Never inspect the
// checkout's data directory, account credentials or real conversation archives.
const root = fs.mkdtempSync(fileURLToPath(new URL('../../private-tool-catalog-', import.meta.url)));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_PHONE_TOKEN = 'a'.repeat(64);
const denyNetwork = () => { throw new Error('External network forbidden in private catalog tests'); };
mock.method(globalThis, 'fetch', denyNetwork);
for (const transport of [http, https]) {
  mock.method(transport, 'request', denyNetwork);
  mock.method(transport, 'get', denyNetwork);
}
const originalConnect = net.Socket.prototype.connect;
mock.method(net.Socket.prototype, 'connect', function (...args) {
  const endpoint = typeof args[0] === 'string' ? args[0] : args[0]?.path;
  assert.ok(typeof endpoint === 'string' && (endpoint.startsWith('\\\\.\\pipe\\qq-agent-')
    || endpoint.startsWith(root + path.sep)), 'Only this fixture\'s local IPC is allowed');
  return originalConnect.apply(this, args);
});
syncBuiltinESMExports();
after(() => {
  mock.restoreAll();
  syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

const config = await import('../src/core/config.js');
const cfg = fixtureConfig(config.DEFAULT_CONFIG);
// Write once before getConfig() can load a default template or existing data.
fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(cfg));
const core = await import('../src/tools/tools-core.js');
const { toOpenAiTools, executeTool } = await import('../src/tools/tools.js');
const { mountOnDemandTools } = await import('../src/tools/on-demand.js');
const prompt = await import('../src/llm/prompt.js');
const { MemoryV2 } = await import('../src/memory-v2/index.js');
const { MemoryV2WorkHost } = await import('../src/memory-v2/work-host.js');
const { RestrictedSubagents } = await import('../src/subagents/index.js');
const { containerTools } = await import('../src/tools/linux-container.js');
const { antigravityQuotaTools } = await import('../src/antigravity-cli/tools.js');
const { prepareMcpInvocation } = await import('../src/antigravity-cli/mcp-invocation.js');
const { McpStdioClient } = await import('../src/mcp/client.js');
const factories = { core, MemoryV2, MemoryV2WorkHost, RestrictedSubagents,
  containerTools, antigravityQuotaTools, cfg };
const makeCatalog = () => fixtureCatalog(factories);
const mount = (defs = makeCatalog(), execute = executeTool, allowed = () => true) =>
  mountOnDemandTools(defs, execute, allowed, { privateChat: true });
const gatewayOf = defs => defs.find(def => def.name === 'discover_tools');
const discover = async (gateway, group, ctx = {}) =>
  JSON.parse((await gateway.execute(ctx, { group })).content).tools;
const names = defs => defs.map(def => def.name);
const sorted = values => [...values].sort();

// Read exact tracked source, then only resolve relative import specifiers to
// absolute file URLs. No baseline source is copied into another checkout.
async function baselineModule(relative) {
  const source = execFileSync('git', ['show', `${BASELINE_REVISION}:${relative}`], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024
  });
  const sourceUrl = new URL(`../${relative}`, import.meta.url);
  const absolute = source.replace(/(\bfrom\s*['"]|\bimport\s*['"]|\bimport\s*\(\s*['"])(\.{1,2}\/[^'"]+)(['"])/g,
    (_match, before, specifier, after) => before + new URL(specifier, sourceUrl).href + after);
  return import(`data:text/javascript;base64,${Buffer.from(absolute).toString('base64')}`);
}

test('private first round exposes fourteen residents including only the two read-only Linux tools', () => {
  const original = makeCatalog();
  const before = JSON.stringify(toOpenAiTools(original));
  const mounted = mount(original);
  assert.equal(mounted.length, 14);
  assert.deepEqual(sorted(names(mounted)), sorted(RESIDENT_NAMES));
  assert.equal(new Set(names(mounted)).size, 14);
  assert.deepEqual(sorted(names(mounted).filter(name => name.startsWith('linux_'))),
    ['linux_find_workspace_files', 'linux_read_workspace_material']);
  for (const name of ['linux_find_workspace_files', 'linux_read_workspace_material']) {
    const tool = mounted.find(def => def.name === name);
    assert.equal(tool.execute, original.find(def => def.name === name).execute);
    assert.deepEqual(tool.parameters, original.find(def => def.name === name).parameters);
  }
  assert.equal(JSON.stringify(toOpenAiTools(original)), before, 'mounting must not mutate reusable definitions');
  const send = mounted.find(def => def.name === 'send_message');
  assert.ok(send.parameters.properties.replyToMessageId);
  assert.equal(send.parameters.properties.atUserId, undefined);
  assert.equal(send.parameters.properties.respondingToMessageId, undefined);
  assert.ok(send.parameters.properties.inner_thought.maxLength <= 15);
});

test('group mounting keeps previous resident tools and their full schemas unchanged', () => {
  const original = makeCatalog();
  const mounted = mountOnDemandTools(original, executeTool);
  for (const name of ['send_message', 'remind', 'skill_use', 'skill_list', 'linux_shell', 'summarize_mail', 'dispatch_task']) {
    assert.equal(mounted.find(def => def.name === name), original.find(def => def.name === name), name);
  }
  const gateway = gatewayOf(mounted);
  assert.equal(gateway.parameters.properties.group.enum.includes('office'), false);
  assert.equal(gateway.parameters.properties.group.enum.includes('linux'), false);
});

test('every catalog entry is discoverable in exactly one category, including future linux tools', async () => {
  const original = [...makeCatalog(), { name: 'linux_future_probe', description: 'fake future Linux tool',
    parameters: { type: 'object', properties: {} } }];
  let executions = 0;
  const gateway = gatewayOf(mount(original, async () => { executions++; }));
  const groups = gateway.parameters.properties.group.enum;
  for (const group of ['office', 'linux', 'tasks', 'skills', 'more', 'messages', 'lookup', 'account', 'files']) {
    assert.ok(groups.includes(group), group);
  }
  const found = [];
  for (const group of groups) found.push(...await discover(gateway, group));
  const deferred = original.filter(def => !RESIDENT_NAMES.includes(def.name));
  assert.deepEqual(sorted(names(found)), sorted(names(deferred)));
  assert.equal(new Set(names(found)).size, found.length);
  assert.ok(found.every(def => !Object.hasOwn(def, 'execute')), 'discovery only returns schemas');
  const linux = await discover(gateway, 'linux');
  assert.deepEqual(sorted(names(linux)), sorted(names(deferred.filter(def => def.name.startsWith('linux_')))));
  assert.ok(linux.length >= 4, 'shell, invitation export, attachment import and future Linux tools remain deferred');
  assert.equal(executions, 0);
});

test('office tools require discovery and execute through the host with real arguments', async () => {
  const mounted = mount();
  const gateway = gatewayOf(mounted);
  const ctx = fixtureContext();
  const args = { entries: [{ source: '/workspace/fixture/receipt.csv', receiptId: 'fake-1', amount: '12.34' }] };
  const early = await gateway.execute(ctx, { tool: 'expense_reconcile', args });
  assert.equal(early.isError, true);
  assert.equal(early.noEffect, true);
  assert.deepEqual(sorted(names(await discover(gateway, 'office', ctx))), sorted(OFFICE_NAMES));
  const result = await executeTool(mounted, ctx, 'discover_tools', JSON.stringify({ tool: 'expense_reconcile', args }));
  assert.equal(result.isError, undefined, result.content);
  assert.equal(result.resolvedTool, 'expense_reconcile');
  assert.match(result.content, /12\.34/);
});

test('resident skill_use selects a real enabled workflow before office discovery and narrows the catalog', async () => {
  const mounted = mount();
  const ctx = fixtureContext();
  const result = await executeTool(mounted, ctx, 'skill_use', '{"id":"personal-briefing"}');
  assert.equal(result.isError, undefined, result.content);
  assert.equal(ctx.activeSkill.id, 'personal-briefing');
  const office = await discover(gatewayOf(mounted), 'office', ctx);
  assert.ok(names(office).includes('phone_calendar'));
  assert.equal(names(office).includes('summarize_mail'), false);
  assert.ok(office.every(def => ctx.activeSkill.allowedTools.has(def.name)));
  const forbidden = await executeTool(mounted, ctx, 'discover_tools', '{"tool":"summarize_mail","args":{}}');
  assert.equal(forbidden.isError, true);
  const other = fixtureContext();
  other.chatKey = 'private:67890';
  config.getConfig().skills.perChat[other.chatKey] = [];
  assert.equal((await executeTool(mounted, other, 'skill_use', '{"id":"personal-briefing"}')).isError, true);
});

test('unauthorized office and Linux schemas cannot be recovered from any group or guessed tool name', async () => {
  const forbidden = new Set([...OFFICE_NAMES, ...makeCatalog().filter(def => def.name.startsWith('linux_')).map(def => def.name)]);
  let executions = 0;
  const mounted = mount(makeCatalog().filter(def => !forbidden.has(def.name)), async () => { executions++; });
  assert.ok(names(mounted).every(name => !forbidden.has(name)));
  const gateway = gatewayOf(mounted);
  assert.equal(gateway.parameters.properties.group.enum.includes('office'), false);
  assert.equal(gateway.parameters.properties.group.enum.includes('linux'), false);
  for (const group of [...gateway.parameters.properties.group.enum, 'office', 'linux', 'unknown']) {
    assert.ok((await discover(gateway, group)).every(def => !forbidden.has(def.name)));
  }
  for (const tool of forbidden) {
    const result = await gateway.execute({}, { tool, args: {} });
    assert.equal(result.isError, true, tool);
    assert.equal(result.noEffect, true, tool);
  }
  assert.equal(executions, 0);
});

test('discovery is isolated per round and permission changes block already discovered tools', async () => {
  let enabled = true;
  const calls = [];
  const execute = async (_defs, _ctx, name, args) => {
    calls.push({ name, args: JSON.parse(args) });
    return { content: 'fixture outcome unknown', isError: true, uncertain: true, partialFailure: true };
  };
  const first = gatewayOf(mount(makeCatalog(), execute, () => enabled));
  const second = gatewayOf(mount(makeCatalog(), execute, () => enabled));
  await discover(first, 'office');
  assert.equal((await second.execute({}, { tool: 'phone_calendar' })).isError, true);
  const result = await first.execute({}, { tool: 'phone_calendar', args: { from: 123, to: 456 } });
  assert.equal(result.uncertain, true);
  assert.equal(result.partialFailure, true);
  assert.equal(result.resolvedTool, 'phone_calendar');
  assert.deepEqual(calls, [{ name: 'phone_calendar', args: { from: 123, to: 456 } }]);
  enabled = false;
  assert.deepEqual(await discover(first, 'office'), []);
  assert.equal((await first.execute({}, { tool: 'phone_calendar' })).isError, true);
  assert.equal(calls.length, 1, 'unknown outcomes and dynamic closure must not trigger a retry');
});

test('pending and active skills gate both discovery and execution after earlier discovery', async () => {
  let executions = 0;
  const gateway = gatewayOf(mount(makeCatalog(), async () => { executions++; return { content: 'ok' }; }));
  await discover(gateway, 'office');
  assert.deepEqual(await discover(gateway, 'office', { pendingSkillUse: true }), []);
  assert.equal((await gateway.execute({ pendingSkillUse: true }, { tool: 'phone_calendar' })).isError, true);
  const ctx = { activeSkill: { name: 'fixture restriction', allowedTools: new Set(['phone_calendar', 'finish', 'skill_list', 'skill_use']) } };
  assert.deepEqual(names(await discover(gateway, 'office', ctx)), ['phone_calendar']);
  assert.equal((await gateway.execute(ctx, { tool: 'personal_mail_search' })).isError, true);
  assert.equal((await gateway.execute(ctx, { tool: 'phone_calendar' })).isError, undefined);
  assert.equal((await gateway.execute({}, { group: 'office', tool: 'phone_calendar' })).isError, true);
  assert.equal(executions, 1);
});

test('real Linux and skill executors reject capability closure after the run catalog was mounted', async () => {
  const mounted = mount();
  const ctx = fixtureContext();
  await discover(gatewayOf(mounted), 'linux', ctx);
  const liveSkills = config.getConfig().skills;
  const previousLinux = cfg.linuxContainer.enabled;
  const previousSkills = liveSkills.enabled;
  try {
    cfg.linuxContainer.enabled = false;
    const linux = await executeTool(mounted, ctx, 'discover_tools',
      '{"tool":"linux_shell","args":{"command":"must never run"}}');
    assert.equal(linux.isError, true);
    assert.match(linux.content, /已关闭/);
    liveSkills.enabled = false;
    const skill = await executeTool(mounted, ctx, 'skill_use', '{"id":"personal-briefing"}');
    assert.equal(skill.isError, true);
    assert.equal(ctx.activeSkill, undefined);
  } finally {
    cfg.linuxContainer.enabled = previousLinux;
    liveSkills.enabled = previousSkills;
  }
});

test('git baseline and current real schema/prompt factories produce repeatable payload metrics under 13000 chars', async t => {
  try {
    execFileSync('git', ['cat-file', '-e', `${BASELINE_REVISION}:src/tools/on-demand.js`], {
      cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: 'ignore'
    });
  } catch {
    // Shallow CI/source archives still run the live budget and MCP acceptance
    // below. Do not substitute fabricated numbers for unavailable history.
    t.skip(`Historical baseline ${BASELINE_REVISION} is unavailable in this checkout`);
    return;
  }
  const [baselineCore, baselineOnDemand, baselinePrompt] = await Promise.all([
    baselineModule('src/tools/tools-core.js'), baselineModule('src/tools/on-demand.js'), baselineModule('src/llm/prompt.js')
  ]);
  const previous = fixtureCatalog({ ...factories, core: baselineCore });
  const beforeTools = baselineCore.toOpenAiTools(baselineOnDemand.mountOnDemandTools(previous, executeTool));
  const beforeMessages = fixtureMessages(baselinePrompt, cfg);
  const afterTools = toOpenAiTools(mount());
  const afterMessages = fixtureMessages(prompt, cfg);
  const before = catalogMetrics(beforeMessages, beforeTools);
  const afterMetrics = catalogMetrics(afterMessages, afterTools);
  t.diagnostic(JSON.stringify({ baselineRevision: BASELINE_REVISION, before, after: afterMetrics,
    residentToolJsonChars: afterTools.map(tool => ({ name: tool.function.name,
      chars: JSON.stringify(tool).length,
      descriptionChars: tool.function.description?.length ?? 0,
      parametersJsonChars: JSON.stringify(tool.function.parameters).length })) }));
  assert.deepEqual(fixtureMessages(prompt, cfg), afterMessages);
  assert.deepEqual(fixtureMessages(baselinePrompt, cfg), beforeMessages);
  assert.equal(before.messagesJsonChars, MESSAGES_JSON_CHARS);
  assert.equal(afterMetrics.messagesJsonChars, MESSAGES_JSON_CHARS);
  assert.equal(afterMetrics.toolCount, 14);
  assert.ok(before.toolCount > afterMetrics.toolCount);
  assert.ok(afterMetrics.toolsJsonChars < before.toolsJsonChars);
  assert.ok(afterMetrics.inputPayloadChars <= 13000, JSON.stringify(afterMetrics));
});

test('real AGY eager MCP catalog equals serialized resident schemas and discovers office tools without extra eager entries', async t => {
  const mounted = mount();
  const tools = toOpenAiTools(mounted);
  const ctx = fixtureContext();
  const invocation = await prepareMcpInvocation({ config: { workspace: root, agent: 'qq-mcp',
    nativeApproval: false, qqApproval: false, maxToolCalls: 16, timeoutMs: 15000 }, tools,
    mcpRun: { chatKey: CHAT_KEY, runId: 'fixture-agy', allowed: () => true,
      execute: (name, args) => executeTool(mounted, ctx, name, JSON.stringify(args)) } });
  let client;
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(invocation.workspace, '.agents', 'mcp_config.json'), 'utf8'));
    const server = settings.mcpServers.qq_run;
    assert.equal(server.forceAllToolsEager, true);
    assert.deepEqual(sorted(Object.keys(server.tools)), sorted(RESIDENT_NAMES.map(name => `qq_${name}`)));
    assert.ok(Object.values(server.tools).every(tool => tool.eager === true));
    client = new McpStdioClient({ id: 'fixture-qq-run', command: server.command,
      args: server.args, env: { ...server.env, QQ_AGENT_DATA_DIR: root }, timeoutMs: 5000,
      sandbox: { mode: 'off' }, allowUnsandboxed: true });
    await client.start();
    const listed = await client.listTools();
    assert.equal(invocation.mcpReady(), true);
    assert.deepEqual(listed, tools.map(({ function: fn }) => ({ name: `qq_${fn.name}`,
      description: fn.description, inputSchema: fn.parameters })));
    const restoredTools = listed.map(({ name, description, inputSchema }) => ({ type: 'function',
      function: { name: name.slice(3), description, parameters: inputSchema } }));
    assert.equal(JSON.stringify(restoredTools), JSON.stringify(tools));
    const found = await client.callTool('qq_discover_tools', { group: 'office' });
    assert.equal(found.isError, false);
    const text = found.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
    assert.deepEqual(sorted(names(JSON.parse(text).tools)), sorted(OFFICE_NAMES));
    assert.deepEqual(await client.listTools(), listed, 'discovery must not expand the eager catalog');
    const result = await client.callTool('qq_discover_tools', { tool: 'expense_reconcile', args: {
      entries: [{ source: '/workspace/fixture/receipt.csv', receiptId: 'fake-agy-1', amount: '12.34' }]
    } });
    assert.equal(result.isError, false);
    assert.match(JSON.stringify(result.content), /12\.34/);
    const skill = await client.callTool('qq_skill_use', { id: 'personal-briefing' });
    assert.equal(skill.isError, false);
    assert.equal(ctx.activeSkill.id, 'personal-briefing');
    const denied = await client.callTool('qq_discover_tools', { tool: 'summarize_mail', args: {} });
    assert.equal(denied.isError, true, 'the MCP route must preserve the host skill gate');
    assert.deepEqual(await client.listTools(), listed);
    const metrics = catalogMetrics(fixtureMessages(prompt, cfg), restoredTools);
    t.diagnostic(JSON.stringify({ agyMcpEagerCount: listed.length, ...metrics }));
    assert.equal(metrics.messagesJsonChars, MESSAGES_JSON_CHARS);
    assert.ok(metrics.inputPayloadChars <= 13000, JSON.stringify(metrics));
  } finally {
    client?.stop();
    await invocation.close();
  }
});
