// Real per-chat queues, explicit transport barriers, synthetic data only.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { SendQueue } from '../src/onebot/sender.js';
import { DEFAULT_CONFIG, setRuntimeConfig } from '../src/core/config.js';

const PRIVATE = 'SYNTHETIC_PRIVATE_QUEUED_BODY';
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

beforeEach(t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected real network'); });
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime.mode = 'active'; cfg.runtime.paused = false;
  cfg.allow.private = ['2', '3']; cfg.timeControl.enabled = false;
  cfg.humanize.enabled = false; cfg.send.typingIndicator = false;
  setRuntimeConfig(cfg);
});

for (const privateFirst of [false, true]) {
  test(`mixed privateContext queues retain per-send privacy (${privateFirst ? 'private' : 'ordinary'} first)`, async t => {
    const gate = deferred(), started = deferred();
    t.after(() => gate.resolve());
    const rows = [], appended = [], notices = [], transported = [];
    const store = {
      beginSend(chatKey, runId, payload) { rows.push({ chatKey, runId, payload }); return rows.length - 1; },
      finishSend(id, result) { Object.assign(rows[id], result); },
      hasUncertainEffects() { return false; },
      appendSelf(chatKey, entry) { appended.push({ chatKey, ...entry }); },
      findByMid() { return null; }
    };
    const sender = new SendQueue({ store, onSent: event => notices.push(event), onebot: {
      async sendText(kind, id, text) {
        transported.push({ id, text });
        if (id === '2' && transported.filter(row => row.id === id).length === 1) {
          started.resolve();
          await gate.promise;
        }
        return { message_id: transported.length };
      }
    } });
    const first = sender.sendTextBatch('private:2', [privateFirst ? PRIVATE : 'ordinary first'], { privateContext: privateFirst });
    await started.promise;
    const second = sender.sendTextBatch('private:2', [privateFirst ? 'ordinary second' : PRIVATE], { privateContext: !privateFirst });
    const parallel = sender.sendTextBatch('private:3', ['ordinary parallel']);
    await parallel;
    assert.equal(transported.filter(row => row.id === '2').length, 1, 'same destination stays queued');
    gate.resolve();
    const results = await Promise.all([first, second]);
    assert.equal(results.flatMap(result => result.sent).some(row => row.text === PRIVATE), true);
    assert.equal(transported.filter(row => row.text === PRIVATE).length, 1);
    assert.deepEqual(rows.find(row => row.payload.privateContext)?.payload, { type: 'text', privateContext: true });
    assert.doesNotMatch(JSON.stringify({ rows, appended, notices }), new RegExp(PRIVATE));
    assert.equal(notices.length, 2, 'only the two ordinary sends reach the application log hook');
    assert.equal(appended.length, 2);
  });
}
