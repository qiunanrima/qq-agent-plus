import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { autoUpdatePaths, readAutoUpdateState } from '../src/auto-update.js';

const runner = path.resolve(import.meta.dirname, '../scripts/auto-update.mjs');
const revision = 'c'.repeat(40);

function fixture(t, nested = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-update-work-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appDir = path.join(root, 'app');
  const dataDir = nested ? path.join(appDir, 'data') : path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(appDir, { recursive: true });
  return { root, appDir, dataDir };
}

function overlaps(first, second) {
  const inside = (root, child) => {
    const relative = path.relative(root, child);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative));
  };
  return inside(first, second) || inside(second, first);
}

test('nested data relocates only workRoot; persistent state, locks and Git cache retain their paths', (t) => {
  const { appDir, dataDir } = fixture(t);
  const legacy = autoUpdatePaths(dataDir);
  const actual = autoUpdatePaths(dataDir, appDir);
  assert.equal(overlaps(actual.workRoot, appDir), false);
  assert.equal(path.dirname(actual.workRoot), path.dirname(fs.realpathSync(appDir)));
  assert.deepEqual({ ...actual, workRoot: legacy.workRoot }, legacy);
  assert.equal(fs.existsSync(actual.workRoot), false, 'path lookup must not create directories');
});

test('external data keeps the existing update-work layout, including similar app path prefixes', (t) => {
  const { root, appDir, dataDir } = fixture(t, false);
  assert.deepEqual(autoUpdatePaths(dataDir, appDir), autoUpdatePaths(dataDir));
  const similarPrefix = path.join(root, 'app-data');
  assert.equal(autoUpdatePaths(similarPrefix, appDir).workRoot, path.join(similarPrefix, 'update-work'));
});

test('workRoot cannot contain the installation either', (t) => {
  const { dataDir } = fixture(t, false);
  const appDir = path.join(dataDir, 'update-work', 'installed');
  fs.mkdirSync(appDir, { recursive: true });
  assert.equal(overlaps(autoUpdatePaths(dataDir, appDir).workRoot, appDir), false);
});

function linkDirectory(t, target, link) {
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
    t.skip(`directory links unavailable: ${error.code}`);
    return false;
  }
}

test('physical paths detect nested data and unsafe workRoot symlinks', (t) => {
  const { root, appDir, dataDir } = fixture(t);
  const alias = path.join(root, 'external-looking-data');
  if (!linkDirectory(t, dataDir, alias)) return;
  const actual = autoUpdatePaths(alias, appDir);
  assert.equal(overlaps(actual.workRoot, fs.realpathSync(appDir)), false);
  if (!linkDirectory(t, appDir, actual.workRoot)) return;
  assert.throws(() => autoUpdatePaths(alias, appDir), /work directory must be separate/);
});

test('an installation symlink selects the physical installation sibling', (t) => {
  const { root, appDir, dataDir } = fixture(t);
  const alias = path.join(root, 'app-alias');
  if (!linkDirectory(t, appDir, alias)) return;
  assert.equal(autoUpdatePaths(dataDir, alias).workRoot, autoUpdatePaths(dataDir, appDir).workRoot);
});

// Run the real updater with an import preload. Every Git/npm/tar/deploy command
// and fetch is intercepted; only candidate Node tests/syntax checks run for real.
// This works on Windows too and never contacts GitHub, systemd or a real service.
const PRELOAD = String.raw`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const f = JSON.parse(fs.readFileSync(process.env.QQ_UPDATE_WORK_FIXTURE, 'utf8'));
const realSpawn = cp.spawnSync;
const realRm = fs.rmSync;
const record = (value) => fs.appendFileSync(f.audit, JSON.stringify(value) + '\n');
const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
fs.rmSync = (target, options) => {
  if (path.dirname(String(target)) === f.workRoot) {
    record({ removal: path.basename(String(target)), locked: fs.existsSync(f.lock) });
  }
  return realRm(target, options);
};
cp.spawnSync = (binary, args, options) => {
  if (binary === 'git') {
    if (args.includes('init')) { fs.mkdirSync(f.repository, { recursive: true }); return ok(); }
    if (args.includes('remote')) return ok(args.at(-1) === 'remote' ? 'origin\n' : '');
    if (args.includes('ls-remote')) return f.transport === 'api'
      ? { status: 1, stdout: '', stderr: 'git unavailable in fixture' }
      : ok(f.revision + '\trefs/heads/main\n');
    if (args.includes('fetch') || args.includes('cat-file')) return ok();
    if (args.includes('rev-parse')) return ok(f.revision + '\n');
    if (args.includes('checkout')) {
      fs.cpSync(f.candidate, args[args.indexOf('--work-tree') + 1], { recursive: true });
      return ok();
    }
    throw new Error('Unexpected fake git command: ' + args.join(' '));
  }
  if (binary === f.npm) return f.fail === 'npm'
    ? { status: 1, stdout: '', stderr: 'fixture npm failure' } : ok();
  if (binary === 'tar') {
    if (args[0] === '-tzf') return ok('candidate/package.json\n');
    if (args[0] === '-tvzf') return ok('-rw------- candidate/package.json\n');
    if (args[0] === '-xzf') {
      fs.cpSync(f.candidate, args[args.indexOf('-C') + 1], { recursive: true });
      return ok();
    }
  }
  if (binary === '/bin/bash') {
    const source = fs.realpathSync(options.cwd);
    const install = fs.realpathSync(f.appDir);
    // Same two nesting directions as deploy.sh; never relax the real guard.
    assert.ok(source !== install && !source.startsWith(install + path.sep)
      && !install.startsWith(source + path.sep));
    assert.equal(args[args.indexOf('--install-dir') + 1], f.appDir);
    assert.equal(args[args.indexOf('--data-dir') + 1], f.dataDir);
    assert.equal(fs.existsSync(path.join(source, '.auto-update-test-data')), false);
    assert.equal(fs.existsSync(path.join(source, '.auto-update-test-tmp')), false);
    record({ deployed: source, locked: fs.existsSync(f.lock) });
    return f.fail === 'deploy'
      ? { status: 1, stdout: '', stderr: 'fixture deploy failure' } : ok();
  }
  if (binary === process.execPath && (args.includes('--test') || args.includes('--check'))) {
    return realSpawn(binary, args, options);
  }
  throw new Error('Unexpected external command: ' + binary);
};
syncBuiltinESMExports();
globalThis.fetch = async (url) => {
  const pathname = new URL(url).pathname;
  if (pathname.endsWith('/releases/latest')) return Response.json({
    tag_name: 'v99.0.0', draft: false, prerelease: false,
    published_at: '2026-12-01T00:00:00Z', html_url: 'https://example.invalid/release'
  });
  if (pathname.includes('/compare/')) return Response.json({ status: 'ahead', commits: [] });
  if (pathname.includes('/commits/')) return Response.json({ sha: f.revision });
  if (pathname.includes('/tar.gz/')) return new Response('fake archive');
  if (pathname === '/api/auto-update/notify-pending') return Response.json({ ok: true });
  throw new Error('Unexpected fetch (network disabled): ' + url);
};
`;

function seedRunner(t, { nested = true, transport = 'git', fail = '' } = {}) {
  const f = fixture(t, nested);
  Object.assign(f, autoUpdatePaths(f.dataDir, f.appDir), { revision, transport, fail });
  f.audit = path.join(f.root, 'audit.jsonl');
  f.candidate = path.join(f.root, 'candidate');
  f.npm = path.join(f.root, 'fake-npm');
  fs.writeFileSync(f.npm, 'intercepted');
  for (const directory of ['src', 'scripts', 'test']) {
    fs.mkdirSync(path.join(f.candidate, directory), { recursive: true });
  }
  fs.writeFileSync(path.join(f.candidate, 'package.json'), JSON.stringify({ name: 'qq-agent-plus', type: 'module' }));
  for (const file of ['package-lock.json', 'deploy.sh', 'src/server.js', 'scripts/auto-update.mjs']) {
    fs.writeFileSync(path.join(f.candidate, file), '');
  }
  fs.writeFileSync(path.join(f.candidate, 'test/candidate.test.mjs'),
    "import { test } from 'node:test'; test('candidate', () => {});\n");
  fs.writeFileSync(path.join(f.appDir, 'package.json'), JSON.stringify({ version: '0.1.0' }));
  fs.writeFileSync(path.join(f.appDir, '.deployment.json'), JSON.stringify({
    root: f.appDir, data: f.dataDir, service: 'qq-agent-test'
  }));
  fs.writeFileSync(path.join(f.dataDir, 'config.json'), JSON.stringify({
    admin: { ownerUin: '900001' },
    server: { host: '127.0.0.1', port: 3210 },
    autoUpdate: { enabled: true, networkRetries: 0,
      repository: 'https://github.com/example/qq-agent.git', branch: 'main' }
  }));
  fs.writeFileSync(path.join(f.dataDir, 'deployed-revision'), 'a'.repeat(40));
  fs.mkdirSync(f.workRoot, { recursive: true });
  for (const name of ['checkout-old', 'checkout-recent']) fs.mkdirSync(path.join(f.workRoot, name));
  const ancient = new Date(Date.now() - 7 * 3600 * 1000);
  fs.utimesSync(path.join(f.workRoot, 'checkout-old'), ancient, ancient);
  fs.writeFileSync(path.join(f.workRoot, 'source-aaaaaaaaaaaa.tar.gz'), 'stale archive');
  fs.writeFileSync(path.join(f.workRoot, 'keep.txt'), 'unrelated');
  if (nested) {
    fs.mkdirSync(autoUpdatePaths(f.dataDir).workRoot);
    fs.writeFileSync(path.join(autoUpdatePaths(f.dataDir).workRoot, 'keep.txt'), 'legacy work');
  }
  const preload = path.join(f.root, 'preload.mjs');
  fs.writeFileSync(preload, PRELOAD);
  const fixtureFile = path.join(f.root, 'fixture.json');
  fs.writeFileSync(fixtureFile, JSON.stringify(f));
  return { ...f, run: () => spawnSync(process.execPath, [
    '--import', pathToFileURL(preload).href, runner,
    '--app-dir', f.appDir, '--data-dir', f.dataDir, '--service', 'qq-agent-test'
  ], { encoding: 'utf8', timeout: 20000,
    env: { ...process.env, QQ_UPDATE_WORK_FIXTURE: fixtureFile, QQ_AGENT_UPDATE_NPM: f.npm }
  }) };
}

for (const options of [
  { nested: true, transport: 'git' },
  { nested: true, transport: 'api' },
  { nested: false, transport: 'git' },
  { nested: true, fail: 'npm' },
  { nested: true, fail: 'deploy' }
]) {
  test(`real updater uses safe workRoot and cleans under lock: ${JSON.stringify(options)}`, (t) => {
    const f = seedRunner(t, options);
    const result = f.run();
    assert.equal(result.status, options.fail ? 1 : 0, result.stdout + result.stderr);
    const state = readAutoUpdateState(f.dataDir);
    assert.equal(state.status, options.fail ? 'failed' : 'succeeded');
    assert.equal(state.autoDisabled, Boolean(options.fail));
    const events = fs.readFileSync(f.audit, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(events.length > 0);
    assert.ok(events.every((event) => event.locked), 'cleanup and fake deploy must retain the data lock');
    assert.equal(events.some((event) => event.deployed), options.fail !== 'npm');
    assert.deepEqual(fs.readdirSync(f.workRoot).sort(), ['checkout-recent', 'keep.txt']);
    assert.equal(fs.existsSync(f.lock), false);
    assert.equal(fs.existsSync(f.repository), true, 'persistent Git cache survives cleanup');
    if (options.nested) {
      assert.equal(fs.readFileSync(path.join(autoUpdatePaths(f.dataDir).workRoot, 'keep.txt'), 'utf8'), 'legacy work');
    }
  });
}

test('busy updater does not remove the owner lock, candidates or source archives', (t) => {
  const f = seedRunner(t);
  const owner = JSON.stringify({ pid: process.pid, startedAt: Date.now() });
  fs.writeFileSync(f.lock, owner);
  const before = fs.readdirSync(f.workRoot).sort();
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Another update process is running/);
  assert.equal(fs.readFileSync(f.lock, 'utf8'), owner);
  assert.deepEqual(fs.readdirSync(f.workRoot).sort(), before);
  assert.equal(fs.existsSync(f.audit), false);
});

test('unsafe sibling symlink fails closed without cleaning the installation or legacy workRoot', (t) => {
  const f = seedRunner(t);
  fs.rmdirSync(path.join(f.workRoot, 'checkout-old'));
  fs.rmdirSync(path.join(f.workRoot, 'checkout-recent'));
  fs.unlinkSync(path.join(f.workRoot, 'source-aaaaaaaaaaaa.tar.gz'));
  fs.unlinkSync(path.join(f.workRoot, 'keep.txt'));
  fs.rmdirSync(f.workRoot);
  if (!linkDirectory(t, f.appDir, f.workRoot)) return;
  const sentinel = path.join(f.appDir, 'source-aaaaaaaaaaaa.tar.gz');
  fs.writeFileSync(sentinel, 'must survive rejected workRoot');
  const result = f.run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /work directory must be separate/);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'must survive rejected workRoot');
  assert.equal(fs.readFileSync(path.join(autoUpdatePaths(f.dataDir).workRoot, 'keep.txt'), 'utf8'), 'legacy work');
  assert.equal(fs.existsSync(f.lock), false);
  assert.equal(fs.existsSync(f.audit), false);
});
