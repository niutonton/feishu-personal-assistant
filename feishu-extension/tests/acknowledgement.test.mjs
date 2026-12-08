import test from 'node:test';
import assert from 'node:assert/strict';
import { generateAcknowledgement, acknowledgeThenSubmit } from '../src/acknowledgement.mjs';

test('one small model call generates the acknowledgement using current intent', async () => {
  let options;
  const ctx = { llm: { async *stream(value) {
    options = value;
    yield { type: 'text-delta', text: '我先核对' };
    yield { type: 'text-delta', text: '明天的日程。' };
    yield { type: 'finish', reason: { kind: 'completed' } };
  } } };
  const reply = await generateAcknowledgement(ctx, '帮我看下明天有没有会议', { signal: new AbortController().signal });
  assert.equal(reply, '我先核对明天的日程。');
  assert.equal(options.reasoningEffort, 'off');
  assert.equal(options.tools, undefined);
  assert.ok(JSON.stringify(options.messages).includes('帮我看下明天有没有会议'));
});
test('background admission follows voice delivery; failure never adds a canned intent reply', async () => {
  const events = [];
  await acknowledgeThenSubmit({
    acknowledge: async () => { events.push('model'); events.push('tts'); events.push('voice-sent'); },
    submit: () => events.push('background'),
  });
  assert.deepEqual(events, ['model', 'tts', 'voice-sent', 'background']);
  events.length = 0;
  await acknowledgeThenSubmit({
    acknowledge: async () => { throw new Error('timeout'); },
    onFailure: () => events.push('error'),
    submit: () => events.push('background'),
  });
  assert.deepEqual(events, ['error', 'background']);
});
test('empty or malformed model output does not become a fabricated acknowledgement', async () => {
  for (const text of ['', '{"reply":"你好"}', '好的\n我处理']) {
    const ctx = { llm: { async *stream() { yield { type: 'text-delta', text }; } } };
    await assert.rejects(generateAcknowledgement(ctx, '请求'), /ACK_MODEL_INVALID/);
  }
});
