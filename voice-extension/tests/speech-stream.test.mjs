import test from 'node:test';
import assert from 'node:assert/strict';
import { SpeechStream } from '../src/speech-stream.mjs';
const delta = (s, text, type = 'text-delta') => s.frame({ type: 'chunk', attemptId: 'a', chunk: { type, text } });
test('speaks a completed sentence before final message and flushes remainder once', () => {
  const s = new SpeechStream(); s.start('a');
  delta(s, '你好。下一');
  assert.deepEqual(s.items.map(x => x.text), ['你好。']);
  delta(s, '句'); delta(s, 'private reasoning', 'reasoning-delta');
  s.frame({ type: 'end', attemptId: 'a', outcome: { kind: 'committed', eventType: 'assistant/message' } });
  assert.deepEqual(s.items.map(x => x.text), ['你好。', '下一句']);
});
test('interruption discards queued and future parts of current attempt; new attempt can speak', () => {
  const s = new SpeechStream(); s.start('a'); delta(s, '旧话。'); s.interrupt(); delta(s, '继续旧话。');
  assert.equal(s.items.length, 0);
  s.start('b'); s.push('新话。'); assert.equal(s.items[0].text, '新话。'); assert.equal(s.items[0].seq, 2);
});
test('long text without punctuation is bounded and chunked', () => {
  const s = new SpeechStream(); s.start('a'); delta(s, 'a'.repeat(250));
  assert.deepEqual(s.items.map(x => x.text.length), [120, 120]);
});
