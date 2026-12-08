import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeVoiceSession } from '../public/native-session.mjs';

test('every final utterance goes to native prompt once and native answers are spoken', async () => {
  const commands = [], spoken = []; let callbacks, offered = false;
  const client = await createNativeVoiceSession({ taskSessionId: 'selected', pollMs: 5,
    audio: { bindSession() {}, async connect(c) { callbacks = c; return { stopPlayback() {}, async close() {}, async speak(text) { spoken.push(text); } }; } },
    onState() {}, onError(e) { throw e; },
    async fetcher(path, init) {
      const body = init?.body && JSON.parse(init.body);
      if (path.endsWith('/open')) { assert.equal(body.taskSessionId, 'selected'); return Response.json({ voiceSessionId: 'voice' }); }
      if (path.endsWith('/command')) commands.push(body);
      if (path.includes('/replies')) { const replies = offered ? [] : [{ seq: 5, text: '你好，我在。' }]; offered = true; return Response.json({ replies }); }
      return Response.json({ generation: 1 });
    },
  });
  await callbacks.onTranscript({ id: 'greeting', text: '你好', final: true });
  await callbacks.onTranscript({ id: 'greeting', text: '你好', final: true });
  await callbacks.onTranscript({ id: 'question', text: '你叫什么名字', final: true });
  await new Promise(resolve => setTimeout(resolve, 30));
  await client.close();
  assert.deepEqual(commands.map(x => [x.action, x.text]), [['input', '你好'], ['input', '你叫什么名字']]);
  assert.deepEqual(spoken, ['你好，我在。']);
});

test('a delayed stop request settles before the new native prompt starts', async () => {
  let callbacks, release, sent = false;
  const audio = { bindSession() {}, async connect(c) { callbacks = c; return { stopPlayback() { audio.interruption = new Promise(r => { release = r; }); }, async close() {}, async speak() {} }; } };
  const client = await createNativeVoiceSession({ taskSessionId: 'selected', audio, pollMs: 10000, onState() {}, onError(e) { throw e; },
    async fetcher(path) { if (path.endsWith('/command')) sent = true; return Response.json({ voiceSessionId: 'voice', generation: 0 }); } });
  const pending = callbacks.onTranscript({ id: 'next', text: '你好', final: true });
  await new Promise(r => setTimeout(r, 5));
  assert.equal(sent, false);
  release(); await pending; assert.equal(sent, true);
  await client.close();
});

test('noise guard requires address during playback only', async () => {
  const { allowsVoiceInput } = await import('../public/native-session.mjs');
  assert.equal(allowsVoiceInput('旁边的人在说话', true, true), false);
  assert.equal(allowsVoiceInput('助手，换个故事', true, true), true);
  assert.equal(allowsVoiceInput('助手别说了', true, true), true);
  assert.equal(allowsVoiceInput('换个故事', false, true), true);
  assert.equal(allowsVoiceInput('换个故事', true, false), true);
  assert.equal(allowsVoiceInput('我说助手', true, true), false);
});
