import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryV2Store } from '../src/memory-v2/store.js';
import { TopicRouter } from '../src/memory-v2/topics.js';

function fixture(t) {
  const store = new MemoryV2Store({ filename: ':memory:' });
  t.after(() => store.close());
  const topics = new TopicRouter(store);
  const ctx = store.context({ botId: 'bot', kind: 'private', peerId: 'user', actorId: 'user' });
  let serial = 0;
  const route = content => topics.routeTurn(ctx, { platformId: `IN-${++serial}`, content, occurredAt: Date.now() });
  const reply = (turn, texts) => {
    topics.promptContext(ctx, turn).store.recent('private:user');
    topics.recordReply(ctx, turn, texts.map(text => ({ messageId: `OUT-${++serial}`, text })));
  };
  return { store, topics, ctx, route, reply };
}

test('default topic budget keeps a just-confirmed multi-message exchange after a long reply', t => {
  const f = fixture(t);
  const first = f.route('BOOK_TOPIC previous question');
  f.reply(first, [`FIRST_CONFIRMED ${'内容'.repeat(700)}`, 'SECOND_CONFIRMED ending']);
  const next = f.route('BOOK_TOPIC followup');
  const context = f.topics.promptContext(f.ctx, next);
  assert.deepEqual(context.store.recent('private:user').map(entry => entry.text), [
    'BOOK_TOPIC previous question', `FIRST_CONFIRMED ${'内容'.repeat(700)}`, 'SECOND_CONFIRMED ending'
  ]);
  assert.equal(context.triggerEntries.length, 1);
  assert.equal(context.triggerEntries[0].text, 'BOOK_TOPIC followup');
});

test('recent-chat count controls history independently of the topic token budget', t => {
  const f = fixture(t);
  const first = f.route('BOOK_TOPIC OLD_QUESTION');
  f.reply(first, [`OLD_LONG_REPLY ${'内容'.repeat(700)}`]);
  const second = f.route('BOOK_TOPIC RECENT_QUESTION');
  f.reply(second, ['RECENT_CONFIRMED']);
  const third = f.route('BOOK_TOPIC NEXT_REQUEST');
  const context = f.topics.promptContext(f.ctx, third);
  const text = JSON.stringify(context.store.recent('private:user', { limit: 2 }));
  assert.match(text, /RECENT_QUESTION/);
  assert.match(text, /RECENT_CONFIRMED/);
  assert.doesNotMatch(text, /OLD_QUESTION|OLD_LONG_REPLY/);
  assert.match(JSON.stringify(context.store.recent('private:user', { limit: 10 })), /OLD_QUESTION/);
  assert.deepEqual(context.store.recent('private:user', { limit: 0 }), []);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM raw_events').get().n, 5,
    'Prompt trimming must preserve stored sources');
});

test('even an oversized current request retains its preceding confirmed exchange', t => {
  const f = fixture(t);
  const first = f.route('BOOK_TOPIC PREVIOUS_USER');
  f.reply(first, ['PREVIOUS_REPLY']);
  const current = `BOOK_TOPIC ${'新消息'.repeat(600)}`;
  const next = f.route(current);
  const context = f.topics.promptContext(f.ctx, next);
  assert.equal(context.triggerEntries[0].text, current);
  assert.deepEqual(context.store.recent('private:user').map(entry => entry.text), [
    'BOOK_TOPIC PREVIOUS_USER', 'PREVIOUS_REPLY'
  ]);
});
