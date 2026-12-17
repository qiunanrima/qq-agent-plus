import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeSession, hasSession, retainSession, resumeSession } from '../src/web-fetch-browser/browser-session.js';

test('owner can inspect a redirected session without replaying actions; stale action URLs and other owners remain denied', async () => {
  const currentUrl = 'https://example.invalid/redirected';
  let actions = 0, disposed = 0;
  const page = {
    url: () => currentUrl,
    isClosed: () => false,
    locator: () => ({ ariaSnapshot: async () => '- heading "Redirected"' }),
    getByRole: () => { actions++; throw new Error('Unexpected action'); }
  };
  const signal = new AbortController().signal;
  retainSession({ owner: 'chat-a/task-a', page,
    browser: { isConnected: () => true, close: async () => {} },
    dispose: async () => { disposed++; } });
  try {
    await assert.rejects(resumeSession('chat-b/task-b', [], signal, undefined, currentUrl), /unavailable/);
    const snapshot = await resumeSession('chat-a/task-a', [], signal, undefined, 'https://example.invalid/start');
    assert.equal(snapshot.url, currentUrl);
    assert.match(snapshot.body, /Redirected/);
    await assert.rejects(resumeSession('chat-a/task-a', [{ role: 'button', name: 'Submit', action: 'click' }],
      signal, undefined, 'https://example.invalid/start'), /URL does not match/);
    assert.equal(actions, 0);
    assert.equal(hasSession(), true);
  } finally {
    await closeSession();
  }
  assert.equal(disposed, 1);
});
