import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const pluginsRoot = new URL('../examples/plugins/', import.meta.url);
const pluginNames = [
  'bilibili', 'bilibili-lite', 'exchange-rate', 'gh-activity', 'hot-topics',
  'ip-info', 'rss', 'translate', 'weather'
];
const text = '正文 café Ελληνικά 中文 🙂𠮷 e\u0301\n第二行';
const plain = value => JSON.parse(JSON.stringify(value));
const frame = message => Buffer.from(`${JSON.stringify(message)}\n`, 'utf8');

// Execute only the actual stdin section: no plugin imports, startup, network or services.
function harness(name) {
  const source = readFileSync(new URL(`${name}/index.mjs`, pluginsRoot), 'utf8');
  const start = source.lastIndexOf("let buffer = '';");
  assert.ok(start >= 0, `${name}: stdin section must exist`);
  const stdin = new PassThrough();
  const sent = [];
  const calls = [];
  const pending = new Map();
  const timers = [];
  const context = vm.createContext({
    process: { stdin, exit() { assert.fail('stdin test must not exit the process'); } },
    send: message => sent.push(plain(message)),
    tools: { echo(args, context) { calls.push(plain({ args, context })); return args; } },
    pending,
    settings: {},
    setTimeout: (fn, delay) => timers.push({ fn, delay })
  });
  new vm.Script(source.slice(start), { filename: `${name}/index.mjs:stdin` }).runInContext(context);
  return { stdin, sent, calls, pending, timers, context };
}

test('inventory covers every hand-written example plugin stdin data handler', () => {
  const names = readdirSync(pluginsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .filter(name => {
      try {
        return /process\.stdin\.on\(['"]data['"]/.test(
          readFileSync(new URL(`${name}/index.mjs`, pluginsRoot), 'utf8')
        );
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
    }).sort();
  assert.deepEqual(names, [...pluginNames].sort());
});

for (const name of pluginNames) {
  test(`${name}: tool arguments survive every UTF-8 byte boundary and byte-at-a-time input`, async t => {
    const { stdin, sent, calls } = harness(name);
    t.after(() => stdin.destroy());
    const args = { text, nested: { title: text } };
    const context = { channel: 'console', sender: text };
    const bytes = frame({ id: 'echo', method: 'callTool', params: { name: 'echo', args, context } });
    for (let boundary = 1; boundary < bytes.length; boundary++) {
      stdin.write(bytes.subarray(0, boundary));
      stdin.write(bytes.subarray(boundary));
    }
    for (const byte of bytes) stdin.write(Buffer.from([byte]));
    await setImmediate();
    assert.equal(sent.length, bytes.length);
    assert.equal(calls.length, bytes.length);
    for (const reply of sent) assert.deepEqual(reply, { id: 'echo', result: args });
    for (const call of calls) {
      assert.deepEqual(call.args, args);
      if (name === 'bilibili' || name === 'bilibili-lite') assert.deepEqual(call.context, context);
    }
    t.diagnostic(`${bytes.length - 1} two-chunk byte boundaries plus one-byte chunks`);
  });

  test(`${name}: host response bodies survive every UTF-8 byte boundary`, t => {
    const { stdin, pending } = harness(name);
    t.after(() => stdin.destroy());
    const result = { body: text, title: text };
    const bytes = frame({ id: 'host', result });
    let resolved = 0;
    for (let boundary = 1; boundary < bytes.length; boundary++) {
      pending.set('host', {
        resolve(value) { assert.deepEqual(plain(value), result); resolved++; },
        reject() { assert.fail('successful host reply must resolve'); }
      });
      stdin.write(bytes.subarray(0, boundary));
      assert.equal(pending.has('host'), true, `boundary ${boundary}: wait for the newline`);
      stdin.write(bytes.subarray(boundary));
      assert.equal(pending.size, 0);
    }
    assert.equal(resolved, bytes.length - 1);
    t.diagnostic(`${bytes.length - 1} host-response byte boundaries`);
  });

  test(`${name}: coalesced lines, CRLF, malformed input and control messages retain behavior`, async t => {
    const { stdin, sent, pending, timers, context } = harness(name);
    t.after(() => stdin.destroy());
    const errors = [];
    pending.set('failure', {
      resolve() { assert.fail('host error must reject'); },
      reject(error) { errors.push({ code: error.code, message: error.message }); }
    });
    const messages = [
      { id: 'init', method: 'init', params: { settings: { text } } },
      { id: 'ping', method: 'ping' },
      { id: 'missing', method: 'callTool', params: { name: `missing-${text}` } },
      { id: 'failure', error: { code: 'E_TEST', message: text } },
      { id: 'unknown', method: 'unknown' },
      { id: 'shutdown', method: 'shutdown' }
    ];
    stdin.write(Buffer.from(`\r\n{invalid json}\nnull\n${messages.map(JSON.stringify).join('\r\n')}\r\n`));
    await setImmediate();
    assert.deepEqual(sent, [
      { id: 'init', result: { ok: true } },
      { id: 'ping', result: {} },
      { id: 'missing', error: { code: 'E_NO_TOOL', message: `没有这个工具：missing-${text}` } },
      { id: 'shutdown', result: {} }
    ]);
    assert.deepEqual(errors, [{ code: 'E_TEST', message: text }]);
    assert.equal(pending.size, 0);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].delay, 10);
    if (name !== 'rss') assert.deepEqual(plain(context.settings), { text });
  });

  test(`${name}: EOF keeps an unterminated frame unprocessed`, async t => {
    for (const suffix of [Buffer.alloc(0), Buffer.from('🙂').subarray(0, 1), Buffer.from('🙂').subarray(0, 3)]) {
      const { stdin, sent } = harness(name);
      t.after(() => stdin.destroy());
      const ended = once(stdin, 'end');
      stdin.end(Buffer.concat([
        frame({ id: 'complete', method: 'ping' }),
        Buffer.from(JSON.stringify({ id: text, method: 'ping' })),
        suffix
      ]));
      await ended;
      assert.deepEqual(sent, [{ id: 'complete', result: {} }]);
    }
  });
}
