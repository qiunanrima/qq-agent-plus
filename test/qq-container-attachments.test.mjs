import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';

const tempBase = process.platform === 'win32' && process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir();
const root = fs.mkdtempSync(path.join(tempBase, 'qq-container-attachments-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
const { containerAttachments, containerTools } = await import('../src/tools/linux-container.js');
const { extractMediaFromSegments, segmentsToText } = await import('../src/onebot/onebot.js');
const { ChatStore } = await import('../src/core/store.js');
const { SessionRegistry } = await import('../src/core/sessions.js');
const { Orchestrator } = await import('../src/core/orchestrator.js');
const { MemoryV2 } = await import('../src/memory-v2/index.js');
const { DEFAULT_CONFIG, setRuntimeConfig, getConfig } = await import('../src/core/config.js');
const config = () => ({ admin: { ownerUin: '123' }, linuxContainer: { enabled: true, allowGroup: true } });
const now = Date.now();
const attachment = (patch = {}) => ({ id: 1, mid: '-1001', ts: now - 1000, chatKey: 'private:123',
  senderId: '123', text: '[文件资料.zip]', media: [{ kind: 'file', file: '资料.zip', fileSegId: 'qq-file-1' }], ...patch });
const requestTurn = (text = '打开啊', recent = [attachment()]) => ({ chatKey: 'private:123', senders: ['123'],
  triggerEntries: [{ id: 2, mid: '1002', senderId: '123', text, ts: now, media: [] }], recentEntries: () => recent });

test('file names accept name/file_name/file, percent encoding and malformed escapes without losing file IDs', async () => {
  for (const field of ['name', 'file_name', 'file']) {
    const segments = [{ type: 'file', data: { [field]: '%E8%B5%84%E6%96%99.zip', file_id: 'native-id' } }];
    assert.equal(await segmentsToText(segments), '[文件资料.zip]');
    assert.deepEqual(extractMediaFromSegments(segments), [{ kind: 'file', file: '资料.zip', fileSegId: 'native-id', url: '' }]);
  }
  assert.equal(extractMediaFromSegments([{ type: 'file', data: { file_name: 'bad%ZZ.zip' } }])[0].file, 'bad%ZZ.zip');
  assert.deepEqual(extractMediaFromSegments([{ type: 'file', data: { file_name: 'clip%2Emp4' } }]).map(item => item.kind), ['file', 'audio', 'video']);
});

test('later short requests discover only bounded, current-chat owner files and explicit native message IDs', () => {
  for (const text of ['打开啊', '嗯嗯打开嘛', '打开看看', '我要你在容器里面解压查看这个zip']) {
    assert.equal(containerAttachments(config(), requestTurn(text), now).length, 1, text);
  }
  for (const text of ['天气怎样', '不要打开附件', '这个zip']) {
    assert.equal(containerAttachments(config(), requestTurn(text), now).length, 0, text);
  }
  const files = [attachment(), attachment({ id: 3, mid: '1003', media: [{ kind: 'file', file: 'other.zip' }] })];
  assert.deepEqual(containerAttachments(config(), requestTurn('查看消息 id: -1001 的附件', files), now).map(file => file.sourceMessageId), ['-1001']);
  assert.deepEqual(containerAttachments(config(), requestTurn('查看 MESSAGE_ID=-1001 的附件', files), now).map(file => file.sourceMessageId), ['-1001']);
  const reply = requestTurn('打开这个附件', files);
  reply.triggerEntries[0].reply = { messageId: '-1001' };
  assert.deepEqual(containerAttachments(config(), reply, now).map(file => file.sourceMessageId), ['-1001']);
  assert.equal(containerAttachments(config(), requestTurn('打开 #9999 附件', files), now).length, 0);
  for (const patch of [{ chatKey: 'group:42' }, { chatKey: 'private:456' }, { senderId: '456' },
    { ts: now - 30 * 60000 - 1 }, { ts: now + 1 }, { temporary: true }, { noStore: true },
    { text: '这条不要记 [文件资料.zip]' }, { eventKind: 'game-secret' }]) {
    assert.equal(containerAttachments(config(), requestTurn('打开啊', [attachment(patch)]), now).length, 0, JSON.stringify(patch));
  }
  assert.equal(containerAttachments(config(), { ...requestTurn(), external: true }, now).length, 0);
  assert.equal(containerAttachments(config(), { ...requestTurn(), senders: ['123', '456'] }, now).length, 0);
  assert.equal(containerAttachments(config(), { ...requestTurn(), attachmentAllowed: () => false }, now).length, 0);
  assert.equal(containerAttachments(config(), requestTurn('打开附件', Array.from({ length: 60 }, (_, id) => attachment({ id, mid: String(id) }))), now).length, 20);
});

// These are transport fakes, not test servers: every network entry point used
// below is intercepted before a socket or DNS lookup can leave this process.
function fakeTransports(t, { failDownload = false, afterDownload = () => {} } = {}) {
  const imports = [], downloads = [];
  const bytes = Buffer.from('PK\x03\x04synthetic zip');
  t.mock.method(https, 'request', () => assert.fail('Unexpected HTTPS request'));
  t.mock.method(http2, 'connect', () => assert.fail('Unexpected HTTP/2 connection'));
  t.mock.method(http, 'request', (options, callback) => {
    assert.equal(options.hostname, '8.8.8.8');
    downloads.push(options);
    const request = new EventEmitter();
    request.destroy = error => request.emit('error', error);
    request.end = () => queueMicrotask(() => {
      if (failDownload) return request.emit('error', new Error('expired synthetic URL'));
      const response = Readable.from([bytes]);
      response.statusCode = 200; response.headers = { 'content-type': 'application/zip' };
      response.on('end', afterDownload);
      callback(response);
    });
    return request;
  });
  t.mock.method(net, 'createConnection', options => {
    assert.equal(options.path, '/run/qq-agent-linux-container.sock');
    const socket = new EventEmitter();
    socket.setEncoding = () => {}; socket.setTimeout = () => {};
    let header;
    socket.write = data => {
      if (!header) { header = JSON.parse(data); assert.equal(header.action, 'import'); }
      else {
        imports.push({ header, payload: Buffer.from(data) });
        queueMicrotask(() => { socket.emit('data', JSON.stringify({ path: '/workspace/inbox/' + header.name })); socket.emit('end'); });
      }
    };
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  });
  return { imports, downloads, bytes };
}

test('import execution rechecks permissions, source availability, expiry and failed downloads', async t => {
  const fake = fakeTransports(t, { failDownload: true });
  const cfg = config(); let entries = [attachment()];
  const turn = { ...requestTurn(), recentEntries: () => entries };
  const tool = containerTools(() => cfg, turn).find(tool => tool.name === 'linux_import_qq_file');
  const ctx = { chatKey: 'private:123', onebot: { call: async () => ({ url: 'http://8.8.8.8/synthetic.zip' }) } };
  cfg.linuxContainer.enabled = false;
  assert.equal((await tool.execute(ctx, { index: 1 })).isError, true);
  cfg.linuxContainer.enabled = true;
  entries = [attachment({ ts: Date.now() - 31 * 60000 })];
  assert.equal((await tool.execute(ctx, { index: 1 })).isError, true);
  entries = [];
  assert.equal((await tool.execute(ctx, { index: 1 })).isError, true);
  entries = [attachment()];
  assert.equal((await tool.execute({ ...ctx, chatKey: 'group:42' }, { index: 1 })).isError, true);
  assert.equal((await tool.execute(ctx, { index: 0 })).isError, true);
  assert.equal((await tool.execute(ctx, { index: 1 })).isError, true);
  assert.equal(fake.downloads.length, 1);
  assert.equal(fake.imports.length, 0);
});

test('revocation during the download prevents the container write', async t => {
  let allowed = true;
  const fake = fakeTransports(t, { afterDownload: () => { allowed = false; } });
  const turn = { ...requestTurn(), attachmentAllowed: () => allowed };
  const tool = containerTools(config, turn).find(tool => tool.name === 'linux_import_qq_file');
  const result = await tool.execute({ chatKey: turn.chatKey, onebot: {
    call: async () => ({ url: 'http://8.8.8.8/synthetic.zip' })
  } }, { index: 1 });
  assert.equal(result.isError, true);
  assert.equal(fake.downloads.length, 1);
  assert.equal(fake.imports.length, 0);
});

for (const withMemory of [false, true]) test(`real API payload discovers a previous QQ file and imports via fake services (memory=${withMemory})`, async t => {
  const fake = fakeTransports(t);
  const owner = '10001', chatKey = 'private:10001';
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime.mode = 'active'; cfg.allow.private = [owner]; cfg.admin.ownerUin = owner;
  cfg.linuxContainer = { enabled: true };
  Object.assign(cfg.api, { provider: '', baseUrl: 'https://model.invalid/v1', apiKey: 'synthetic', model: 'synthetic-model' });
  cfg.codexCli.enabled = false; cfg.antigravityCli.enabled = false;
  cfg.memoryV2 = { ...cfg.memoryV2, enabled: withMemory, retrieval: { automaticEnabled: false, vectorsEnabled: false } };
  for (const key of ['sticker', 'pacing', 'humanize', 'proactive', 'plugins', 'groupGame']) cfg[key].enabled = false;
  cfg.conversation.replyGuardEnabled = false; cfg.send.typingIndicator = false;
  setRuntimeConfig(cfg);
  assert.equal(getConfig().linuxContainer.enabled, true);
  assert.equal(getConfig().admin.ownerUin, owner);
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const store = new ChatStore(0, { dataDir: dir }); const sessions = new SessionRegistry();
  const sender = { sendTextBatch: async () => ({ sent: [], failed: [] }) };
  const memory = withMemory ? new MemoryV2({ dataDir: dir, config: () => cfg, sender }) : null;
  memory?.sync();
  const onebotCalls = [];
  const runner = new Orchestrator({ store, sessions, memoryV2: memory, sender, stickers: {},
    onebot: { selfId: '888', selfNickname: 'bot', call: async (action, params) => {
      onebotCalls.push({ action, params }); return { url: 'http://8.8.8.8/synthetic.zip' };
    } } });
  t.after(async () => { await runner.abortAll(); memory?.stop(); await memory?.drain(); await sessions.drain(); memory?.close(); store.close(); });
  const add = async (mid, text, media = [], target = chatKey) => {
    if (memory && target === chatKey) await memory.handleIngress({ botId: '888', kind: 'private', peerId: owner, actorId: owner,
      platformId: mid, content: media.some(item => item.kind === 'file') ? '' : text,
      fileNames: media.filter(item => item.kind === 'file').map(item => item.file), occurredAt: Date.now() });
    return store.appendIncoming(target, { mid, text, senderId: owner, media });
  };
  const file = extractMediaFromSegments([{ type: 'file', data: { file_name: '%E8%B5%84%E6%96%99.zip', file_id: 'qq-file-1' } }]);
  await add('-1001', '[文件资料.zip]', file);
  // The file turn has already completed; a new short turn has no media.
  store.markRead(chatKey, store.recent(chatKey).map(entry => entry.id));
  await add('-999', '[文件其他会话.zip]', [{ kind: 'file', file: '其他会话.zip' }], 'private:456');
  await add('1002', '嗯嗯打开嘛');
  const payloads = []; let importedResult, expectImport = true;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(String(url), /^https:\/\/model\.invalid\//);
    const body = JSON.parse(options.body); payloads.push(body);
    const tools = body.tools.map(tool => tool.function);
    assert.ok(tools.some(tool => tool.name === 'discover_tools'), 'the actual API catalog must declare lazy discovery');
    assert.deepEqual(tools.filter(tool => tool.name.startsWith('linux_')).map(tool => tool.name).sort(),
      ['linux_find_workspace_files', 'linux_read_workspace_material'], 'Only the two authorized read-only Linux tools stay resident');
    const discoveryIds = new Set(body.messages.flatMap(message => message.role === 'assistant' ? message.tool_calls || [] : [])
      .filter(call => call.function.name === 'discover_tools' && JSON.parse(call.function.arguments).group === 'linux')
      .map(call => call.id));
    const discovery = body.messages.filter(message => message.role === 'tool' && discoveryIds.has(message.tool_call_id)).at(-1);
    if (!discovery) {
      return Response.json({ choices: [{ message: { tool_calls: [{ id: `synthetic-discovery-${payloads.length}`, type: 'function',
        function: { name: 'discover_tools', arguments: '{"group":"linux"}' } }] } }], usage: { total_tokens: 1 } });
    }
    const discoveredTools = JSON.parse(discovery.content).tools;
    assert.ok(discoveredTools.some(tool => tool.name === 'linux_shell'), 'the authorized Linux catalog must be returned');
    const tool = discoveredTools.find(tool => tool.name === 'linux_import_qq_file');
    if (!expectImport) {
      assert.equal(tool, undefined, 'live no-store policy must remove the archived file from the actual API catalog');
      return Response.json({ choices: [{ message: { tool_calls: [{ id: 'privacy-done', type: 'function',
        function: { name: 'finish', arguments: '{"summary":"privacy verified"}' } }] } }], usage: { total_tokens: 1 } });
    }
    assert.ok(tool, 'Linux discovery must contain the import tool after a file-free follow-up: ' + discoveredTools.map(tool => tool.name).join(','));
    assert.match(tool.description, /-1001/); assert.match(tool.description, /资料.zip/);
    assert.doesNotMatch(tool.description, /其他会话/);
    const result = body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'synthetic-import');
    const name = result ? 'finish' : 'discover_tools';
    if (result) importedResult = result.content;
    return Response.json({ choices: [{ message: { tool_calls: [{ id: result ? 'done' : 'synthetic-import', type: 'function',
      function: { name, arguments: JSON.stringify(result ? { summary: 'import verified' } : {
        tool: 'linux_import_qq_file', args: { index: 1 }
      }) } }] } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  });
  await runner.wake(chatKey);
  assert.equal(payloads.length, 3, 'discover Linux, execute the discovered import, then finish');
  assert.match(String(importedResult), /workspace\/inbox\/资料.zip/);
  assert.match(String(importedResult), /sourceMessageId/);
  assert.deepEqual(onebotCalls, [{ action: 'get_private_file_url', params: { user_id: Number(owner), file_id: 'qq-file-1' } }]);
  assert.deepEqual(fake.imports, [{ header: { action: 'import', name: '资料.zip', size: fake.bytes.length }, payload: fake.bytes }]);
  if (memory) {
    const identity = { botId: '888', kind: 'private', peerId: owner, actorId: owner };
    const ctx = memory.context(identity);
    const source = memory.store.db.prepare('SELECT * FROM raw_events WHERE scope_id=? AND platform_id=?').get(ctx.scopeId, '-1001');
    assert.equal(source.content, '[文件资料.zip]', 'a real file-only ingress must have verified filename evidence');
    memory.store.setNoStore(ctx, '资料.zip');
    expectImport = false;
    await add('1003', '再看看附件');
    await runner.wake(chatKey);
    assert.equal(payloads.length, 5, 'the no-store follow-up discovers the filtered Linux catalog before finishing');
    assert.equal(fake.imports.length, 1);
    cfg.memoryV2.enabled = false;
    setRuntimeConfig(cfg); memory.sync();
    await add('1006', '打开附件');
    await runner.wake(chatKey);
    assert.equal(payloads.length, 7, 'no-store restrictions must survive discovery after disabling memory runtime');
    assert.equal(fake.imports.length, 1);
    for (const [platformId, content, fileNames] of [['1004', '', ['资料.zip']], ['1005', '这条不要记', ['temporary.zip']]]) {
      const result = await memory.handleIngress({ ...identity, platformId, content, fileNames });
      assert.equal(result?.handled, true);
      assert.equal(memory.store.db.prepare('SELECT 1 FROM raw_events WHERE scope_id=? AND platform_id=?').get(ctx.scopeId, platformId), undefined);
    }
  }
});
