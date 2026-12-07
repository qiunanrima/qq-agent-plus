import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

// Leave subprocess startup on the real clock. Advance only the host deadline,
// once the test has observed the protocol state that it intends to time out.
export function controlledAcpDeadline(t, timeoutMs = 30000) {
  const realSetTimeout = globalThis.setTimeout;
  let fire, captured = false;
  const timerMock = t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay === timeoutMs) {
      fire = () => callback(...args);
    }
    return realSetTimeout(callback, delay, ...args);
  });
  return {
    timeoutMs,
    captureHostDeadline() {
      // The adapter arms its MCP bridge first, then the ACP host deadline,
      // immediately before verification/spawn. Keep the latter callback.
      timerMock.mock.restore();
      assert.ok(fire, 'the ACP host deadline must be armed');
      captured = true;
    },
    expire() {
      assert.ok(captured, 'capture the host deadline at ACP spawn');
      const now = performance.now.bind(performance);
      const clock = t.mock.method(performance, 'now', () => now() + timeoutMs + 1);
      try { fire(); }
      finally { clock.mock.restore(); }
    }
  };
}

export async function waitForAcpState(state, completion) {
  let timer;
  try {
    return await Promise.race([state, completion.then(() => {
      throw new Error('ACP completed before the expected fixture state');
    }), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('ACP fixture state was not reached')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}
