import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('authorized incoming text gets reaction and text reply without spoken acknowledgement', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'feishu-ack-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const events = [], handlers = {}, listeners = {};
  mock.module('@larksuiteoapi/node-sdk', { namedExports: {
    Client: class {
      im = { v1: {
        messageReaction: { create: async () => { events.push('reaction'); return { code: 0 }; } },
        file: { create: async () => { events.push('upload'); return { file_key: 'file-test' }; } },
        message: { create: async request => { events.push(request.data.msg_type === 'audio' ? 'voice-message' : 'text-message'); return { code: 0 }; } },
      } };
      async request() { return { code: 0, bot: { open_id: 'ou_bot', app_name: 'test' } }; }
    },
    WSClient: class { async start() {} close() {} getConnectionStatus() { return {}; } },
    EventDispatcher: class { register(value) { Object.assign(handlers, value); return this; } },
    AppType: { SelfBuild: 0 }, Domain: { Feishu: '' }, LoggerLevel: { warn: 0 },
  } });
  mock.module('../../voice-core/src/doubao-audio.mjs', { namedExports: {
    DoubaoAudio: class {
      dispose() {}
      async speak(text) {
        assert.equal(text, '我先分析一下架构风险。'); events.push('tts');
        return new Response(`${JSON.stringify({ code: 0, data: Buffer.alloc(4800).toString('base64') })}\n{"code":20000000}\n`);
      }
    },
    loadVoiceConfig: async () => ({}),
  } });
  const credentialsPath = join(directory, 'credentials.json');
  await writeFile(credentialsPath, JSON.stringify({ appId: 'test', appSecret: 'test', allowedOpenIds: ['ou_test'] }));
  const { apply } = await import('../src/plugin.mjs');
  await apply({
    logger: { info() {}, warn() {}, error() {} },
    approval: { overrideOf: () => 'never' },
    connection: { fetch: { register() {} } },
    llm: { async *stream(options) {
      events.push('intent-model'); assert.equal(options.reasoningEffort, 'off');
      yield { type: 'text-delta', text: '我先分析一下架构风险。' };
      yield { type: 'finish', reason: { kind: 'completed' } };
    } },
    effect: callback => callback(), on: (name, callback) => { listeners[name] = callback; }, emit() {},
    sessionController: {
      create: async () => ({ sessionId: 'session-test' }),
      resolveAgent: async () => ({ agent: { session: {} } }),
      async prompt(request) {
        events.push('background');
        const emit = event => listeners['session/event']({ id: request.sessionId }, event);
        emit({ type: 'turn/start', data: { turn: 1 } });
        emit({ type: 'user/message', data: { source: { rpcId: request.requestId } } });
        emit({ type: 'assistant/message', data: { turn: 1, content: [{ type: 'text', text: '分析完成' }] } });
        emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
      },
    },
  }, {
    workspace: directory, credentialsPath, statePath: join(directory, 'state.json'),
    gatewayConfigPath: join(directory, 'gateway.json'), voiceProviderConfig: join(directory, 'voice.json'),
    fastAckEnabled: true, maxTextChars: 16000, maxReplyChars: 3000, maxRecentMessages: 100,
    responseTimeoutMs: 10000, maxAudioBytes: 10000, maxAudioDurationMs: 60000, maxVoiceReplyChars: 1000,
  });
  t.after(() => listeners.dispose());
  const input = { sender: { sender_type: 'user', sender_id: { open_id: 'ou_test' } },
    message: { message_id: 'om_test', chat_id: 'oc_test', chat_type: 'p2p', message_type: 'text', content: '{"text":"分析一下架构风险"}' } };
  handlers['im.message.receive_v1'](input);
  const deadline = Date.now() + 3000;
  while (!events.includes('text-message')) {
    if (Date.now() > deadline) throw new Error('integration timeout');
    await new Promise(r => setTimeout(r, 5));
  }
  assert.deepEqual(events, ['reaction', 'background', 'text-message']);
  handlers['im.message.receive_v1'](input);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(events.filter(e => e === 'background').length, 1);
});
