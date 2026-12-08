import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('bot switches while a turn runs, keeps reply ownership, and validates callbacks', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'feishu-sessions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const messages = [];
  let handlers;
  mock.module('@larksuiteoapi/node-sdk', { namedExports: {
    Client: class {
      im = { v1: { message: { create: async request => {
        messages.push({ ...request.params, ...request.data, content: JSON.parse(request.data.content) });
        return { code: 0 };
      } } } };
      async request() { return { code: 0, bot: { open_id: 'ou_bot', app_name: 'test' } }; }
    },
    WSClient: class { async start() {} close() {} getConnectionStatus() { return {}; } },
    EventDispatcher: class { register(value) { handlers = value; return this; } },
    AppType: { SelfBuild: 0 }, Domain: { Feishu: '' }, LoggerLevel: { warn: 0 },
  } });
  mock.module('../../voice-core/src/doubao-audio.mjs', { namedExports: {
    DoubaoAudio: class { dispose() {} }, loadVoiceConfig: async () => ({}),
  } });
  const { apply } = await import('../src/plugin.mjs');
  const listeners = new Map();
  const prompts = [];
  const changes = [];
  let counter = 0;
  const statePath = join(directory, 'state.json');
  const credentialsPath = join(directory, 'credentials.json');
  await writeFile(credentialsPath, JSON.stringify({ appId: 'test', appSecret: 'test', allowedOpenIds: ['ou_test'] }));
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    approval: { overrideOf: () => 'never' },
    connection: { fetch: { register() {} } },
    on(event, callback) { listeners.set(event, callback); },
    effect(callback) { callback(); },
    emit(event, data) { changes.push(data); listeners.get(event)?.(data); },
    sessionController: {
      create: async () => ({ sessionId: `session-${++counter}` }),
      resolveAgent: async id => ({ agent: { session: { id } } }),
      inspect: async () => ({ events: [{ type: 'user/message', data: { content: [{ type: 'text', text: 'record' }] } }] }),
      prompt: async request => {
        prompts.push(request);
        listeners.get('session/event')({ id: request.sessionId }, { type: 'turn/start', data: { turn: 1 } });
        listeners.get('session/event')({ id: request.sessionId }, {
          type: 'user/message', data: { source: { rpcId: request.requestId } },
        });
      },
      cancel() {},
    },
  };
  await apply(ctx, {
    workspace: directory, credentialsPath, statePath,
    gatewayConfigPath: join(directory, 'gateway.json'), voiceProviderConfig: join(directory, 'voice.json'),
    maxTextChars: 16000, maxReplyChars: 3000, maxRecentMessages: 100,
    responseTimeoutMs: 10000, maxAudioBytes: 10000, maxAudioDurationMs: 60000, maxVoiceReplyChars: 1000,
  });
  t.after(() => listeners.get('dispose')());
  let messageNumber = 0;
  const sendAs = (openId, chatId, text) => handlers['im.message.receive_v1']({
    sender: { sender_type: 'user', sender_id: { open_id: openId } },
    message: { message_id: `om_${++messageNumber}`, chat_id: chatId, chat_type: 'p2p',
      message_type: 'text', content: JSON.stringify({ text }) },
  });
  const send = text => sendAs('ou_test', 'oc_test', text);
  const until = async condition => {
    const deadline = Date.now() + 2000;
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error('condition did not settle');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  const cardText = message => message.content?.body?.elements
    ?.filter(element => element.tag === 'markdown')
    .map(element => element.content)
    .join('\n') ?? '';
  send('旧会话任务');
  await until(() => prompts.length === 1);
  send('新建对话');
  send('新会话任务');
  await until(() => prompts.length === 2);
  assert.deepEqual(prompts.map(item => item.sessionId), ['session-1', 'session-2']);
  assert.equal(changes.at(-1).previousSessionId, 'session-1');
  listeners.get('session/event')({ id: 'session-1' }, {
    type: 'assistant/message', data: { turn: 1, content: [{ type: 'text', text: '旧任务结果' }] },
  });
  listeners.get('session/event')({ id: 'session-1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await until(() => messages.some(item => cardText(item).includes('旧任务结果')));
  const oldReply = messages.find(item => cardText(item).includes('旧任务结果'));
  assert.equal(oldReply.msg_type, 'interactive');
  assert.equal(oldReply.content.schema, '2.0');
  assert.match(cardText(oldReply), /会话 1/);
  send('查看会话 1');
  await until(() => messages.some(item => item.msg_type === 'interactive'));
  assert.equal(JSON.parse(await readFile(statePath)).chats.oc_test.sessionId, 'session-2');
  const callback = {
    token: 'unique-event', context: { open_chat_id: 'oc_test' }, operator: { open_id: 'ou_test' },
    action: { value: { feature: 'sessions', chatId: 'oc_test', action: 'switch', sessionId: 'session-1' } },
  };
  const action = handlers['card.action.trigger'];
  assert.equal(action(callback).toast.type, 'success');
  assert.equal(action(callback).toast.type, 'info');
  await until(() => changes.at(-1).sessionId === 'session-1');
  assert.equal(action({ ...callback, context: { open_chat_id: 'oc_other' } }).toast.type, 'error');
  assert.equal(counter, 2);
  // Complete the second request so disposal cannot schedule a late error delivery.
  listeners.get('session/event')({ id: 'session-2' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await until(() => messages.some(item => cardText(item).includes('会话 2')));

  sendAs('ou_request', 'oc_request', '申请使用');
  await until(() => messages.some(item => item.content?.header?.title?.content === '需要使用授权'));
  const requestCard = messages.find(item => item.content?.header?.title?.content === '需要使用授权');
  const requestValue = requestCard.content.body.elements[1].behaviors[0].value;
  assert.equal(action({
    token: 'authorization-apply',
    context: { open_chat_id: 'oc_request' },
    operator: { open_id: 'ou_request' },
    action: { value: requestValue },
  }).toast.type, 'success');
  await until(() => messages.some(item => item.content?.header?.title?.content === '机器人权限申请'));
  const reviewCard = messages.find(item => item.content?.header?.title?.content === '机器人权限申请');
  assert.equal(reviewCard.receive_id_type, 'open_id');
  assert.equal(reviewCard.receive_id, 'ou_test');
  const approveValue = reviewCard.content.body.elements[1].behaviors[0].value;
  assert.equal(action({
    token: 'authorization-approve',
    context: { open_chat_id: 'oc_admin' },
    operator: { open_id: 'ou_test' },
    action: { value: approveValue },
  }).toast.type, 'success');
  await until(async () => JSON.parse(await readFile(statePath)).approvedOpenIds.includes('ou_request'));
  sendAs('ou_request', 'oc_request', '审批后消息');
  await until(() => prompts.length === 3);
  assert.equal(prompts[2].sessionId, 'session-3');
  listeners.get('session/event')({ id: 'session-3' }, {
    type: 'assistant/message', data: { turn: 1, content: [{ type: 'text', text: '审批后回复' }] },
  });
  listeners.get('session/event')({ id: 'session-3' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await until(() => messages.some(item => cardText(item).includes('审批后回复')));
});
