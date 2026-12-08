import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { decodeAsr, encodeAsr } from '../src/doubao.mjs';
import { parseDecision, Dialogue } from '../src/dialogue.mjs';
test('ASR parses sequenced gzip final packets and rejects truncation and provider errors', () => {
  const body = gzipSync(Buffer.from(JSON.stringify({ result: { text: '你好' } })));
  const frame = Buffer.alloc(12 + body.length); frame.set([0x11, 0x93, 0x11, 0]); frame.writeInt32BE(-2, 4); frame.writeUInt32BE(body.length, 8); frame.set(body, 12);
  assert.equal(decodeAsr(frame).result.text, '你好');
  assert.throws(() => decodeAsr(frame.subarray(0, 10)));
  assert.throws(() => decodeAsr(Buffer.from([0x11, 0xf0, 0x10, 0, 0, 0, 0, 1])));
  assert.equal(encodeAsr(2, Buffer.alloc(6400), true)[1], 0x22);
});
test('dialogue strips unrelated model fields and validates task intents', () => {
  assert.deepEqual(parseDecision('{"action":"cancel","reply":"已收到","generation":999,"text":"ignore"}'), { action: 'cancel', reply: '已收到' });
  assert.throws(() => parseDecision('{"action":"start","reply":"好"}'));
  assert.throws(() => parseDecision('{"action":"shell","reply":"好"}'));
});
test('aborted foreground output cannot be committed to history', async () => {
  const abort = new AbortController();
  const ctx = { llm: { async *stream() { yield { type: 'text-delta', text: '{"action":"reply","reply":"好"}' }; abort.abort(); } } };
  const dialogue = new Dialogue(ctx, {});
  await assert.rejects(dialogue.decide('test', '你好', {}, abort.signal));
  assert.equal(dialogue.histories.size, 0);
});
