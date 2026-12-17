import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { resolveVideoQuery } from '../examples/plugins/bilibili/video-ref.mjs';

const source = fs.readFileSync(new URL('../examples/plugins/bilibili/index.mjs', import.meta.url), 'utf8')
  .replace(/^import .+;\r?$/gm, '');
const BVID = 'BV1xx411c7mD';
const SUBTITLE_URL = 'https://aisubtitle.hdslb.com/subtitle/test.json';
const subtitleBody = [
  { from: 0.25, to: 1.5, content: '第一句。' },
  { from: 2.75, to: 4, content: '第二句。' }
];

// 在独立 VM 中运行原插件；所有宿主 HTTP 都经 fake fetch，媒体/ASR 也只返回桩数据。
// 不加载 PluginHost，不连接真实 B 站、模型、ASR 或本地网络服务器。
function setup({ subtitle = { body: subtitleBody }, asrForRead = true } = {}) {
  const requests = [], capabilities = [], delays = [], unexpected = [];
  let overrideResponse;
  const fakeFetch = async (url, options) => {
    requests.push({ url, ...options });
    if (overrideResponse !== undefined) return overrideResponse.clone();
    const parsed = new URL(url);
    const reply = (data) => Response.json({ code: 0, data });
    if (url === SUBTITLE_URL) return Response.json(subtitle);
    switch (parsed.pathname) {
      case '/x/web-interface/view':
        return reply({ aid: 170001, bvid: BVID, cid: 42, title: '字幕测试', duration: 120, owner: {}, stat: {}, pages: [] });
      case '/x/web-interface/nav':
        return reply({ wbi_img: {
          img_url: 'https://i0.hdslb.com/abcdefghijklmnopqrstuvwxyz123456.png',
          sub_url: 'https://i0.hdslb.com/123456abcdefghijklmnopqrstuvwxyz.png'
        } });
      case '/x/player/wbi/v2':
        return reply({ subtitle: { subtitles: [
          { lan: 'ai-zh', lan_doc: '中文（自动生成）', subtitle_url: SUBTITLE_URL.replace('https:', '') }
        ] } });
      case '/x/player/wbi/playurl':
        return reply({ dash: { audio: [{ bandwidth: 1, baseUrl: 'https://media.invalid/audio.m4s' }] } });
      case '/x/v1/dm/list.so':
        return new Response('<i></i>');
      case '/x/v2/reply':
        return reply({ replies: [] });
      default:
        unexpected.push(url);
        throw new Error(`未预期的 fake fetch：${url}`);
    }
  };
  let plugin;
  const fakeProcess = {
    stdin: { on() {}, setEncoding() {} },
    stdout: { write(line) {
      const request = JSON.parse(line);
      capabilities.push(request.method);
      Promise.resolve().then(async () => {
        switch (request.method) {
          case 'cap.secrets.get': return { values: {} };
          case 'cap.http.request': {
            const response = await fakeFetch(request.params.url, request.params);
            return { status: response.status, body: await response.text() };
          }
          case 'cap.media.probe': return {};
          case 'cap.asr.transcribe': return { text: '桩语音转写', seconds: 120 };
          default:
            unexpected.push(request.method);
            throw new Error(`未预期的宿主能力：${request.method}`);
        }
      }).then(
        result => plugin.reply(request.id, result),
        error => plugin.reply(request.id, null, error)
      );
      return true;
    } }
  };
  plugin = vm.runInNewContext(`${source}\n({
    httpJson, read: tools.read,
    configure(value) { settings = value; },
    reply(id, result, error) {
      const entry = pending.get(id);
      pending.delete(id);
      if (error) entry.reject(error); else entry.resolve(result);
    }
  })`, {
    crypto, resolveVideoQuery, process: fakeProcess, URL, URLSearchParams, Buffer,
    setTimeout(fn, ms) { delays.push(ms); queueMicrotask(fn); }
  });
  plugin.configure({ asrForRead });
  return {
    ...plugin, requests, capabilities, delays, unexpected,
    respondWith(response) { overrideResponse = response; }
  };
}

test('read 接受无 code 的字幕 JSON，保留正文和时间戳，完全跳过媒体与 ASR', async () => {
  const plugin = setup();
  const result = await plugin.read({ bvid: BVID });
  assert.equal(result.transcript, '第一句。第二句。');
  assert.equal(result.transcriptSource, '字幕（中文（自动生成））');
  assert.deepEqual(JSON.parse(JSON.stringify(result.transcriptTimed)), [
    { at: 250, text: '第一句。' }, { at: 2750, text: '第二句。' }
  ]);
  assert.equal(result.transcriptNote, undefined);
  assert.equal(plugin.requests.filter(request => request.url === SUBTITLE_URL).length, 1);
  assert.equal(plugin.requests.some(request => request.url.includes('/playurl')), false);
  assert.equal(plugin.capabilities.some(method => /cap\.(media|asr)\./.test(method)), false);
  assert.deepEqual(plugin.unexpected, []);
});

test('业务信封仍校验 code，保留 allowCodes 与风控重试', async () => {
  for (const code of [0, '0', -101, -403, -352]) {
    const plugin = setup();
    plugin.respondWith(Response.json({ code, data: { marker: true } }));
    if (Number(code) === 0 || code === -101) {
      const result = await plugin.httpJson('https://api.bilibili.com/test', { allowCodes: [-101] });
      assert.equal(result.data.marker, true);
      assert.equal(plugin.requests.length, 1);
    } else {
      await assert.rejects(() => plugin.httpJson('https://api.bilibili.com/test'), new RegExp(`code=${code}`));
      assert.equal(plugin.requests.length, code === -352 ? 3 : 1);
    }
    assert.deepEqual(plugin.delays, code === -352 ? [2500, 5000] : []);
    assert.deepEqual(plugin.unexpected, []);
  }
});

test('业务接口不因字幕豁免而接受缺 code 或非法业务码/顶层结构', async () => {
  for (const value of [
    { body: subtitleBody }, {}, null, [], 0, 'text',
    ...[null, false, true, '', ' ', 'invalid', [], {}, 0.5].map(code => ({ code, data: {} }))
  ]) {
    const plugin = setup();
    plugin.respondWith(Response.json(value));
    await assert.rejects(() => plugin.httpJson('https://api.bilibili.com/test'), /结构无效/);
    assert.equal(plugin.requests.length, 1);
  }
});

test('字幕模式仍拒绝显式非零 code，显式零 code 可兼容', async () => {
  for (const code of [0, '0', -101, -403, '-400']) {
    const plugin = setup();
    plugin.respondWith(Response.json({ code, body: subtitleBody }));
    if (Number(code) === 0) {
      const result = await plugin.httpJson(SUBTITLE_URL, { responseType: 'subtitle' });
      assert.equal(result.body[0].content, '第一句。');
    } else {
      await assert.rejects(() => plugin.httpJson(SUBTITLE_URL, { responseType: 'subtitle' }), new RegExp(`code=${code}`));
    }
    assert.equal(plugin.requests.length, 1);
  }
});

test('字幕模式拒绝非法正文、条目、时间戳和伪造业务码', async () => {
  const invalid = [
    null, [], 'text', {}, { code: 0, data: { body: subtitleBody } },
    ...[null, {}, 'text', [null], [[]], [{}], [{ from: 0, content: 1 }],
      [{ from: '0', content: 'x' }], [{ from: -1, content: 'x' }],
      [{ from: 1, to: 0, content: 'x' }], [{ from: 0, to: '1', content: 'x' }]
    ].map(body => ({ body })),
    ...[null, false, '', 'invalid', []].map(code => ({ code, body: subtitleBody }))
  ];
  for (const value of invalid) {
    const plugin = setup();
    plugin.respondWith(Response.json(value));
    await assert.rejects(() => plugin.httpJson(SUBTITLE_URL, { responseType: 'subtitle' }), /结构无效/);
    assert.equal(plugin.requests.length, 1);
  }
});

test('字幕仍校验 HTTP 状态与 JSON 语法，asText 保持直通', async () => {
  for (const [response, expected] of [
    [new Response('{}', { status: 403 }), /HTTP 403/],
    [new Response('<html>not JSON</html>'), /不是 JSON/]
  ]) {
    const plugin = setup();
    plugin.respondWith(response);
    await assert.rejects(() => plugin.httpJson(SUBTITLE_URL, { responseType: 'subtitle' }), expected);
    assert.equal(plugin.requests.length, 1);
  }
  const plugin = setup();
  plugin.respondWith(new Response('<i></i>'));
  assert.equal(await plugin.httpJson('https://api.bilibili.com/x/v1/dm/list.so', { asText: true }), '<i></i>');
});

test('空字幕及非法字幕继续按既有设置走 fake ASR，关闭 ASR 时保留字幕错误', async () => {
  for (const subtitle of [{ body: [] }, { body: [null] }, { code: -403, body: subtitleBody }]) {
    const plugin = setup({ subtitle });
    const result = await plugin.read({ bvid: BVID });
    assert.equal(result.transcript, '桩语音转写');
    assert.match(result.transcriptSource, /语音转写/);
    assert.equal(plugin.capabilities.filter(method => method === 'cap.asr.transcribe').length, 1);
    assert.deepEqual(plugin.unexpected, []);
  }
  const plugin = setup({ subtitle: { body: [null] }, asrForRead: false });
  const result = await plugin.read({ bvid: BVID });
  assert.equal(result.transcript, undefined);
  assert.match(result.transcriptNote, /字幕 JSON 结构无效/);
  assert.equal(plugin.capabilities.some(method => /cap\.(media|asr)\./.test(method)), false);
  assert.deepEqual(plugin.unexpected, []);
});
