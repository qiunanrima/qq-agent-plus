import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/core/sqlite.js';
import { readPluginSecrets, writePluginSecrets } from '../src/plugins/secrets.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-manage-backup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const app = path.join(dir, 'app');
  const data = path.join(dir, 'data');
  fs.mkdirSync(path.join(app, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(app, 'src', 'core'), { recursive: true });
  fs.mkdirSync(data);
  for (const file of ['scripts/manage.mjs', 'src/core/sqlite.js']) {
    fs.copyFileSync(path.join(repo, file), path.join(app, file));
  }
  fs.writeFileSync(path.join(app, 'package.json'), '{"type":"module"}');
  const record = path.join(app, '.deployment.json');
  fs.writeFileSync(record, JSON.stringify({ data, service: 'unused-test-service' }));
  const write = (name, content = 'persistent') => {
    const file = path.join(data, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write('config.json', '{"saved":true}');
  const run = (target) => spawnSync(process.execPath, [path.join(app, 'scripts/manage.mjs'), 'backup', target], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir }
  });
  return { dir, data, record, write, run };
}

// Entries and bytes, including links, let rejection tests detect any newly created parent or overwrite.
function snapshot(dir) {
  return fs.readdirSync(dir).sort().map((name) => {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    return [name, stat.isSymbolicLink() ? ['link', fs.readlinkSync(file)]
      : stat.isDirectory() ? snapshot(file) : fs.readFileSync(file).toString('hex')];
  });
}

function rejectedWithoutChanges(f, target, pattern) {
  const before = snapshot(f.dir);
  const result = f.run(target);
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, pattern);
  assert.deepEqual(snapshot(f.dir), before, 'rejection must not create directories or change user files');
}

function directoryLink(target, link) {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

test('manage backup restores encrypted plugin secrets and hidden persistent data, excludes runtime files', (t) => {
  const f = fixture(t);
  const secrets = { token: 'synthetic-backup-token', cookie: 'synthetic-cookie' };
  writePluginSecrets(f.data, 'backup-demo', secrets, Object.keys(secrets));
  const persistent = ['.persistent', '.hidden/state.json', 'plugin-data/demo/.settings',
    'plugin-data/demo/package.lock', 'plugin-data/demo/update-work/state.json'];
  for (const name of persistent) f.write(name);
  const excluded = ['.server.lock', '.auto-update.lock', '.auto-update.lock.takeover/pid',
    '.deploy.lock/pid', '.deploy.lock.takeover/pid', '.deploy-in-progress',
    'deploy-backups/old/config.json', 'update-work/source.json', 'update-repository.git/HEAD',
    'config.json.123.tmp', 'plugin-secrets/.key.123.tmp', 'plugin-data/demo/state.json.tmp',
    'plugin-data/demo/state.json.tmp-123', 'plugin-data/demo/state.json.tmp-123-456'];
  for (const name of excluded) f.write(name, 'temporary');
  const before = snapshot(f.data);
  const target = path.join(f.dir, 'backup');
  const result = f.run(target);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  // Restore to a separate directory and read through the real AES-GCM secrets implementation.
  const restored = path.join(f.dir, 'restored');
  fs.cpSync(target, restored, { recursive: true });
  assert.deepEqual(fs.readFileSync(path.join(restored, 'plugin-secrets/.key')),
    fs.readFileSync(path.join(f.data, 'plugin-secrets/.key')));
  assert.deepEqual(readPluginSecrets(restored, 'backup-demo'), secrets);
  for (const name of persistent) assert.equal(fs.readFileSync(path.join(restored, name), 'utf8'), 'persistent', name);
  for (const name of excluded) assert.equal(fs.existsSync(path.join(restored, name)), false, name);
  assert.deepEqual(snapshot(f.data), before, 'backup must not alter persistent data');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(target).mode & 0o077, 0);
    assert.equal(fs.statSync(path.join(restored, 'plugin-secrets/.key')).mode & 0o077, 0);
  }
});

test('manage backup snapshots nested SQLite WAL data through the online API', (t) => {
  const f = fixture(t);
  const database = path.join(f.data, '.hidden', 'nested.sqlite');
  fs.mkdirSync(path.dirname(database));
  const db = openDatabase(database);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE saved(value TEXT);');
    db.prepare('INSERT INTO saved VALUES (?)').run('committed-in-wal');
    assert.ok(fs.statSync(database + '-wal').size > 0);
    f.write('plugin-data/not-a-database.sqlite', 'ordinary file');
    const target = path.join(f.dir, 'backup');
    const result = f.run(target);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    // Check before opening the snapshot: a read-only WAL-mode connection can create its own sidecars.
    assert.equal(fs.existsSync(path.join(target, '.hidden', 'nested.sqlite-wal')), false);
    assert.equal(fs.existsSync(path.join(target, '.hidden', 'nested.sqlite-shm')), false);
    const restored = openDatabase(path.join(target, '.hidden', 'nested.sqlite'), { readOnly: true });
    try {
      assert.equal(restored.prepare('SELECT value FROM saved').get().value, 'committed-in-wal');
      assert.equal(Object.values(restored.prepare('PRAGMA integrity_check').get())[0], 'ok');
    } finally { restored.close(); }
    assert.equal(fs.readFileSync(path.join(target, 'plugin-data/not-a-database.sqlite'), 'utf8'), 'ordinary file');
  } finally { db.close(); }
});

test('manage backup rejects targets inside data before creating any parents', (t) => {
  const f = fixture(t);
  for (const target of [path.join(f.data, 'backup'), path.join(f.data, 'new', 'nested', 'backup'),
    path.join(f.data, 'deploy-backups', 'new'), path.join('data', 'relative', 'backup'), f.data]) {
    rejectedWithoutChanges(f, target, /outside the data directory|target already exists/);
  }
  // A sibling sharing the same prefix is valid (a string startsWith check would reject it).
  const sibling = path.join(f.dir, 'data-backup', 'snapshot');
  const result = f.run(sibling);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(sibling, 'config.json'), 'utf8'), '{"saved":true}');
});

test('manage backup refuses existing directories and files without overwriting them', (t) => {
  const f = fixture(t);
  const existing = path.join(f.dir, 'existing');
  fs.mkdirSync(existing);
  fs.writeFileSync(path.join(existing, 'config.json'), 'user-owned');
  rejectedWithoutChanges(f, existing, /target already exists/);
  rejectedWithoutChanges(f, path.join(existing, 'config.json'), /target already exists/);
});

test('manage backup resolves directory aliases before checking containment', (t) => {
  const f = fixture(t);
  const alias = path.join(f.dir, 'data-alias');
  directoryLink(f.data, alias);
  rejectedWithoutChanges(f, path.join(alias, 'new', 'backup'), /outside the data directory/);
  // The deployment may itself name a link to the data directory.
  fs.writeFileSync(f.record, JSON.stringify({ data: alias }));
  rejectedWithoutChanges(f, path.join(f.data, 'new', 'backup'), /outside the data directory/);
  rejectedWithoutChanges(f, alias, /target already exists/);
});

test('manage backup rejects source directory links before creating the target', (t) => {
  const f = fixture(t);
  const external = path.join(f.dir, 'external');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'user.txt'), 'do not copy or change');
  directoryLink(external, path.join(f.data, 'linked'));
  rejectedWithoutChanges(f, path.join(f.dir, 'new', 'backup'), /unsupported link or special file/);
});

test('manage backup rejects dangling target links and linked source files', (t) => {
  const f = fixture(t);
  const dangling = path.join(f.dir, 'dangling');
  try {
    fs.symlinkSync(path.join(f.dir, 'missing'), dangling, 'file');
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.skip('Windows file symlinks need Developer Mode or elevation; directory junction cases still run');
    return;
  }
  rejectedWithoutChanges(f, dangling, /target already exists/);
  fs.symlinkSync(path.join(f.data, 'config.json'), path.join(f.data, 'linked.json'), 'file');
  rejectedWithoutChanges(f, path.join(f.dir, 'new', 'backup'), /unsupported link or special file/);
});
