import assert from 'node:assert/strict';
import test from 'node:test';
import {
  KeyedSerialQueue,
  ResponseTracker,
  VoiceTurnMirror,
  normalizeIncomingMessage,
  normalizeState,
  rememberMessage,
  splitText,
} from '../src/core.mjs';

const event = overrides => ({
  sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
  message: {
    message_id: 'om_1',
    chat_id: 'oc_1',
    chat_type: 'p2p',
    message_type: 'text',
    content: JSON.stringify({ text: 'hello' }),
    ...overrides,
  },
});

test('normalizes private text and strips group mentions', () => {
  assert.deepEqual(normalizeIncomingMessage(event(), 100), {
    kind: 'text',
    messageId: 'om_1',
    chatId: 'oc_1',
    chatType: 'p2p',
    openId: 'ou_user',
    text: 'hello',
  });
  const group = event({
    chat_type: 'group',
    content: JSON.stringify({ text: '@_bot run tests with @_other' }),
    mentions: [
      { key: '@_bot', id: { open_id: 'ou_bot' }, name: 'bot' },
      { key: '@_other', id: { open_id: 'ou_other' }, name: 'other' },
    ],
  });
  assert.equal(
    normalizeIncomingMessage(group, 100, 'ou_bot').text,
    'run tests with @other',
  );
  assert.deepEqual(normalizeIncomingMessage(event({
    content: JSON.stringify({ text: 'axe那个人叫 @_user_1' }),
    mentions: [{ key: '@_user_1', id: 'ou_liu', id_type: 'open_id', name: '刘同科' }],
  }), 100), {
    kind: 'text',
    messageId: 'om_1',
    chatId: 'oc_1',
    chatType: 'p2p',
    openId: 'ou_user',
    text: 'axe那个人叫 @刘同科',
    mentionedNames: ['刘同科'],
  });
});

test('ignores unmentioned group messages and rejects unsupported content', () => {
  assert.equal(normalizeIncomingMessage(event({ chat_type: 'group' }), 100).kind, 'ignore');
  assert.equal(normalizeIncomingMessage(event({
    chat_type: 'group',
    mentions: [{ key: '@_other', id: { open_id: 'ou_other' }, name: 'other' }],
  }), 100, 'ou_bot').kind, 'ignore');
  assert.equal(normalizeIncomingMessage(event({ message_type: 'image' }), 100).kind, 'unsupported');
  assert.equal(normalizeIncomingMessage(event({ content: '{bad' }), 100).kind, 'invalid');
});

test('normalizes an audio message resource', () => {
  assert.deepEqual(normalizeIncomingMessage(event({
    message_type: 'audio',
    content: JSON.stringify({ file_key: 'file_audio', duration: 4200 }),
  }), 100), {
    kind: 'audio',
    messageId: 'om_1',
    chatId: 'oc_1',
    chatType: 'p2p',
    openId: 'ou_user',
    fileKey: 'file_audio',
    durationMs: 4200,
  });
});

test('normalizes rich-text JSON code blocks as text', () => {
  const json = '{\n  "product": "ad",\n  "scene": 1010\n}';
  assert.deepEqual(normalizeIncomingMessage(event({
    message_type: 'post',
    content: JSON.stringify({
      zh_cn: {
        title: '配置参数',
        content: [
          [{ tag: 'text', text: '请检查下面的 JSON：' }],
          [{ tag: 'code_block', language: 'JSON', text: json }],
        ],
      },
    }),
  }), 200), {
    kind: 'text',
    messageId: 'om_1',
    chatId: 'oc_1',
    chatType: 'p2p',
    openId: 'ou_user',
    text: `配置参数\n请检查下面的 JSON：\n${json}`,
  });
});

test('splits long replies at readable boundaries', () => {
  const chunks = splitText(`first sentence.\n${'x'.repeat(20)}`, 16);
  assert.deepEqual(chunks, ['first sentence.', 'xxxxxxxxxxxxxxxx', 'xxxx']);
  assert.ok(chunks.every(chunk => chunk.length <= 16));
});

test('serializes work per chat while allowing other chats to progress', async () => {
  const queue = new KeyedSerialQueue();
  const order = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = queue.run('a', async () => {
    order.push('a1-start');
    await gate;
    order.push('a1-end');
  });
  const second = queue.run('a', async () => order.push('a2'));
  await queue.run('b', async () => order.push('b1'));
  assert.deepEqual(order, ['a1-start', 'b1']);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['a1-start', 'b1', 'a1-end', 'a2']);
});

test('normalizes persisted state and deduplicates message ids', () => {
  const state = normalizeState({
    chats: { good: { sessionId: 'session-abc-123' }, bad: { sessionId: '../bad' } },
    p2pChatByOpenId: { ou_owner: 'oc_private', bad: 'oc_bad', ou_bad_chat: 'group' },
    recentMessageIds: ['one', 2, 'two'],
    seenUnauthorizedOpenIds: ['ou_a', 'ou_a'],
    approvedOpenIds: ['ou_allowed', 'ou_allowed', 'bad'],
    authorizationRequests: {
      ou_pending: { chatId: 'oc_request', status: 'pending', requestedAt: 12 },
      bad: { chatId: 'oc_bad', status: 'approved' },
    },
  }, 10);
  assert.deepEqual(state.chats, { good: { sessionId: 'session-abc-123' } });
  assert.deepEqual(state.p2pChatByOpenId, { ou_owner: 'oc_private' });
  assert.deepEqual(state.seenUnauthorizedOpenIds, ['ou_a']);
  assert.deepEqual(state.approvedOpenIds, ['ou_allowed']);
  assert.deepEqual(state.authorizationRequests.ou_pending, {
    chatId: 'oc_request',
    status: 'pending',
    requestedAt: 12,
    reviewedAt: 0,
  });
  assert.equal(rememberMessage(state, 'two', 2), false);
  assert.equal(rememberMessage(state, 'three', 2), true);
  assert.deepEqual(state.recentMessageIds, ['two', 'three']);
});

test('tracks the assistant text for the exact queued request turn', async () => {
  const tracker = new ResponseTracker(1000);
  const result = tracker.wait('session-1', 'request-1', async () => undefined);
  tracker.observe('session-1', { type: 'turn/start', data: { turn: 7 } });
  tracker.observe('session-1', {
    type: 'user/message',
    data: { source: { kind: 'user', rpcId: 'request-1' } },
  });
  tracker.observe('session-1', {
    type: 'assistant/message',
    data: { turn: 7, message: { content: [{ type: 'text', text: 'answer' }] } },
  });
  tracker.observe('session-1', { type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } });
  assert.equal(await result, 'answer');
  tracker.dispose();
});

test('mirrors only voice-originated turns into user and assistant text', () => {
  const mirror = new VoiceTurnMirror();
  mirror.observe('session-1', { type: 'turn/start', data: { turn: 8 } });
  assert.deepEqual(mirror.observe('session-1', {
    type: 'user/message',
    data: {
      message: {
        source: { kind: 'user', rpcId: 'voice-utterance-1' },
        content: [{ type: 'text', text: '你好' }],
      },
    },
  }), [{ role: 'user', text: '你好' }]);
  assert.deepEqual(mirror.observe('session-1', {
    type: 'assistant/message',
    data: { turn: 8, message: { content: [{ type: 'text', text: '你好，' }] } },
  }), []);
  mirror.observe('session-1', {
    type: 'assistant/message',
    data: { turn: 8, message: { content: [{ type: 'text', text: '有什么可以帮你？' }] } },
  });
  assert.deepEqual(mirror.observe('session-1', {
    type: 'turn/end',
    data: { turn: 8, reason: { kind: 'completed' } },
  }), [{ role: 'assistant', text: '你好，\n\n有什么可以帮你？' }]);

  mirror.observe('session-1', { type: 'turn/start', data: { turn: 9 } });
  assert.deepEqual(mirror.observe('session-1', {
    type: 'user/message',
    data: {
      message: {
        source: { kind: 'user', rpcId: 'feishu-message-1' },
        content: [{ type: 'text', text: '普通消息' }],
      },
    },
  }), []);
  mirror.dispose();
});
