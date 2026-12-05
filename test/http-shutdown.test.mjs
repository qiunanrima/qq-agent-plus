import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeHttpServer } from '../src/console/http-shutdown.js';

test('HTTP shutdown closes idle connections and cancels the fallback after normal closure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let complete, idle = 0, forced = 0;
  const closed = closeHttpServer({
    close(callback) { complete = callback; },
    closeIdleConnections() { idle++; },
    closeAllConnections() { forced++; }
  });
  assert.equal(idle, 1);
  complete();
  await closed;
  t.mock.timers.tick(2000);
  assert.equal(forced, 0);
});

test('HTTP shutdown forces active connections closed at the existing two-second deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let complete, forced = 0, settled = false;
  const closed = closeHttpServer({
    close(callback) { complete = callback; },
    closeAllConnections() { forced++; }
  }).then(() => { settled = true; });
  t.mock.timers.tick(1999);
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(forced, 0);
  t.mock.timers.tick(1);
  await closed;
  assert.equal(forced, 1);
  complete();
  assert.equal(settled, true);
});
