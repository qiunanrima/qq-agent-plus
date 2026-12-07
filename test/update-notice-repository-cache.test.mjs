import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkForUpdate } from '../src/update-notice.js';
import { readAutoUpdateState, writeAutoUpdateState } from '../src/auto-update.js';

const REPO_A = 'https://github.com/owner/repo-a.git';
const REPO_B = 'https://github.com/owner/repo-b.git';
const NOW = 1_800_000_000_000;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-update-repository-'));
  fs.writeFileSync(path.join(dir, 'deployed-revision'), 'a'.repeat(40));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function config(repository, branch = 'main') {
  return { autoUpdate: { repository, branch } };
}

function response(version, status = 200) {
  return new Response(JSON.stringify({ tag_name: version, name: version }), { status });
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function options(fetchImpl, extra = {}) {
  return { fetchImpl, now: NOW, localVersion: '0.1.0', ...extra };
}

test('switching repository within the TTL fetches its own release for scheduled checks', async (t) => {
  const dir = fixture(t);
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return response(String(url).includes('/repo-a/') ? 'v1.0.0' : 'v2.0.0');
  };
  await checkForUpdate(dir, config(REPO_A), options(fetchImpl));
  const next = await checkForUpdate(dir, config(REPO_B), options(fetchImpl, { now: NOW + 1 }));
  assert.equal(next.cached, undefined);
  assert.equal(next.repository, REPO_B);
  assert.equal(next.version, 'v2.0.0');
  assert.equal(next.revision, 'v2.0.0');
  assert.equal(calls.length, 2);
  assert.match(calls[1], /\/repos\/owner\/repo-b\/releases\/latest$/);
  assert.equal(readAutoUpdateState(dir).updateNotice.repository, REPO_B);
});

test('equivalent GitHub identities share the cache and branch-only changes retain release checks', async (t) => {
  const dir = fixture(t);
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return response('v1.0.0'); };
  await checkForUpdate(dir, config(REPO_A), options(fetchImpl));
  const repository = '  HTTP://WWW.GITHUB.COM/OWNER/REPO-A.GIT  ';
  const cached = await checkForUpdate(dir, config(repository, 'stable'), options(fetchImpl));
  assert.equal(cached.cached, true);
  assert.equal(cached.repository, repository.trim());
  assert.equal(cached.branch, 'stable');
  assert.equal(calls, 1);
  const withoutSuffix = await checkForUpdate(dir, config(REPO_A.slice(0, -4)), options(fetchImpl));
  assert.equal(withoutSuffix.cached, true);
  assert.equal(calls, 1);
});

test('legacy notices without a repository cannot supply a cached release', async (t) => {
  const dir = fixture(t);
  await checkForUpdate(dir, config(REPO_A), options(async () => response('v1.0.0')));
  const previous = readAutoUpdateState(dir).updateNotice;
  delete previous.repository;
  writeAutoUpdateState(dir, { updateNotice: previous });
  const next = await checkForUpdate(dir, config(REPO_B), options(async () => response('v2.0.0')));
  assert.equal(next.cached, undefined);
  assert.equal(next.version, 'v2.0.0');
});

test('force still bypasses a fresh cache for the same normalized repository', async (t) => {
  const dir = fixture(t);
  await checkForUpdate(dir, config(REPO_A), options(async () => response('v1.0.0')));
  const forced = await checkForUpdate(dir, config(REPO_A.slice(0, -4)), options(
    async () => response('v1.1.0'), { force: true }
  ));
  assert.equal(forced.cached, undefined);
  assert.equal(forced.version, 'v1.1.0');
  const cached = await checkForUpdate(dir, config(REPO_A), options(async () => {
    assert.fail('the forced result must populate the cache');
  }));
  assert.equal(cached.version, 'v1.1.0');
  assert.equal(cached.cached, true);
});

for (const status of [200, 503]) {
  test(`a late old-repository response (${status}) cannot overwrite the new repository`, async (t) => {
    const dir = fixture(t);
    const old = deferred();
    const pending = checkForUpdate(dir, config(REPO_A), options(() => old.promise));
    const current = await checkForUpdate(dir, config(REPO_B), options(async () => response('v2.0.0')));
    assert.equal(current.version, 'v2.0.0', 'the new repository must not wait for the old lookup');
    old.resolve(response('v1.0.0', status));
    const original = await pending;
    assert.equal(original.repository, REPO_A, 'each caller still receives its own result');
    const stored = readAutoUpdateState(dir).updateNotice;
    assert.equal(stored.repository, REPO_B);
    assert.equal(stored.version, 'v2.0.0');
    assert.equal(stored.error, '');
    const cached = await checkForUpdate(dir, config(REPO_B), options(async () => {
      assert.fail('an old completion must not clear the new cache');
    }));
    assert.equal(cached.cached, true);
    assert.equal(cached.version, 'v2.0.0');
  });
}

test('switching back to a repository does not revive its earlier in-flight response', async (t) => {
  const dir = fixture(t);
  const old = deferred();
  const pending = checkForUpdate(dir, config(REPO_A), options(() => old.promise));
  await checkForUpdate(dir, config(REPO_B), options(async () => response('v2.0.0')));
  await checkForUpdate(dir, config(REPO_A), options(async () => response('v1.1.0')));
  old.resolve(response('v1.0.0'));
  await pending;
  assert.equal(readAutoUpdateState(dir).updateNotice.version, 'v1.1.0');
});

test('an old completion cannot publish while the new repository lookup is still pending', async (t) => {
  const dir = fixture(t);
  const old = deferred();
  const current = deferred();
  const first = checkForUpdate(dir, config(REPO_A), options(() => old.promise));
  const second = checkForUpdate(dir, config(REPO_B), options(() => current.promise));
  old.resolve(response('v1.0.0', 503));
  await first;
  assert.equal(readAutoUpdateState(dir).updateNotice, undefined);
  current.resolve(response('v2.0.0'));
  assert.equal((await second).version, 'v2.0.0');
  assert.equal(readAutoUpdateState(dir).updateNotice.error, '');
});

test('a late comparison fallback cannot replace the new repository error state', async (t) => {
  const dir = fixture(t);
  const comparison = deferred();
  const started = deferred();
  const pending = checkForUpdate(dir, config(REPO_A), options(async (url) => {
    if (String(url).includes('/releases/latest')) return response('v1.0.0');
    started.resolve();
    return comparison.promise;
  }, { localVersion: 'nightly' }));
  await started.promise;
  const failed = await checkForUpdate(dir, config(REPO_B), options(async () => response('', 503)));
  assert.equal(failed.reason, 'unreachable');
  comparison.resolve(new Response(JSON.stringify({ status: 'ahead', commits: [] })));
  assert.equal((await pending).available, true);
  const stored = readAutoUpdateState(dir).updateNotice;
  assert.equal(stored.repository, REPO_B);
  assert.equal(stored.reason, 'unreachable');
  assert.match(stored.error, /503/);
  assert.equal(stored.version, '');
});

test('an unconfigured check also retires the old repository lookup', async (t) => {
  const dir = fixture(t);
  const old = deferred();
  const pending = checkForUpdate(dir, config(REPO_A), options(() => old.promise));
  const unconfigured = await checkForUpdate(dir, config(''), options(async () => {
    assert.fail('an unconfigured repository must not fetch');
  }));
  assert.equal(unconfigured.reason, 'unconfigured');
  old.resolve(response('v1.0.0'));
  await pending;
  assert.equal(readAutoUpdateState(dir).updateNotice, undefined);
});

test('repository failures and no-release results do not inherit another repository release', async (t) => {
  const dir = fixture(t);
  await checkForUpdate(dir, config(REPO_A), options(async () => response('v1.0.0')));
  const failed = await checkForUpdate(dir, config(REPO_B), options(async () => response('', 503)));
  assert.equal(failed.repository, REPO_B);
  assert.equal(failed.reason, 'unreachable');
  assert.equal(failed.version, '');
  assert.equal(failed.checkedAt, 0);
  const noRelease = await checkForUpdate(dir, config(REPO_B), options(async () => response('', 404)));
  assert.equal(noRelease.reason, 'no-release');
  assert.equal(noRelease.error, '');
  assert.equal(noRelease.version, '');
  const recovered = await checkForUpdate(dir, config(REPO_A), options(async () => response('v1.1.0')));
  assert.equal(recovered.version, 'v1.1.0');
  assert.equal(recovered.error, '');
});

test('repository generations are independent for different data directories', async (t) => {
  const first = fixture(t);
  const second = fixture(t);
  const old = deferred();
  const pending = checkForUpdate(first, config(REPO_A), options(() => old.promise));
  await checkForUpdate(second, config(REPO_B), options(async () => response('v2.0.0')));
  old.resolve(response('v1.0.0'));
  await pending;
  assert.equal(readAutoUpdateState(first).updateNotice.version, 'v1.0.0');
  assert.equal(readAutoUpdateState(second).updateNotice.version, 'v2.0.0');
});
