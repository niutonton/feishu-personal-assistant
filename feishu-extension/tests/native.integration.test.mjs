import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Harness } from '../../voice-core/src/harness.mjs';
import { KeyedSerialQueue } from '../src/core.mjs';
import { installNative } from '../src/native.mjs';

test('native conversation shares text history, queues work and retains results after session switches', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'feishu-native-'));
  const originalCreate = Harness.prototype.create, originalRun = Harness.prototype.run;
  t.after(() => { Harness.prototype.create = originalCreate; Harness.prototype.run = originalRun; });
  let finish, starts = 0, workerPrompt, createdFor;
  Harness.prototype.create = async sessionId => {
    createdFor = sessionId;
    return sessionId;
  };
  Harness.prototype.run = async (_id, _request, text, progress) => {
    starts++; workerPrompt = text;
    if (starts === 2) await progress({ tools: ['read_document'] });
    return new Promise(resolve => { finish = () => resolve({ text: '青竹 https://example.com/source', evidence: [], outcome: 'completed' }); });
  };
  const routes = new Map(), listeners = new Map(), sent = [], cardUpdates = [], meetingUpdates = [];
  const execution = new KeyedSerialQueue();
  const state = { chats: { chat: { sessionId: 'session-a' } }, history: { chat: [{ sessionId: 'session-a' }, { sessionId: 'session-b' }] } };
  const internalEvents = [];
  const ctx = {
    logger: { warn() {} },
    connection: { fetch: { register: route => routes.set(route.path, route.fetch) } },
    effect: f => f(), on: (event, f) => listeners.set(event, f),
    sessionController: { inspect: async () => ({ events: [
      { seq: 1, type: 'user/message', time: 1, data: {
        source: { kind: 'user', rpcId: 'request-1' },
        content: [{ type: 'text', text: '文字口令青竹' }],
      } },
      { seq: 2, type: 'user/message', time: 2, data: {
        source: { kind: 'skill-catalog' },
        content: [{ type: 'text', text: '<system-reminder>内部技能</system-reminder>' }],
      } },
      ...internalEvents,
    ] }) },
  };
  const native = await installNative(ctx, { state, execution,
    config: { nativeStateUrl: pathToFileURL(join(directory, 'state.json')).href },
    send: async (sid, text, key) => sent.push({ sid, text, key }),
    upsertVoiceCard: async (sid, card, key, messageId) => {
      const resolved = messageId ?? `message-${cardUpdates.filter(update => !update.messageId).length + 1}`;
      cardUpdates.push({ sid, card, key, messageId, resolved });
      return resolved;
    },
    publishMeeting: async (meetingId, text, key) => meetingUpdates.push({ meetingId, text, key }),
  });
  t.after(async () => {
    listeners.get('dispose')();
    await native.coordinator.saving;
    await rm(directory, { recursive: true, force: true });
  });
  const api = async (action, value = {}) => {
    const r = await routes.get(`/api/feishu/native/${action}`)(new Request('http://local', {
      method: 'POST', body: JSON.stringify({ chatId: 'chat', sessionId: 'session-a', ...value }),
    }));
    return { status: r.status, value: await r.json() };
  };
  const until = async check => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(check());
  };
  assert.match((await api('state')).value.records[0].text, /青竹/);
  assert.equal((await api('state')).value.records.some(record => record.text.includes('内部技能')), false);
  await api('record', { role: 'user', text: '请查刚才的话题', key: 'voice:call-a:1' });
  await until(() => cardUpdates.length === 1);
  await api('record', { role: 'user', text: '请查刚才的话题', key: 'voice:call-a:1' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(cardUpdates.length, 1);
  await api('record', { role: 'assistant', text: '我来查询', key: 'reply:call-a:1' });
  await until(() => cardUpdates.length === 2);
  assert.equal(cardUpdates[1].messageId, 'message-1');
  assert.match(cardUpdates[1].card.body.elements[0].content, /\*\*你\*\*/);
  assert.match(cardUpdates[1].card.body.elements[0].content, /\*\*牛晓腾的分身\*\*/);
  await api('record', { role: 'user', text: '新的通话', key: 'voice:call-b:1' });
  await until(() => cardUpdates.length === 3);
  assert.equal(cardUpdates[2].messageId, undefined);
  assert.equal(cardUpdates[2].resolved, 'message-2');
  assert.equal(sent.some(item => item.key.startsWith('voice:') || item.key.startsWith('reply:')), false);
  let releaseText;
  const textTurn = execution.run('session-a', () => new Promise(resolve => { releaseText = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  const task = (await api('enqueue', { text: '查询口令', key: 'fc:call-a:one' })).value;
  assert.equal((await api('enqueue', { text: '查询口令', key: 'fc:call-a:one' })).value.id, task.id);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(starts, 0);
  releaseText(); await textTurn;
  await until(() => starts === 1);
  assert.equal(createdFor, 'session-a');
  assert.equal(workerPrompt, '查询口令');
  state.chats.chat.sessionId = 'session-b';
  assert.equal((await api('state')).status, 409);
  assert.equal((await api('enqueue', { text: '不应执行', key: 'fc:two' })).status, 409);
  finish();
  await until(() => cardUpdates.length === 4);
  const backendPanel = cardUpdates[3].card.body.elements.find(element => element.tag === 'collapsible_panel');
  assert.equal(cardUpdates[3].messageId, 'message-1');
  assert.equal(backendPanel.expanded, false);
  assert.match(backendPanel.elements[0].content, /青竹 https:\/\/example.com\/source/);
  assert.equal(sent.some(s => s.key === `task:${task.id}`), false);
  assert.equal((await api('task', { taskId: task.id })).value.status, 'completed');
  const decision = await listeners.get('agent/pre-step')(
    { agent: { session: { id: 'session-a' } } }, async () => ({ kind: 'accept', messages: [] }));
  assert.match(decision.messages[0].content[0].text, /青竹 https:\/\/example.com\/source/);
  const fresh = await listeners.get('agent/pre-step')(
    { agent: { session: { id: 'session-b' } } }, async () => ({ kind: 'accept', messages: [] }));
  assert.equal(fresh.messages.length, 0);
  assert.equal((await api('state', { chatId: 'foreign' })).status, 409);
  assert.equal(native.coordinator.state.sessions['session-a'].tasks.length, 1);
  assert.equal(native.coordinator.state.sessions['session-a'].voiceCards['call-a'].messageId, 'message-1');
  assert.equal(native.coordinator.state.sessions['session-a'].voiceCards['call-b'].messageId, 'message-2');
  await until(() => !native.coordinator.active.size &&
    native.coordinator.state.sessions['session-a'].delivered.includes(`task:${task.id}`));

  const meetingId = '7689584819257609154';
  state.chats.chat.sessionId = 'session-a';
  const firstFinish = finish;
  const meetingResult = native.delegate({
    chatId: 'chat', sessionId: 'session-a', meetingId,
    text: '读取文档并汇总', key: `meeting:${meetingId}:call-1`, inputTurnId: '1:1',
  });
  await until(() => starts === 2 && finish !== firstFinish &&
    meetingUpdates.some(update => /已开始|已排队/.test(update.text)));
  const meetingTask = native.coordinator.state.sessions['session-a'].tasks.at(-1);
  assert.equal(meetingTask.meetingId, meetingId);
  assert.equal(meetingTask.inputTurnId, '1:1');
  internalEvents.push({
    seq: 3, type: 'user/message', time: 3, data: {
      source: { kind: 'user', rpcId: meetingTask.id },
      content: [{ type: 'text', text: '读取文档并汇总' }],
    },
  });
  await native.record({ chatId: 'chat', sessionId: 'session-a',
    role: 'user', text: '用户真实语音', key: `meeting:${meetingId}:input:one` });
  const snapshot = (await api('state')).value;
  assert.equal(snapshot.records.some(record => record.text === '读取文档并汇总'), false);
  assert.equal(snapshot.records.some(record => record.text === '用户真实语音' && record.role === 'user'), true);
  assert.equal(snapshot.records.some(record => record.text === '文字口令青竹' && record.role === 'user'), true);
  assert.equal(snapshot.tasks.some(item => item.id === meetingTask.id), true);
  const voiceContext = JSON.parse(native.voiceContext({ chatId: 'chat', sessionId: 'session-a' }));
  assert.equal(voiceContext.records.some(record => record.text === '用户真实语音'), true);
  assert.equal(voiceContext.records.some(record => record.purpose === 'acknowledgement'), false);
  assert.equal(voiceContext.tasks.some(item => item.text === '读取文档并汇总' && item.status === 'running'), true);
  assert.throws(
    () => native.voiceContext({ chatId: 'foreign', sessionId: 'session-a' }),
    /CHAT_SESSION_CHANGED/,
  );
  finish();
  await meetingResult;
  await until(() => meetingTask.meetingDelivery.completed &&
    meetingUpdates.some(update => update.text.includes('青竹 https://example.com/source')));
  assert.equal(meetingUpdates.some(update => update.text.includes('read_document')), true);
  assert.equal(meetingUpdates.every(update => update.meetingId === meetingId), true);
  assert.equal(meetingTask.meetingDelivery.completed, true);
});
