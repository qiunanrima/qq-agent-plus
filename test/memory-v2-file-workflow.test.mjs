import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';
import { programChild, containerSocket } from './fixtures/memory-v2-file-workflow-transports.mjs';
import { makeCodexWorkspace } from './helpers/codex-workspace.mjs';

// Real console ingress -> ChatStore -> topic -> selected backend protocol ->
// host executor -> attachment download/container IPC -> SendQueue -> next turn.
// Synthetic data only. No executable, real model, container, or external socket.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-file-workflow-'));
const originalEnv = Object.fromEntries(['QQ_AGENT_DATA_DIR', 'QQ_AGENT_SKIP_NETWORK_PROBES', 'QQ_AGENT_SKIP_INDEX_WARM']
  .map(name => [name, process.env[name]]));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
after(() => {
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  finally {
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});
const key = 'qq-synthetic-file-workflow';
const cli = new Map(['agy', 'codex'].map(backend => [new URL(backend === 'agy'
  ? '../src/antigravity-cli/index.js' : '../src/codex-cli/index.js', import.meta.url).href, backend]));
const containerUrl = new URL('../src/tools/linux-container.js', import.meta.url).href;
const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === 'node:child_process' && cli.has(context.parentURL)) {
    return { url: 'data:text/javascript,' + encodeURIComponent(`export const spawn = (...args) =>
      globalThis[Symbol.for('${key}')].spawn('${cli.get(context.parentURL)}', ...args);`), shortCircuit: true };
  }
  if (specifier === 'node:net' && context.parentURL === containerUrl) {
    return { url: 'data:text/javascript,' + encodeURIComponent(`export default { createConnection: (...args) =>
      globalThis[Symbol.for('${key}')].connect(...args) };`), shortCircuit: true };
  }
  return nextResolve(specifier, context);
} });
let createApp, DEFAULT_CONFIG, updateConfig;
try {
  ({ createApp } = await import('../src/console/app.js'));
  ({ DEFAULT_CONFIG, updateConfig } = await import('../src/core/config.js'));
} finally { hooks.deregister(); }
let serial = 10000;
const call = (name, args = {}) => ({ id: `synthetic-${++serial}`, type: 'function',
  function: { name, arguments: JSON.stringify(args) } });
const discoveryResult = (body, matches) => {
  const ids = new Set(body.messages.flatMap(message => message.role === 'assistant' ? message.tool_calls || [] : [])
    .filter(item => item.function.name === 'discover_tools' && matches(JSON.parse(item.function.arguments)))
    .map(item => item.id));
  return body.messages.filter(message => message.role === 'tool' && ids.has(message.tool_call_id)).at(-1);
};
const toolResult = (body, name) => discoveryResult(body, args => args.tool === name);
const deferredCall = (tool, args) => call('discover_tools', { tool, args });
const toolNames = body => body.tools.map(tool => tool.function.name);
const privateResidents = new Set(['send_message', 'send_sticker', 'send_face', 'send_poke', 'send_voice',
  'get_message_images', 'get_recent_messages', 'recall_memory', 'remind', 'finish', 'discover_tools', 'skill_use',
  'linux_find_workspace_files', 'linux_read_workspace_material']);
const privateMemory = 'SYNTHETIC_OPTIONAL_PRIVATE_MEMORY';
const rawOutput = 'UNSENT_RAW_CONTAINER_DIAGNOSTIC';
const silentOutput = 'UNSENT_LATER_VERIFICATION_ONLY';
const zipPath = '/workspace/inbox/资料.zip';
const probeCommand = "if command -v unzip >/dev/null 2>&1; then printf 'unzip available'; else printf 'unzip missing; archive not extracted'; fi";
const extractCommand = `unzip -o '${zipPath}' -d /workspace/unpacked && cat /workspace/unpacked/proof.txt`;
const installCommand = 'apt install -y unzip';
const verifyCommand = 'test -f /workspace/unpacked/proof.txt && cat /workspace/unpacked/proof.txt';
const verifiedReply = '已核验解压完成：/workspace/unpacked/proof.txt 内容为 SYNTHETIC_ZIP_PROOF。';

for (const backend of ['api', 'agy', 'codex']) for (const automaticEnabled of [false, true]) {
  test(`${backend}: composed QQ file workflow, automatic memory=${automaticEnabled}`, { timeout: 30000 }, async t => {
    const owner = String(10001 + ['api', 'agy', 'codex'].indexOf(backend) * 2 + Number(automaticEnabled));
    const chatKey = `private:${owner}`;
    const payloads = [], requests = [], imports = [], deliveries = [], onebotCalls = [], logs = [], failures = [];
    let turn = 'file', app, workspace, onebotOrigin, unpacked = false, installed = false, currentMid, fileMid;
    const children = new Set();
    const bytes = Buffer.from('PK\x03\x04SYNTHETIC_ZIP_BYTES');
    const server = http.createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const args = JSON.parse(raw || '{}'); const action = req.url.slice(1);
      onebotCalls.push({ action, args });
      let data;
      if (action === 'get_private_file_url') {
        assert.deepEqual(args, { user_id: Number(owner), file_id: 'synthetic-qq-file' });
        data = { url: 'http://8.8.8.8/synthetic-zip' };
      } else if (action === 'send_private_msg') {
        assert.equal(args.user_id, Number(owner));
        const text = args.message.filter(segment => segment.type === 'text').map(segment => segment.data.text).join('');
        deliveries.push({ text, messageId: ++serial }); data = { message_id: serial };
      } else if (['get_friend_list', 'get_group_list'].includes(action)) data = [];
      else if (['get_stranger_info', 'get_group_info', 'get_group_member_info'].includes(action)) data = { nickname: 'Synthetic actor' };
      else throw new Error(`Unexpected synthetic OneBot action: ${action}`);
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'ok', retcode: 0, data }));
    });
    // Register before listening/configuring so setup failures also release every
    // acquired resource. Node runs after hooks in registration order.
    t.after(async () => {
      const errors = [];
      const release = async fn => { try { await fn(); } catch (error) { errors.push(error); } };
      await release(() => app?.stop());
      await release(async () => {
        for (const child of children) child.kill();
        await Promise.all([...children].map(child => child.closed));
      });
      await release(async () => {
        if (!server.listening) return;
        await new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
          server.closeAllConnections();
        });
      });
      await release(() => {
        if (workspace) fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      });
      delete globalThis[Symbol.for(key)];
      t.mock.restoreAll();
      if (errors.length) throw new AggregateError(errors, 'File workflow fixture cleanup failed');
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    onebotOrigin = `http://127.0.0.1:${server.address().port}`;
    const realFetch = globalThis.fetch;
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.runtime.mode = 'active'; cfg.runtime.paused = false; cfg.allow.private = [owner]; cfg.admin.ownerUin = owner;
    cfg.onebot.httpUrl = onebotOrigin;
    cfg.linuxContainer = { enabled: true, allowGroup: false };
    Object.assign(cfg.api, { provider: '', baseUrl: 'https://file-workflow.invalid/v1', apiKey: 'synthetic',
      model: 'synthetic-api', extraBody: { store: true, prompt_cache_key: 'synthetic-cache' } });
    cfg.api.fallback.enabled = false;
    workspace = makeCodexWorkspace('file-workspace-');
    Object.assign(cfg.antigravityCli, { enabled: backend === 'agy', workspace, model: 'synthetic-agy', transport: 'json' });
    Object.assign(cfg.codexCli, { enabled: backend === 'codex', workspace, model: 'synthetic-codex', effort: 'low' });
    cfg.modelFallback = { enabled: false, graduated: false, order: [backend, ...['api', 'agy', 'codex'].filter(item => item !== backend)] };
    cfg.memoryV2 = { enabled: true, graduated: false, retrieval: { automaticEnabled, vectorsEnabled: true },
      embedding: { endpoint: 'https://embeddings.invalid/v1', model: 'synthetic-embedding', dimensions: 3 },
      maintenance: { intervalMs: 300000, idleMs: 86400000 } };
    for (const name of ['sticker', 'pacing', 'humanize', 'proactive', 'plugins', 'groupGame', 'autoUpdate']) cfg[name].enabled = false;
    cfg.conversation.mode = 'lifecycle'; cfg.conversation.replyGuardEnabled = false;
    cfg.send.typingIndicator = false; cfg.send.hardSplitAt = 0;
    updateConfig(cfg);

    function observe(route, body) {
      assert.equal(route, backend, 'Every generation stays on the selected backend');
      payloads.push({ turn, route, body: structuredClone(body) });
    }
    function expectContains(text, expected) {
      if (!text.includes(expected)) failures.push(`${backend}/${automaticEnabled}/${turn}: actual generation payload lacks ${expected}`);
    }
    function finish(text) { return [...(text ? [call('send_message', { messages: [text] })] : []), call('finish', { summary: 'Synthetic turn completed' })]; }
    function complete(body) {
      const text = JSON.stringify(body.messages);
      assert.ok(toolNames(body).includes('discover_tools'), `${turn}: the lazy discovery gateway must be declared`);
      assert.ok(toolNames(body).every(name => privateResidents.has(name)), `${turn}: nonresident tools must stay deferred`);
      if (turn === 'ordinary') return finish('普通聊天合成回复');
      if (turn === 'file') return finish();
      assert.doesNotMatch(text, new RegExp(privateMemory), `${turn}: optional learned memory must not enter operational requests`);
      let linux;
      if (['open', 'install', 'retry', 'silent'].includes(turn)) {
        const discovery = discoveryResult(body, args => args.group === 'linux');
        if (!discovery) return [call('discover_tools', { group: 'linux' })];
        linux = JSON.parse(discovery.content).tools;
        assert.ok(linux.some(tool => tool.name === 'linux_shell'), `${turn}: Linux discovery must authorize shell execution`);
      }
      if (turn === 'open') {
        const imported = toolResult(body, 'linux_import_qq_file');
        if (!imported) {
          const tool = linux.find(item => item.name === 'linux_import_qq_file');
          assert.ok(tool, 'File-free follow-up must offer the earlier QQ attachment');
          assert.match(tool.description, /资料\.zip/); assert.match(tool.description, new RegExp(String(fileMid)));
          return [deferredCall('linux_import_qq_file', { index: 1 })];
        }
        assert.equal(JSON.parse(imported.content).path, zipPath);
        assert.equal(JSON.parse(imported.content).sourceMessageId, String(fileMid));
        const shell = toolResult(body, 'linux_shell');
        if (!shell) return [deferredCall('linux_shell', { command: probeCommand })];
        assert.match(shell.content, /退出码 0[\s\S]*unzip missing; archive not extracted/);
        return finish('容器缺少 unzip，尚未解压资料.zip。');
      }
      if (turn === 'install') {
        expectContains(text, '尚未解压资料.zip');
        const shell = toolResult(body, 'linux_shell');
        if (!shell) return [deferredCall('linux_shell', { command: installCommand })];
        assert.match(shell.content, /退出码 0[\s\S]*synthetic unzip installed/);
        return finish('已核验 unzip 安装成功，资料.zip 仍待解压。');
      }
      if (turn === 'retry') {
        expectContains(text, '已核验 unzip 安装成功');
        const shell = toolResult(body, 'linux_shell');
        if (!shell) return [deferredCall('linux_shell', { command: extractCommand })];
        assert.match(shell.content, /退出码 0[\s\S]*SYNTHETIC_ZIP_PROOF/);
        return finish(verifiedReply);
      }
      if (turn === 'followup') {
        expectContains(text, '已核验解压完成');
        expectContains(text, '/workspace/unpacked/proof.txt');
        expectContains(text, 'SYNTHETIC_ZIP_PROOF');
        assert.doesNotMatch(text, new RegExp(rawOutput), 'Unsent raw tool diagnostics are deliberately turn-local');
        assert.ok(!body.messages.some(message => message.role === 'tool'), 'Raw lifecycle tool transcript must not become topic evidence');
        return finish('上轮已核验解压完成。');
      }
      if (turn === 'silent') {
        const shell = toolResult(body, 'linux_shell');
        if (!shell) return [deferredCall('linux_shell', { command: verifyCommand })];
        assert.match(shell.content, /SYNTHETIC_ZIP_PROOF/);
        assert.ok(shell.content.includes(silentOutput)); return finish();
      }
      if (turn === 'after-silent') {
        assert.doesNotMatch(text, new RegExp(rawOutput));
        assert.ok(!text.includes(silentOutput), 'An unsent verification result has no durable next-turn evidence');
        assert.ok(!body.messages.some(message => message.role === 'tool'));
        return finish('可见上下文保留了此前已发送的核验回复。');
      }
      throw new Error(`Unexpected script turn ${turn}`);
    }
    globalThis[Symbol.for(key)] = {
      spawn: (route, executable, argv, options) => {
        const child = programChild(route, argv, options, { complete, observe });
        children.add(child);
        return child;
      },
      connect: options => containerSocket(options, (request, payload) => {
        requests.push(request);
        if (request.action === 'import') {
          assert.deepEqual(payload, bytes); imports.push(request);
          return { path: zipPath };
        }
        if (request.command === installCommand) { installed = true; return { code: 0, output: 'synthetic unzip installed\n' + rawOutput }; }
        if (request.command === probeCommand) return { code: 0, output: 'unzip missing; archive not extracted' };
        if (request.command === extractCommand) {
          if (!installed) return { code: 127, output: 'unzip: command not found' };
          unpacked = true; return { code: 0, output: 'SYNTHETIC_ZIP_PROOF\n' + rawOutput };
        }
        assert.equal(request.command, verifyCommand); assert.equal(unpacked, true);
        return { code: 0, output: 'SYNTHETIC_ZIP_PROOF\n' + silentOutput };
      })
    };
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (String(url).startsWith(onebotOrigin + '/')) return realFetch(url, options);
      assert.equal(backend, 'api', 'CLI must never fall through to HTTP model completion');
      assert.equal(String(url), 'https://file-workflow.invalid/v1/chat/completions');
      const body = JSON.parse(options.body); observe('api', body);
      return Response.json({ model: 'synthetic-api', choices: [{ message: { role: 'assistant', content: null,
        tool_calls: await complete(body) } }], usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } });
    });
    t.mock.method(https, 'request', () => assert.fail('Unexpected HTTPS socket'));
    t.mock.method(http2, 'connect', () => assert.fail('Unexpected HTTP/2 socket'));
    t.mock.method(http, 'request', (options, callback) => {
      assert.equal(options.hostname, '8.8.8.8');
      const request = new EventEmitter(); request.destroy = error => request.emit('error', error);
      request.end = () => queueMicrotask(() => {
        const response = Readable.from([bytes]); response.statusCode = 200; response.headers = {};
        callback(response);
      });
      return request;
    });
    // Vector HTTP serialization has its own focused tests. This replay keeps
    // vectors configured/enabled while failing their optional service locally.
    app = createApp({ log: (...args) => logs.push(args.join(' ')), memoryV2Adapters: {
      embeddingAdapter: () => null
    } });
    app.onebot.selfInfo = { user_id: 88888, nickname: 'Synthetic bot' };
    // Keep the real event handler; schedule each complete host run explicitly so
    // debounce/recovery/proactive timers cannot race the deterministic replay.
    app.orchestrator.onIncoming = () => {};
    app.memoryV2.sync();
    const identity = { botId: '88888', kind: 'private', peerId: owner, actorId: owner };
    const ctx = app.memoryV2.context(identity);
    const source = app.memoryV2.store.recordEvent(ctx, { platformId: `seed-${owner}`,
      content: '星河灯塔 工作区 zip ' + privateMemory, occurredAt: Date.now() });
    app.memoryV2.store.reviseMemory(ctx, { sourceId: source.event_id, content: '星河灯塔 工作区 zip ' + privateMemory });
    const slotFor = mid => app.memoryV2.store.db.prepare(`SELECT r.slot_id FROM raw_events e
      JOIN topic_event_routes r USING(event_id) WHERE e.scope_id=? AND e.platform_id=?`).get(ctx.scopeId, String(mid))?.slot_id;
    function expectSlot(mid, expected) {
      const actual = slotFor(mid);
      if (actual !== expected) failures.push(`${backend}/${automaticEnabled}/${turn}: topic ${actual} differs from file topic ${expected}`);
    }
    async function wake(stage, text, segments) {
      turn = stage; currentMid = ++serial;
      const event = { post_type: 'message', message_type: 'private', user_id: Number(owner), message_id: currentMid,
        sender: { user_id: Number(owner), nickname: 'Synthetic owner' }, time: Math.floor(Date.now() / 1000),
        message: segments || [{ type: 'text', data: { text } }] };
      const previous = new Set(app.sessions.index.map(item => item.id));
      await app.onebot.onEvent(event);
      const stored = app.store.findByMid(chatKey, currentMid);
      assert.ok(stored, `${stage}: console event must reach ChatStore: ${logs.join('\n')}`);
      const start = payloads.length;
      await app.orchestrator.wake(chatKey);
      const session = app.sessions.index.find(item => !previous.has(item.id));
      assert.ok(session, `${stage}: must create an actual host session`);
      assert.equal(app.sessions.get(session.id).error, null, `${stage}: ${logs.join('\n')}`);
      assert.ok(payloads.length > start, `${stage}: selected protocol must see generation payload`);
      const expectedRounds = { ordinary: 1, file: 1, open: 4, install: 3, retry: 3, followup: 1, silent: 3, 'after-silent': 1 };
      assert.equal(payloads.length - start, expectedRounds[stage], `${stage}: discovery and execution use separate model rounds`);
      return { mid: currentMid, payload: payloads[start].body, session: app.sessions.get(session.id) };
    }

    const ordinary = await wake('ordinary', '星河灯塔');
    assert.equal(JSON.stringify(ordinary.payload.messages).includes(privateMemory), automaticEnabled,
      'The optional-memory control proves the same configuration can inject ordinary chat memories');
    const file = await wake('file', '', [{ type: 'file', data: { file_name: '%E8%B5%84%E6%96%99.zip', file_id: 'synthetic-qq-file' } }]);
    fileMid = file.mid;
    assert.equal(app.store.findByMid(chatKey, file.mid).media[0].file, '资料.zip');
    const open = await wake('open', '打开你的工作区，把zip打开啦');
    const slot = slotFor(open.mid); assert.ok(slot);
    await wake('install', 'apt install就行');
    expectSlot(currentMid, slot);
    await wake('retry', '打开啊');
    expectSlot(currentMid, slot);
    await wake('followup', '打开了吗');
    expectSlot(currentMid, slot);
    await wake('followup', '解压了吗');
    expectSlot(currentMid, slot);
    const beforeSilent = deliveries.length;
    await wake('silent', '在工作区检查文件 /workspace/unpacked/proof.txt，本轮不要发送结果');
    assert.equal(deliveries.length, beforeSilent, 'A successful tool result need not create a user-visible reply');
    const sentBefore = deliveries.length;
    await wake('after-silent', '解压了吗');
    assert.equal(deliveries.length, sentBefore + 1);
    assert.equal(imports.length, 1);
    assert.deepEqual(imports[0], { action: 'import', name: '资料.zip', size: bytes.length });
    assert.deepEqual(requests.filter(request => request.action === 'exec').map(request => request.command),
      [probeCommand, installCommand, extractCommand, verifyCommand]);
    assert.ok(deliveries.some(delivery => delivery.text === verifiedReply));
    const evidence = app.memoryV2.store.db.prepare('SELECT kind,content FROM raw_events WHERE scope_id=?').all(ctx.scopeId);
    const confirmed = evidence.filter(row => row.kind === 'assistant');
    assert.ok(confirmed.some(row => row.content === verifiedReply), 'Confirmed send must become scoped topic evidence');
    assert.ok(evidence.every(row => !row.content.includes(rawOutput) && !row.content.includes(silentOutput)),
      'Raw unsent diagnostics are not persisted as topic evidence of any kind');
    assert.equal(onebotCalls.filter(item => item.action === 'get_private_file_url').length, 1);
    assert.equal(payloads.length, 18, 'The complete replay includes one Linux discovery in each of four operational turns');
    t.diagnostic(JSON.stringify({ backend, automaticEnabled, generationPayloads: payloads.length,
      attachmentImports: imports.length, containerCommands: requests.filter(request => request.action === 'exec').length }));
    assert.deepEqual(failures, [], 'Composition regressions found after running the complete replay');
  });
}
