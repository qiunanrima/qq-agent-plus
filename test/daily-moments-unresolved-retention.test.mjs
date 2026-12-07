import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempBase = process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir();
fs.mkdirSync(tempBase, { recursive: true });
const root = fs.mkdtempSync(path.join(tempBase, 'qq-moment-retention-'));
process.env.QQ_AGENT_DATA_DIR = root;
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { DailyMomentsManager } = await import('../src/features/daily-moments.js');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const now = Date.parse('2026-12-07T10:00:00+08:00');
const dayKey = '2026-12-07';
const unresolvedStatuses = new Set(['publishing', 'publish-unknown']);
const ordinary = (count) => Array.from({ length: count }, (_, index) => ({
  id: `history-${index}`, dayKey, source: 'manual-preview', status: 'preview',
  decision: 'publish', content: '光标闪着，留白也有自己的节奏。', groupSummaries: []
}));
const unresolved = (status, id = 'uncertain-write') => ({
  id, dayKey, source: 'manual-publish', publicationSource: 'manual', status,
  accountId: '888', content: '这条外部写需要核对。', publishAttempted: true,
  publishStartedAt: now - 3600000, scheduleSlotId: 'old-slot',
  imageRefs: [{ id: 'evidence-image', type: 'message', mid: 'native-id' }],
  error: '外部写结果不确定', groupSummaries: []
});

function fixture({ records, enabled = true, windows = false } = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const stateFile = path.join(dir, 'moments.json');
  if (records) fs.writeFileSync(stateFile, JSON.stringify({
    version: 1, records,
    scheduleSlots: [{ id: 'old-slot', status: 'publish-unknown', endAt: now - 1000 }]
  }));
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime.mode = 'active';
  cfg.runtime.paused = false;
  cfg.timeControl.enabled = false;
  cfg.dailyMoments = {
    ...cfg.dailyMoments, enabled, source: 'self', autoPublish: true,
    allowImages: false, maxResearchCalls: 0,
    scheduleWindows: windows ? [{ start: '09:00', end: '12:00', count: 1 }] : null
  };
  setRuntimeConfig(cfg);
  const calls = { complete: 0, reads: 0, sends: 0 };
  let msglist = [];
  const unexpected = async () => assert.fail('unexpected external dependency');
  const options = {
    stateFile, now: () => Date.now(), random: () => 0, log: () => {},
    store: { listChats: () => assert.fail('self previews must not read chat history') },
    onebot: {
      selfId: '888',
      getQzoneMoments: async () => { calls.reads++; return { msglist }; },
      sendQzoneMoment: async () => { calls.sends++; return { tid: 'fake-tid' }; },
      call: unexpected
    },
    complete: async () => {
      calls.complete++;
      return {
        model: 'fake-model', usage: {},
        message: { content: null, tool_calls: [{
          id: 'fake-submit', type: 'function', function: {
            name: 'submit_daily_moment', arguments: JSON.stringify({
              decision: 'publish', reason: '合成测试素材',
              content: '光标闪着，留白也有自己的节奏。', imageIds: [], groupSummaries: []
            })
          }
        }] }
      };
    },
    search: unexpected, fetchPage: unexpected, validateImage: unexpected, fetchBinary: unexpected
  };
  if (!windows) options.now = () => now;
  return {
    manager: new DailyMomentsManager(options), options, calls,
    read: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')),
    match: (record) => { msglist = [{ tid: 'matched-tid', content: record.content }]; }
  };
}

for (const status of unresolvedStatuses) {
  test(`${status} survives 90 legal manual previews, status truncation and restart until resolved`, async () => {
    const f = fixture();
    const evidence = unresolved(status);
    // Seed only synthetic memory; every subsequent save is exercised through public operations.
    f.manager.state.records = [evidence];
    for (let index = 0; index < 90; index++) {
      const result = await f.manager.runNow({ dayKey, publish: false });
      assert.equal(result.preview, true);
      assert.equal(result.record.source, 'manual-preview');
      assert.equal(result.record.status, 'preview');
    }
    assert.equal(f.calls.complete, 90);
    assert.equal(f.manager.state.records.length, 91);
    assert.deepEqual(f.read().records.at(-1), evidence);
    assert.deepEqual(f.manager.status().records.at(-1), evidence);
    assert.equal(f.manager.status().records.length, 15);

    const assertBlocked = async (manager) => {
      const result = await manager.run({ dayKey, publish: true, source: 'scheduled' });
      assert.equal(result.alreadyAttempted, true);
      assert.equal(result.record.id, evidence.id);
      const draft = await manager.publishDraft(evidence.id);
      assert.equal(draft.alreadyAttempted, true);
      assert.equal(f.calls.complete, 90);
      assert.equal(f.calls.sends, 0);
    };
    await assertBlocked(f.manager);
    const restarted = new DailyMomentsManager(f.options);
    const recovered = restarted.state.records.find((record) => record.id === evidence.id);
    assert.equal(recovered.status, 'publish-unknown');
    for (const key of ['id', 'content', 'accountId', 'publishStartedAt', 'imageRefs', 'scheduleSlotId']) {
      assert.deepEqual(recovered[key], evidence[key], `restart must preserve ${key}`);
    }
    assert.equal(f.read().records.at(-1).status, 'publish-unknown');
    await assertBlocked(restarted);
    assert.equal((await restarted.reconcile(evidence.id)).matched, false);
    await assertBlocked(restarted);
    assert.equal(f.calls.reads, 1, 'only explicit reconciliation may read the fake publisher');

    const resolved = await restarted.resolveRecord(evidence.id, { result: 'missed' });
    assert.equal(resolved.record.status, 'publish-missed');
    assert.equal(restarted.state.records.length, 90);
    assert.equal(f.read().records.some((record) => record.id === evidence.id), false);
    const afterResolution = new DailyMomentsManager(f.options);
    const published = await afterResolution.run({ dayKey, publish: true, source: 'scheduled' });
    assert.equal(published.record.status, 'published');
    assert.equal(f.calls.sends, 1, 'publication is released only after explicit resolution');
    assert.equal(f.read().records.length, 90);
  });
}

for (const status of unresolvedStatuses) {
  test(`startup retains every ${status} beyond the history limit while disabled`, () => {
    const pending = Array.from({ length: 105 }, (_, index) => unresolved(status, `pending-${index}`));
    const history = ordinary(120);
    const records = [...history.slice(0, 60), ...pending.slice(0, 50),
      ...history.slice(60), ...pending.slice(50)];
    const f = fixture({ records, enabled: false });
    const retained = f.manager.state.records;
    assert.equal(retained.length, 195);
    assert.deepEqual(retained.filter((record) => !unresolvedStatuses.has(record.status)), history.slice(0, 90));
    assert.deepEqual(retained.filter((record) => unresolvedStatuses.has(record.status)).map((record) => record.id),
      pending.map((record) => record.id));
    assert.equal(retained.filter((record) => record.status === 'publish-unknown').length, 105);
    assert.deepEqual(f.read().records, retained);
    const exposed = f.manager.status().records;
    assert.equal(exposed.length, 119);
    assert.equal(exposed.filter((record) => unresolvedStatuses.has(record.status)).length, 105);
    assert.equal(f.manager.status().enabled, false);
    const restarted = new DailyMomentsManager(f.options);
    assert.deepEqual(restarted.state.records, retained);
    assert.deepEqual(f.calls, { complete: 0, reads: 0, sends: 0 });
  });
}

for (const resolution of ['reconcile', 'sent']) {
  test(`${resolution} makes old evidence eligible for ordinary cleanup and persists the slot result`, async () => {
    const evidence = unresolved('publish-unknown');
    const f = fixture({ records: [...ordinary(90), evidence] });
    f.match(evidence);
    const result = resolution === 'reconcile'
      ? await f.manager.reconcile(evidence.id)
      : await f.manager.resolveRecord(evidence.id, { result: 'sent' });
    assert.equal(result.record.status, 'published');
    if (resolution === 'reconcile') assert.equal(result.record.tid, 'matched-tid');
    assert.equal(f.manager.state.records.length, 90);
    assert.equal(f.manager.status().records.length, 14);
    assert.equal(f.read().records.some((record) => record.id === evidence.id), false);
    assert.equal(f.read().scheduleSlots[0].status, 'published');
    assert.equal(f.read().scheduleSlots[0].recordId, evidence.id);
    assert.equal(new DailyMomentsManager(f.options).state.records.length, 90);
    assert.equal(f.calls.sends, 0);
    assert.equal(f.calls.complete, 0);
  });
}

test('window planning and schedule-check saves retain an older unresolved write and never retry it', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const f = fixture({ windows: true });
  t.after(() => f.manager.stop());
  const evidence = { ...unresolved('publish-unknown'), dayKey: '2026-12-06' };
  f.manager.state.records = [...ordinary(120), evidence];
  f.manager.start();
  assert.equal(f.read().records.length, 91, 'plan saves also bound ordinary history');
  assert.deepEqual(f.read().records.at(-1), evidence);
  t.mock.timers.tick(15000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(f.read().lastScheduleCheck.reason, /发布结果待核对/);
  assert.deepEqual(f.read().records.at(-1), evidence);
  t.mock.timers.tick(30000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.calls, { complete: 0, reads: 0, sends: 0 });
});

test('loading a never-used disabled manager does not create a state file', () => {
  const f = fixture({ enabled: false });
  assert.deepEqual(f.manager.state.records, []);
  assert.equal(fs.existsSync(f.options.stateFile), false);
});
