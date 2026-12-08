import test from 'node:test';
import assert from 'node:assert/strict';
import { createVoiceSession } from '../src/client.mjs';

test('provider consumer dispatches one finalized intent through the authenticated API', async () => {
  const requests = [];
  const session = { voiceSessionId: 'voice', taskSessionId: 'task', generation: 2, running: true, queued: 0, steering: 0 };
  const client = await createVoiceSession({
    audio: { async connect() { return { stopPlayback() {}, async speak() {}, async close() {} }; } },
    dialogue: { async decide() { return { action: 'steer', text: '中文', reply: '收到' }; } },
    onState() {}, onError() {}, maxUtterances: 8,
    async fetcher(path, init) { requests.push({ path, body: init.body && JSON.parse(init.body) }); return Response.json(session); },
  });
  await client.conversation.accept({ id: 'utterance', text: '改成中文', final: true });
  const command = requests.find(r => r.path.endsWith('/command'));
  assert.equal(command.body.generation, 2); assert.equal(command.body.action, 'steer');
  await Promise.all([client.close(), client.close()]);
  assert.equal(requests.filter(r => r.path.endsWith('/close')).length, 1);
});

test('failed audio setup releases the blank voice binding', async () => {
  const paths = [];
  await assert.rejects(createVoiceSession({
    audio: { async connect() { throw new Error('MICROPHONE_DENIED'); } }, dialogue: {},
    onState() {}, onError() {}, maxUtterances: 8,
    async fetcher(path) { paths.push(path); return Response.json({ voiceSessionId: 'voice' }); },
  }), /MICROPHONE_DENIED/);
  assert.deepEqual(paths, ['/api/voice/open', '/api/voice/close']);
});
