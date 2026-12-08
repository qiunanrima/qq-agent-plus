import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { findUndefinedCalls } from '../src/core/undefined-calls.js';

const missing = source => [...findUndefinedCalls(source).keys()];

test('scan resolves imports, parameters, aliases, nested destructuring, defaults and rest bindings', () => {
  assert.deepEqual(missing(`
    import imported, { readFile as renamed } from 'node:fs';
    function run(callback, { nested: { execute = imported }, ...options }, [first, ...rest]) {
      callback(); execute(); renamed(); first(); options.run(); rest[0]();
      return ({ finish: done = callback } = {}) => done();
    }
    const invoke = async ({ launch = imported } = {}, ...args) => { launch(); args[0](); };
    class Client { call({ send }) { send(); } }
    const { read, nested: [write] } = imported;
    read(); write();
  `), []);
});

test('scan resolves closure, catch, loop, function and class bindings', () => {
  assert.deepEqual(missing(`
    function outer(callback) {
      function inner() { callback(); inner(); }
      const recurse = function named() { named(); };
      const Class = class Named { static make() { return new Named(); } };
      try { inner(); recurse(); new Class(); } catch (recover) { recover(); }
      for (const { run } of []) run();
      for (let next of []) { (() => next())(); }
      hoisted(); function hoisted() {}
    }
  `), []);
});

test('scan does not let declarations in sibling or nested scopes hide unresolved calls', () => {
  assert.deepEqual(missing(`
    function declaredOnlyHere(hidden) { hidden(); }
    function sibling() { hidden(); }
    { const blockOnly = () => {}; blockOnly(); }
    blockOnly();
    try {} catch (recover) { recover(); }
    recover();
    const local = function named() { named(); };
    named();
    const localClass = class Named { static make() { new Named(); } };
    new Named();
  `), ['hidden', 'blockOnly', 'recover', 'named', 'Named']);
});

test('scan checks parameter initializer scope separately from function-body declarations', () => {
  assert.deepEqual(missing(`
    function run({ execute = missingDefault() } = {}, value = bodyOnly()) {
      function bodyOnly() {}
      execute(); bodyOnly();
    }
  `), ['missingDefault', 'bodyOnly']);
});

test('scan ignores literal text and member/method names but scans interpolations and optional calls', () => {
  const source = [
    '// commentCall()',
    'const text = "stringCall()"; const regex = /regexCall\\(\\)/;',
    'const object = { method() {}, async other() {} }; object.member(); object?.other();',
    'const template = `literalCall() ${interpolated()} ${optional?.()}`;',
    'new MissingConstructor();',
    'interpolated();'
  ].join('\r\n');
  assert.deepEqual([...findUndefinedCalls(source)], [
    ['interpolated', 4], ['optional', 4], ['MissingConstructor', 5]
  ]);
});

test('scan recognizes Node/ECMAScript globals and never implicitly ignores project callback names', () => {
  assert.deepEqual(missing(`
    setTimeout(() => {}); clearImmediate(setImmediate(() => {}));
    new URL('https://example.invalid'); new Proxy({}, {}); new Map();
    fetch('https://example.invalid'); structuredClone({}); Buffer.from('');
    resolve(); Agent(); fn(); send(); require('module');
  `), ['resolve', 'Agent', 'fn', 'send', 'require']);
  assert.deepEqual([...findUndefinedCalls('allowed(); stillMissing();', { ignore: new Set(['allowed']) })], [['stillMissing', 1]]);
});

test('scan fails on malformed source instead of reporting it as clean', () => {
  assert.throws(() => findUndefinedCalls('function broken( {'), SyntaxError);
});

test('strict CLI recursively reports real missing calls, honors explicit ignores and rejects parse errors', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-ops-scan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const nested = path.join(dir, 'nested');
  fs.mkdirSync(nested);
  const file = path.join(nested, 'fixture.js');
  fs.writeFileSync(file, 'export function bound({ callback }) { callback(); }\ncallback();\n');
  const run = (...args) => spawnSync(process.execPath, ['src/ops.js', 'scan', dir, ...args], { encoding: 'utf8' });
  const strict = run('--strict');
  assert.equal(strict.status, 1, strict.stderr);
  assert.match(strict.stdout, /nested\/fixture\.js → callback\(第2行\)/u);
  assert.match(strict.stdout, /可疑未定义调用点: 1/u);
  assert.equal(run().status, 0, 'ordinary scan reports without blocking');
  assert.equal(run('--strict', '--ignore=callback').status, 0);
  assert.equal(run('--strict', '--ignore=callback', '--no-ignore').status, 1);
  fs.writeFileSync(file, 'function broken( {');
  for (const strictMode of [false, true]) {
    const log = path.join(dir, `scan-${strictMode}.log`);
    const invalid = run(...(strictMode ? ['--strict'] : []), `--log=${log}`);
    assert.equal(invalid.status, strictMode ? 1 : 0, invalid.stderr);
    assert.match(invalid.stdout, /扫描失败.*fixture\.js/u);
    assert.match(invalid.stdout, /语法解析失败: 1/u);
    assert.match(invalid.stdout, /可疑未定义调用点: 0/u, 'strict failure must be caused by the syntax error alone');
    assert.match(fs.readFileSync(log, 'utf8'), /扫描失败.*fixture\.js/u);
  }
  fs.writeFileSync(path.join(dir, 'valid.js'), 'stillMissing();');
  const continued = run();
  assert.equal(continued.status, 0, continued.stderr);
  assert.match(continued.stdout, /valid\.js → stillMissing\(第1行\)/u, 'syntax errors must not stop other files being scanned');
});

test('ordinary and strict CLI scans still fail on IO and unknown errors', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-ops-scan-errors-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(dir, 'fixture.js');
  fs.writeFileSync(file, '');
  const opsUrl = pathToFileURL(path.resolve('src/ops.js')).href;
  for (const errorType of ['io', 'unknown']) {
    for (const strictMode of [false, true]) {
      // Inject only the fixture read: this works without OS-specific permission
      // semantics and proves an unrelated SyntaxError is not a parser finding.
      const script = `
        import fs from 'node:fs';
        const read = fs.readFileSync;
        fs.readFileSync = function (target, ...args) {
          if (target === ${JSON.stringify(file)}) {
            throw ${errorType === 'io' ? "Object.assign(new Error('Synthetic read failure'), { code: 'EACCES' })" : "new SyntaxError('Synthetic internal failure')"};
          }
          return read.call(this, target, ...args);
        };
        process.argv = ${JSON.stringify([process.execPath, 'src/ops.js', 'scan', dir, ...(strictMode ? ['--strict'] : [])])};
        await import(${JSON.stringify(opsUrl)});
      `;
      const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8' });
      assert.equal(result.status, 1, `${errorType}, strict=${strictMode}: ${result.stderr}`);
      assert.match(result.stderr, /ops 执行失败.*扫描失败/u);
      assert.match(result.stderr, errorType === 'io' ? /Synthetic read failure/u : /Synthetic internal failure/u);
    }
  }
});
