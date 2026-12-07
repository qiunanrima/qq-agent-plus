import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { toClassicScript } from './helpers/ui-module-source.mjs';

let WindowClass;
try {
  ({ Window: WindowClass } = await import('happy-dom'));
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
}
const skip = WindowClass ? false : 'happy-dom 未安装（devDependencies）';
const settle = () => new Promise((resolve) => setImmediate(resolve));
const cases = [
  { name: 'TTS', input: 'cfg-tts-key', button: 'tts-reveal-key-btn', service: 'cfg-tts-service', base: 'cfg-tts-baseurl', a: 'siliconflow', b: 'minimax', url: /service=siliconflow/ },
  { name: 'ASR API Key', input: 'cfg-asr-key', button: 'cfg-asr-key-toggle', service: 'cfg-asr-service', base: 'cfg-asr-baseurl', a: 'groq', b: 'custom', url: /field=apiKey&slot=openai%7Ca\.example/ },
  { name: 'ASR SecretId', input: 'cfg-asr-secretid', button: 'cfg-asr-secretid-toggle', service: 'cfg-asr-service', base: 'cfg-asr-baseurl', a: 'tencent', b: 'iflytek', url: /field=secretId&slot=tencent/ },
  { name: 'ASR SecretKey', input: 'cfg-asr-secretkey', button: 'cfg-asr-secretkey-toggle', service: 'cfg-asr-service', base: 'cfg-asr-baseurl', a: 'tencent', b: 'iflytek', url: /field=secretKey&slot=tencent/ },
  { name: '图片生成', input: 'cfg-img-key', button: 'cfg-img-reveal-key-btn', service: 'cfg-img-service', base: 'cfg-img-baseurl', a: 'custom-a', b: 'custom-b', url: /host=a\.example/ }
];

// 只加载共享密钥入口及纯前端依赖；fetch 永远是延迟的假 API，无真实网络或业务服务。
function fixture(t, entry = cases[0]) {
  const window = new WindowClass({ url: 'http://127.0.0.1/' });
  t.after(() => window.happyDOM.abort());
  const { document } = window;
  const render = () => {
    document.body.innerHTML = `<select id="${entry.service}"><option>${entry.a}</option><option>${entry.b}</option></select>
      <input id="${entry.base}" value="https://a.example/v1">
      <select id="cfg-asr-mode"><option>api</option><option>local</option></select>
      <div class="field"><input id="${entry.input}" type="password" value="******">
      <button id="${entry.button}">显示</button><div id="tts-key-hint"></div></div>`;
  };
  render();
  const requests = [];
  const context = vm.createContext({
    document, location: window.location, URL,
    state: { config: { api: { provider: 'chat-a', baseUrl: 'https://chat.example/v1' } } },
    fetch: (url) => new Promise((resolve, reject) => {
      const resolveData = (data) => resolve({ ok: true, status: 200, json: async () => data });
      requests.push({
        url: String(url), reject, resolveData,
        resolve: (key) => resolveData({ apiKey: key })
      });
    })
  });
  for (const file of ['core/dom.js', 'core/constants.js', 'core/format.js', 'core/api.js', 'pages/key-toggles.js']) {
    const source = fs.readFileSync(new URL(`../ui/${file}`, import.meta.url), 'utf8');
    vm.runInContext(toClassicScript(source, file), context, { filename: file });
  }
  const bind = () => vm.runInContext('bindKeyToggles()', context);
  bind();
  const node = (id) => document.getElementById(id);
  const change = (id, value, type = 'change') => {
    node(id).value = value;
    node(id).dispatchEvent(new window.Event(type, { bubbles: true }));
  };
  return {
    window, document, requests, render, bind, node, change, context,
    get input() { return node(entry.input); },
    get button() { return node(entry.button); },
    click() { node(entry.button).click(); },
    switchTo(service, host = 'b.example') {
      change(entry.service, service);
      change(entry.base, `https://${host}/v1`, 'input');
      node(entry.input).value = '******';
    }
  };
}

function snapshot(f) {
  return [f.input.value, f.input.type, f.button.textContent, f.button.dataset.revealed, f.document.body.textContent];
}

for (const entry of cases) {
  test(`${entry.name}：A 的迟到明文/错误不能覆盖 B，B 仍可正常显示和隐藏`, { skip }, async (t) => {
    for (const failed of [false, true]) {
      const f = fixture(t, entry);
      f.click();
      assert.equal(f.requests.length, 1);
      assert.match(f.requests[0].url, entry.url);
      f.switchTo(entry.b);
      f.click();
      assert.equal(f.requests.length, 2);
      f.requests[1].resolve('key-for-b');
      await settle();
      assert.equal(f.input.value, 'key-for-b');
      const before = snapshot(f);
      if (failed) f.requests[0].reject(new Error('old-a-failure'));
      else f.requests[0].resolve('key-for-a');
      await settle();
      assert.deepEqual(snapshot(f), before);
      f.click();
      assert.equal(f.input.type, 'password');
      assert.equal(f.input.value, '******', '旧响应也不能污染 B 的明文比对缓存');
    }
  });

  test(`${entry.name}：切 A→B→A 后旧请求仍失效`, { skip }, async (t) => {
    const f = fixture(t, entry);
    f.click();
    f.switchTo(entry.b);
    f.switchTo(entry.a, 'a.example');
    const before = snapshot(f);
    f.requests[0].resolve('obsolete-a');
    await settle();
    assert.deepEqual(snapshot(f), before);
    // 若旧响应污染 revealed 缓存，这串用户输入会被当作已回读的明文、再取一次或被隐藏吞掉。
    f.change(entry.input, 'obsolete-a', 'input');
    f.click();
    f.click();
    assert.equal(f.requests.length, 1);
    assert.equal(f.input.value, 'obsolete-a');
  });

  test(`${entry.name}：直接改变地址（无事件）也拒绝旧响应`, { skip }, async (t) => {
    const f = fixture(t, entry);
    f.click();
    f.node(entry.base).value = 'https://new-host.example/v1';
    const before = snapshot(f);
    f.requests[0].resolve('old-host-key');
    await settle();
    assert.deepEqual(snapshot(f), before);
  });
}

test('待显示时再次点击取消；新一代先返回后，旧一代不能写入 DOM 或缓存', { skip }, async (t) => {
  const f = fixture(t);
  f.click();
  f.click();
  const hidden = snapshot(f);
  f.requests[0].resolve('cancelled');
  await settle();
  assert.deepEqual(snapshot(f), hidden);
  f.click();
  f.click();
  f.click();
  assert.equal(f.requests.length, 3);
  f.requests[2].resolve('latest');
  await settle();
  f.requests[1].resolve('obsolete');
  await settle();
  assert.equal(f.input.value, 'latest');
  f.click();
  assert.equal(f.input.value, '******');
});

test('用户编辑（包括改回原值）会使旧请求失效，隐藏保留新 Key', { skip }, async (t) => {
  for (const value of ['my-unsaved-key', '', '******']) {
    const f = fixture(t);
    f.click();
    f.change('cfg-tts-key', 'intermediate-edit', 'input');
    f.change('cfg-tts-key', value, 'input');
    const before = snapshot(f);
    f.requests[0].resolve('old-secret');
    await settle();
    assert.deepEqual(snapshot(f), before);
  }
  const f = fixture(t);
  f.click();
  f.requests[0].resolve('stored');
  await settle();
  f.change('cfg-tts-key', 'edited-secret', 'input');
  f.click();
  assert.equal(f.input.value, 'edited-secret');
  assert.equal(f.input.type, 'password');
});

test('重渲染/替换输入框/移除 DOM 后，旧响应不写入旧节点或新节点', { skip }, async (t) => {
  for (const kind of ['render', 'input', 'detach']) {
    const f = fixture(t);
    f.click();
    const oldInput = f.input;
    const oldButton = f.button;
    if (kind === 'render') f.render();
    if (kind === 'input') oldInput.replaceWith(oldInput.cloneNode());
    if (kind === 'detach') f.document.body.replaceChildren();
    f.bind();
    f.requests[0].resolve('detached-secret');
    await settle();
    assert.equal(oldInput.value, '******');
    assert.equal(oldInput.type, 'password');
    assert.equal(oldButton.textContent, '显示');
    if (kind !== 'detach') {
      assert.equal(f.input.value, '******');
      f.click();
      assert.equal(f.requests.length, 2, '局部重渲染只绑定一个有效点击处理器');
      f.requests[1].resolve('new-dom-key');
      await settle();
      assert.equal(f.input.value, 'new-dom-key');
    }
  }
});

test('显示成功后切服务清掉明文缓存及显示状态，用户输入不被跨服务缓存误判', { skip }, async (t) => {
  const f = fixture(t);
  f.bind();
  f.click();
  assert.equal(f.requests.length, 1, '幂等绑定');
  f.requests[0].resolve('a-secret');
  await settle();
  f.change('cfg-tts-service', cases[0].b);
  assert.equal(f.input.value, '');
  assert.equal(f.input.type, 'password');
  assert.equal(f.button.textContent, '显示');
  f.input.value = 'a-secret';
  f.click();
  f.click();
  assert.equal(f.input.value, 'a-secret');
  assert.equal(f.requests.length, 1);
});

test('设置页或凭据字段仍在 DOM 但已隐藏时，不写回明文或错误提示', { skip }, async (t) => {
  for (const kind of ['hidden', 'style', 'class', 'tab']) {
    for (const failed of [false, true]) {
      const f = fixture(t);
      f.click();
      const field = f.input.closest('.field');
      if (kind === 'hidden') field.hidden = true;
      if (kind === 'style') field.style.display = 'none';
      if (kind === 'class') field.classList.add('hidden');
      if (kind === 'tab') field.classList.add('view');
      const before = snapshot(f);
      if (failed) f.requests[0].reject(new Error('hidden-response-error'));
      else f.requests[0].resolve('hidden-response-secret');
      await settle();
      assert.deepEqual(snapshot(f), before);
    }
  }
});

test('同一服务回读失败保持隐藏并提示，空 Key 与手输 Key 的正常交互保持可用', { skip }, async (t) => {
  const f = fixture(t);
  f.click();
  f.requests[0].reject(new Error('fixture-failure'));
  await settle();
  assert.equal(f.input.value, '******');
  assert.equal(f.button.textContent, '显示');
  assert.match(f.node('tts-key-hint').textContent, /读取失败：fixture-failure/);
  f.click();
  f.requests[1].resolve('');
  await settle();
  assert.match(f.node('tts-key-hint').textContent, /还没有保存过 Key/);
  f.click();
  assert.equal(f.input.value, '******');
  f.change('cfg-tts-key', 'typed-key', 'input');
  f.click();
  assert.equal(f.input.type, 'text');
  f.click();
  assert.equal(f.input.value, 'typed-key');
  assert.equal(f.requests.length, 2);
});

test('真实 TTS 预设绑定：初始化期间归属改变会拒绝旧响应，初始化后正常显示、切家和隐藏', { skip }, async (t) => {
  const f = fixture(t);
  const source = fs.readFileSync(new URL('../ui/pages/settings-voice.js', import.meta.url), 'utf8');
  vm.runInContext(toClassicScript(source), f.context);
  // 复现 render-test 的时序：bindSettingsEvents 发起预设初始化后立即点显示，未等预设返回。
  const initialized = vm.runInContext('bindTtsControls()', f.context);
  f.node('cfg-tts-service').value = cases[0].b;
  f.click();
  assert.match(f.requests[1].url, /service=minimax/);
  f.requests[0].resolveData({ services: [
    { id: cases[0].a, provider: 'openai', hosts: ['a.example'], baseUrl: 'https://a.example/v1', models: [] },
    { id: cases[0].b, provider: 'minimax', hosts: ['b.example'], baseUrl: 'https://b.example/v1', models: [] }
  ] });
  await initialized;
  assert.equal(f.node('cfg-tts-service').value, cases[0].a);
  const before = snapshot(f);
  f.requests[1].resolve('minimax-secret');
  await settle();
  assert.deepEqual(snapshot(f), before);
  f.click();
  f.requests[2].resolve('siliconflow-secret');
  await settle();
  assert.equal(f.input.value, 'siliconflow-secret');
  f.change('cfg-tts-service', cases[0].b);
  assert.equal(f.input.value, '');
  assert.equal(f.button.textContent, '显示');
  f.click();
  f.requests[3].resolve('minimax-current-secret');
  await settle();
  assert.equal(f.input.value, 'minimax-current-secret');
  f.click();
  assert.equal(f.input.value, '******');
});
