import test from 'node:test';
import assert from 'node:assert/strict';
import { VoiceConversation } from '../src/conversation.mjs';
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function fixture(decide) {
  const calls = []; const spoken = []; const states = []; let callbacks;
  const voice = new VoiceConversation({
    audio: { async connect(value) { callbacks = value; return { stopPlayback() { calls.push('stop-playback'); }, async speak(text) { spoken.push(text); }, async close() { calls.push('close-audio'); } }; } },
    dialogue: { decide }, tasks: { async status() { return { running: true, generation: 4 }; }, async command(value) { calls.push(value); } },
    onState: value => states.push(value), onError: error => { throw error; }, maxUtterances: 10,
  });
  return { voice, calls, spoken, states, callbacks: () => callbacks };
}
test('interim transcripts and duplicated final transcripts cannot dispatch twice', async () => {
  const f = fixture(async () => ({ action: 'steer', text: '中文', reply: '收到', generation: 999 })); await f.voice.connect();
  await f.voice.accept({ id: 'a', text: '中', final: false });
  await f.voice.accept({ id: 'a', text: '中文', final: true });
  await f.voice.accept({ id: 'a', text: '中文', final: true });
  const commands = f.calls.filter(x => typeof x === 'object'); assert.equal(commands.length, 1); assert.equal(commands[0].generation, 4); assert.deepEqual(f.spoken, ['收到']);
});
test('barge-in stops playback but never cancels a background task', async () => {
  const f = fixture(async () => ({ action: 'reply', reply: '你好' })); await f.voice.connect();
  f.callbacks().onSpeechStart(); assert.deepEqual(f.calls, ['stop-playback']);
});
test('late dialogue decisions after interruption cannot start work or speak', async () => {
  const pending = deferred(); const f = fixture(() => pending.promise); await f.voice.connect();
  const turn = f.voice.accept({ id: 'one', text: '做一个任务', final: true });
  await Promise.resolve(); f.voice.interrupt(); pending.resolve({ action: 'start', text: 'old', reply: 'old' }); await turn;
  assert.equal(f.calls.some(x => typeof x === 'object'), false); assert.deepEqual(f.spoken, []);
});
test('closing the voice connection does not cancel background work', async () => {
  const f = fixture(async () => ({ action: 'reply', reply: '' })); await f.voice.connect(); await f.voice.close();
  assert.deepEqual(f.calls, ['stop-playback', 'close-audio']); assert.equal(f.states.at(-1), 'disconnected');
});
test('unknown dialogue action cannot reach the executor', async () => {
  const f = fixture(async () => ({ action: 'delete-files' })); await f.voice.connect();
  await assert.rejects(f.voice.accept({ id: 'one', text: 'hello', final: true }), /INVALID_INTENT/);
  assert.equal(f.calls.some(x => typeof x === 'object'), false);
});

test('disconnect during connection setup waits and closes audio exactly once', async () => {
  const setup = deferred(); let closed = 0;
  const voice = new VoiceConversation({ audio: { connect() { return setup.promise; } }, dialogue: {}, tasks: {}, onState() {}, onError() {}, maxUtterances: 2 });
  const connecting = voice.connect(); const closing = voice.close();
  setup.resolve({ stopPlayback() {}, async close() { closed++; } });
  await Promise.all([connecting, closing]); assert.equal(closed, 1);
});

test('passive completion announcements can never dispatch background commands', async () => {
  const f = fixture(async () => ({ action: 'start', text: 'unsafe', reply: '执行' }));
  await f.voice.connect();
  await f.voice.accept({ id: 'completion', text: '播报结果', final: true, passive: true });
  assert.equal(f.calls.some(x => typeof x === 'object'), false);
  assert.deepEqual(f.spoken, []);
});
