import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { toClassicScript } from './helpers/ui-module-source.mjs';
import { sessionHistoryFixtures, topicHistoryText, continuationText, privateTexts } from './fixtures/session-history.mjs';

let Window;
try { ({ Window } = await import('happy-dom')); }
catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.startsWith("Cannot find package 'happy-dom'")) throw error;
}
const options = { skip: Window ? false : 'happy-dom 未安装（--omit=dev 环境按约定跳过）' };

function fixture(t) {
  const window = new Window();
  t.after(() => window.happyDOM.close());
  const state = { sessionInspectorTab: 'input' };
  const context = vm.createContext({ state });
  // Execute the real inspector and its real escaping/formatting dependencies.
  // The browser spec separately exercises ESM loading and bound click handlers.
  for (const file of ['core/dom.js', 'core/format.js', 'pages/sessions.js']) {
    const source = fs.readFileSync(new URL(`../ui/${file}`, import.meta.url), 'utf8');
    new vm.Script(toClassicScript(source, file), { filename: `ui/${file}` }).runInContext(context);
  }
  const render = vm.runInContext('renderSessionContextInspector', context);
  return (session, tab = 'input') => {
    state.sessionInspectorTab = tab;
    window.document.body.innerHTML = render(session);
    return window.document.querySelector('.context-inspector');
  };
}

test('session inspector distinguishes prompt history, trigger-inclusive state and lifecycle continuation', options, t => {
  const render = fixture(t), { topic, continuation } = sessionHistoryFixtures();
  const panel = render(continuation);
  const summary = panel.querySelector('.context-request-summary').textContent;
  assert.match(summary, /提示词历史 3 条 · 生命周期续接 2 条/);
  assert.doesNotMatch(summary, /提示词历史 7 条/);
  assert.equal(panel.querySelector('[data-context-tab="injected"]').textContent, '生命周期续接 · 2');
  assert.ok(panel.querySelector('.context-tab-body').textContent.includes(topicHistoryText));
  assert.ok(render(continuation, 'injected').querySelector('.context-tab-body').textContent.includes(continuationText));
  const empty = render(topic, 'injected');
  assert.match(empty.querySelector('.context-request-summary').textContent, /提示词历史 3 条 · 生命周期续接 0 条/);
  assert.match(empty.querySelector('.context-empty').textContent, /没有续接上一生命周期的消息。会话历史可在完整输入中查看/);
  assert.ok(render(topic, 'input').querySelector('.context-tab-body').textContent.includes(topicHistoryText));
});

test('old sessions show unrecorded prompt history; explicitly recorded zero stays zero', options, t => {
  const render = fixture(t), { legacy } = sessionHistoryFixtures();
  const summary = render(legacy).querySelector('.context-request-summary').textContent;
  assert.match(summary, /提示词历史 未记录 · 生命周期续接 0 条/);
  assert.doesNotMatch(summary, /提示词历史 (?:0|9) 条/);
  assert.match(render({ ...legacy, promptHistoryCount: 0 }).querySelector('.context-request-summary').textContent,
    /提示词历史 0 条 · 生命周期续接 0 条/);
});

test('private session inspector hides history counts and bodies in every context tab', options, t => {
  const render = fixture(t), { privateSession } = sessionHistoryFixtures();
  for (const tab of ['injected', 'input', 'reasoning']) {
    const panel = render(privateSession, tab);
    assert.match(panel.querySelector('.context-request-summary').textContent, /历史正文已隐藏/);
    assert.doesNotMatch(panel.querySelector('.context-request-summary').textContent, /提示词历史|生命周期续接 \d/);
    assert.match(panel.querySelector('.context-empty').textContent, /私有上下文，正文已隐藏/);
    assert.equal(panel.querySelector('[data-context-tab="injected"]').textContent, '生命周期续接 · 已隐藏');
    for (const secret of privateTexts) assert.ok(!panel.outerHTML.includes(secret), `${tab} leaked ${secret}`);
    assert.equal(panel.querySelector('.context-raw-json'), null);
  }
});
