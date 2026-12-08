import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
  applyMeetingActivity,
  createMeetingVoiceBridge,
  createPcm24To16Resampler,
  float32LeToPcm16Le,
  hasRepeatedSpeech,
} from '../src/meeting-voice-bridge.mjs';

const meetingId = '7689111590965267651';

class FakeDoubao extends EventEmitter {
  static instances = [];
  constructor(options) {
    super();
    this.options = options;
    this.audioFrames = [];
    this.sent = [];
    this.contexts = [];
    this.interruptions = 0;
    this.closed = false;
    FakeDoubao.instances.push(this);
  }
  audio(frame) { this.audioFrames.push(Buffer.from(frame)); }
  send(event) { this.sent.push(event); }
  update(context) { this.contexts.push(context); }
  interrupt() { this.interruptions++; }
  close() { this.closed = true; }
}

test('24 kHz PCM resampling stays aligned across input chunks', () => {
  const input = Buffer.alloc(12);
  [100, 200, 400, -100, -200, -400].forEach((sample, index) => {
    input.writeInt16LE(sample, index * 2);
  });
  const resampler = createPcm24To16Resampler();
  const first = resampler.push(input.subarray(0, 8));
  const second = resampler.push(input.subarray(8));
  assert.deepEqual(
    [...Buffer.concat([first, second]).values()],
    [...Buffer.from([100, 0, 44, 1, 156, 255, 212, 254]).values()],
  );
});

test('tracks active Magic Share documents by share ID', () => {
  const documents = new Map();
  assert.equal(applyMeetingActivity(documents, {
    payload: { magic_share_started_items: [{
      share_id: 'share-a',
      share_doc: { title: '结算 PRD', url: 'https://bytedance.larkoffice.com/docx/abc' },
    }] },
  }), true);
  assert.deepEqual([...documents.values()], [{
    title: '结算 PRD',
    url: 'https://bytedance.larkoffice.com/docx/abc',
  }]);
  assert.equal(applyMeetingActivity(documents, {
    payload: { magic_share_started_items: [{
      share_id: 'share-a',
      share_doc: { title: '冲突文档', url: 'https://bytedance.larkoffice.com/docx/other' },
    }] },
  }), false, 'a conflicting duplicate never replaces the original mapping');
  assert.equal(applyMeetingActivity(documents, {
    payload: { magic_share_ended_items: [{ share_id: 'share-a' }] },
  }), true);
  assert.equal(documents.size, 0);
});

test('converts realtime Float32LE output to meeting S16LE PCM', () => {
  const input = Buffer.alloc(24);
  [0, 0.5, -0.5, 1, -1, Number.NaN].forEach((sample, index) => input.writeFloatLE(sample, index * 4));
  const output = float32LeToPcm16Le(input);

  assert.deepEqual(
    Array.from({ length: output.length / 2 }, (_, index) => output.readInt16LE(index * 2)),
    [0, 16384, -16384, 32767, -32768, 0],
  );
  assert.throws(() => float32LeToPcm16Le(Buffer.alloc(2)), /INVALID_FLOAT32_PCM_24K/);
});

test('detects a nearby repeated spoken phrase without flagging normal wording', () => {
  assert.equal(hasRepeatedSpeech('现在没有正在跑的后台任务了。之前，现在没有正在跑的后台任务了。'), true);
  assert.equal(hasRepeatedSpeech('现在没有正在跑的后台任务了，之前的任务都已经结束。'), false);
});

test('meeting voice bridge gates and paces output while forwarding resampled input', async () => {
  FakeDoubao.instances.length = 0;
  const appended = [];
  let clears = 0;
  const realtime = {
    append(id, frame) {
      assert.equal(id, meetingId);
      appended.push(Buffer.from(frame));
      return true;
    },
    clear(id) {
      assert.equal(id, meetingId);
      clears++;
      return true;
    },
  };
  const bridge = createMeetingVoiceBridge({
    apiKey: 'test',
    realtime,
    logger: { info() {}, warn() {} },
    DoubaoImpl: FakeDoubao,
    outputFrameMs: 20,
    localVadEnabled: false,
    speaker: 'test-male-voice',
    model: 'test-realtime-model',
  });
  bridge.start({ meetingId });
  const voice = FakeDoubao.instances[0];
  assert.equal(voice.options.toolsEnabled, false);
  assert.equal(voice.options.proactiveSpeak, true);
  assert.equal(voice.options.voice, 'test-male-voice');
  assert.equal(voice.options.model, 'test-realtime-model');
  voice.emit('event', { type: 'session.created' });

  bridge.audio({
    meetingId,
    format: { encoding: 's16le', sampleRate: 24000 },
    delta: Buffer.alloc(960),
  });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(voice.audioFrames.length, 1);
  assert.equal(voice.audioFrames[0].length, 640);

  voice.emit('event', { type: 'conversation.item.input_audio_transcription.started' });
  const realtimeOutput = Buffer.alloc(3840);
  for (let offset = 0; offset < realtimeOutput.length; offset += 4) realtimeOutput.writeFloatLE(0.25, offset);
  voice.emit('event', {
    type: 'response.output_audio.delta',
    audio: realtimeOutput.toString('base64'),
  });
  assert.equal(appended.length, 0);
  bridge.upstreamState({ meetingId, available: true });
  assert.equal(appended.length, 1);
  assert.equal(appended[0].length, 960);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(appended.length, 2);

  voice.emit('event', { type: 'response.output_audio.started' });
  voice.emit('event', { type: 'conversation.item.input_audio_transcription.started' });
  assert.equal(clears, 1);
  assert.equal(voice.interruptions, 2);
  assert.equal(bridge.status().interruptedOutputs, 1);

  bridge.stop(meetingId);
  assert.equal(voice.closed, true);
  assert.equal(bridge.status().voiceSessions, 0);
});

test('meeting voice delegates shared PRD work once and returns the result to the voice model', async () => {
  FakeDoubao.instances.length = 0;
  const delegated = [];
  const recorded = [];
  const bridge = createMeetingVoiceBridge({
    apiKey: 'test',
    realtime: { append: () => true, clear: () => true },
    logger: { info() {}, warn() {} },
    DoubaoImpl: FakeDoubao,
    speaker: 'voice',
    model: 'model',
    localVadEnabled: false,
    speak: async () => Buffer.alloc(960),
    record: async event => recorded.push(event),
    delegate: async event => {
      delegated.push(event);
      return { id: 'task-1', status: 'completed', result: '已读取 PRD，结论如下。' };
    },
  });
  bridge.start({ meetingId, chatId: 'oc_chat', sessionId: 'session-a' });
  const voice = FakeDoubao.instances[0];
  assert.equal(voice.options.toolsEnabled, true);
  voice.emit('event', { type: 'session.created' });
  bridge.activity({
    meetingId,
    eventType: 'magic_share_started',
    payload: { magic_share_started_items: [{
      share_id: 'share-a',
      share_doc: { title: '结算 PRD', url: 'https://bytedance.larkoffice.com/docx/abc' },
    }] },
  });
  assert.match(voice.contexts.at(-1), /结算 PRD/);
  voice.emit('event', { type: 'conversation.item.input_audio_transcription.started', question_id: 'request-1' });

  const toolEvent = {
    type: 'response.function_call_arguments.done',
    items: [{
      name: 'delegate_harness',
      call_id: 'call-1',
      arguments: JSON.stringify({ acknowledgement: '我先读取这份需求文档', task: '总结关键需求和风险' }),
    }],
  };
  voice.emit('event', toolEvent);
  voice.emit('event', toolEvent);
  for (let i = 0; i < 50 && !voice.sent.some(event => event.type === 'conversation.item.create'); i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(delegated.length, 1);
  assert.equal(delegated[0].chatId, 'oc_chat');
  assert.equal(delegated[0].sessionId, 'session-a');
  assert.match(delegated[0].text, /https:\/\/bytedance\.larkoffice\.com\/docx\/abc/);
  assert.match(delegated[0].text, /总结关键需求和风险/);
  assert.equal(recorded.some(item => item.purpose === 'acknowledgement'), true);
  const toolResult = voice.sent.find(event => event.type === 'conversation.item.create');
  assert.match(toolResult.items[0].content[0].text, /已读取 PRD/);
  voice.emit('event', {
    type: 'response.output_text.done',
    response_id: 'summary-1',
    text: '后台任务已经完成。',
  });
  voice.emit('event', { type: 'response.done', response_id: 'summary-1' });
  voice.emit('event', { type: 'response.output_audio.started', response_id: 'summary-2' });
  voice.emit('event', {
    type: 'response.output_text.done',
    response_id: 'summary-2',
    text: '这是没有新输入时的重复补充。',
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(recorded.some(item => item.text === '后台任务已经完成。'), true);
  assert.equal(recorded.some(item => item.text.includes('重复补充')), false);
  assert.equal(bridge.status().delegatedTasks, 1);
  assert.equal(bridge.status().completedTasks, 1);
  assert.equal(bridge.status().suppressedResponses, 1);
  bridge.stop(meetingId);
});

test('running delegation blocks premature speech and defers its final result behind a newer turn', async t => {
  let finishTask;
  const taskResult = new Promise(resolve => { finishTask = resolve; });
  const { voice, bridge } = delegationFixture(t, {
    delegate: async () => taskResult,
  });

  inputStarted(voice, 'prd-request');
  requestTool(voice, 'write-prd', 'delegation-response');
  await tick();
  assert.match(voice.contexts.at(-1), /后台仍在执行 1 个任务/);

  voice.emit('event', { type: 'response.output_audio.started', response_id: 'delegation-response' });
  assert.equal(voice.interruptions > 0, true, 'provider speech from the tool-call response is suppressed');

  inputStarted(voice, 'follow-up');
  voice.emit('event', {
    type: 'response.output_text.done',
    response_id: 'follow-up-response',
    text: '后台还在处理。',
  });
  finishTask({ id: 'task-prd', status: 'completed', result: 'PRD 已完成。' });
  await tick();
  assert.equal(
    voice.sent.some(event => event.type === 'conversation.item.create'
      && event.items?.some(item => item.content?.[0]?.text.includes('PRD 已完成'))),
    false,
    'a final result does not take over an active newer user turn',
  );

  voice.emit('event', { type: 'response.output_audio.done', response_id: 'follow-up-response' });
  await tick();
  const finalDelivery = voice.sent.find(event => event.type === 'conversation.item.create'
    && event.items?.some(item => item.content?.[0]?.text.includes('PRD 已完成')));
  assert.ok(finalDelivery, 'audio completion releases the result even if response.done is delayed');
  assert.match(finalDelivery.items[0].content[0].text, /不得再说仍在处理/);
  assert.match(voice.contexts.at(-1), /当前没有等待返回的后台任务/);
  assert.equal(bridge.status().completedTasks, 1);
});

test('a newer delegated task releases earlier deferred results in completion order', async t => {
  const finishes = [];
  const { voice } = delegationFixture(t, {
    delegate: event => new Promise(resolve => finishes.push({ event, resolve })),
  });

  inputStarted(voice, 'first-input');
  requestTool(voice, 'first-task', 'first-delegation-response');
  await tick();
  inputStarted(voice, 'second-input');
  requestTool(voice, 'second-task', 'second-delegation-response');
  await tick();
  assert.equal(finishes.length, 2);

  finishes[0].resolve({ id: 'task-a', status: 'completed', result: '结果 A' });
  await tick();
  assert.equal(voice.sent.filter(event => event.type === 'conversation.item.create').length, 0);

  finishes[1].resolve({ id: 'task-b', status: 'completed', result: '结果 B' });
  await tick();
  const delivery = voice.sent.find(event => event.type === 'conversation.item.create');
  assert.equal(delivery.items.length, 2);
  assert.match(delivery.items[0].content[0].text, /结果 A/);
  assert.match(delivery.items[1].content[0].text, /结果 B/);
});

const tick = () => new Promise(resolve => setImmediate(resolve));
const requestTool = (voice, callId, responseId) => voice.emit('event', {
  type: 'response.function_call_arguments.done',
  response_id: responseId,
  items: [{ name: 'delegate_harness', call_id: callId,
    arguments: JSON.stringify({ acknowledgement: '我来核对', task: callId }) }],
});
const inputStarted = (voice, id) => voice.emit('event', {
  type: 'conversation.item.input_audio_transcription.started', question_id: id,
});
function delegationFixture(t, options = {}) {
  const delegated = [];
  const bridge = createMeetingVoiceBridge({
    apiKey: 'test', realtime: { append: () => true, clear: () => true },
    logger: { info() {}, warn() {} }, DoubaoImpl: FakeDoubao,
    localVadEnabled: false,
    delegate: async event => {
      delegated.push(event);
      return { id: `task-${delegated.length}`, status: 'completed', result: '已完成。' };
    },
    ...options,
  });
  t.after(() => bridge.dispose());
  bridge.start({ meetingId, chatId: 'chat', sessionId: 'session' });
  const voice = FakeDoubao.instances.at(-1);
  voice.emit('event', { type: 'session.created' });
  return { bridge, voice, delegated };
}

test('one input authorizes one delegation, never a result-driven chain', async t => {
  const { voice, bridge, delegated } = delegationFixture(t);
  requestTool(voice, 'unsolicited');
  assert.equal(delegated.length, 0);
  inputStarted(voice, 'one-input');
  requestTool(voice, 'query', 'answer-1');
  requestTool(voice, 'query', 'answer-1');
  await tick();
  requestTool(voice, 'test-cases', 'answer-2');
  await tick();
  requestTool(voice, 'format', 'answer-3');
  assert.deepEqual(delegated.map(event => event.text), ['query']);
  assert.equal(bridge.status().delegationCallsBlocked, 3);
  assert.equal(voice.sent.filter(event => event.type === 'conversation.item.create')
    .flatMap(event => event.items).filter(item => item.content[0].text.includes('NO_NEW_USER_INPUT')).length, 3);

  inputStarted(voice, 'new-user-request');
  requestTool(voice, 'actual-followup', 'answer-4');
  await tick();
  assert.deepEqual(delegated.map(event => event.text), ['query', 'actual-followup']);
  assert.notEqual(delegated[0].inputTurnId, delegated[1].inputTurnId);
  inputStarted(voice, 'new-user-request'); // Replayed ASR onset cannot reopen it.
  requestTool(voice, 'replayed-request');
  assert.equal(delegated.length, 2);
});

test('concurrent tool calls consume permission before acknowledgement awaits', async t => {
  let release;
  const { voice, delegated } = delegationFixture(t, {
    speak: () => new Promise(resolve => { release = resolve; }),
  });
  inputStarted(voice, 'one-input');
  requestTool(voice, 'query');
  requestTool(voice, 'second-call');
  voice.emit('event', { type: 'response.function_call_arguments.done', items: [
    { name: 'delegate_harness', call_id: 'batch-a', arguments: { task: 'a' } },
    { name: 'delegate_harness', call_id: 'batch-b', arguments: { task: 'b' } },
  ] });
  assert.equal(delegated.length, 0);
  release();
  await tick();
  assert.deepEqual(delegated.map(event => event.text), ['query']);
});

test('an answered chat turn cannot later authorize a spontaneous task', async t => {
  const { voice, delegated } = delegationFixture(t);
  inputStarted(voice, 'chat');
  voice.emit('event', { type: 'response.output_text.done', response_id: 'chat-reply', text: '你好' });
  voice.emit('event', { type: 'response.done', response_id: 'chat-reply' });
  requestTool(voice, 'spontaneous');
  assert.equal(delegated.length, 0);
  inputStarted(voice, 'real-request');
  requestTool(voice, 'late-old-response', 'chat-reply');
  requestTool(voice, 'real-work', 'new-reply');
  await tick();
  assert.deepEqual(delegated.map(event => event.text), ['real-work']);
});

test('repeated provider speech is interrupted before it can keep looping', t => {
  const { voice, bridge } = delegationFixture(t);
  inputStarted(voice, 'progress');
  const interruptionsBeforeReply = voice.interruptions;
  voice.emit('event', { type: 'response.output_audio.started', response_id: 'progress-response' });
  voice.emit('event', {
    type: 'response.output_text.delta',
    response_id: 'progress-response',
    delta: '现在没有正在跑的后台任务了。之前，',
  });
  voice.emit('event', {
    type: 'response.output_text.delta',
    response_id: 'progress-response',
    delta: '现在没有正在跑的后台任务了。',
  });
  assert.equal(voice.interruptions, interruptionsBeforeReply + 1);
  assert.equal(bridge.status().repeatedResponses, 1);
});

test('id-less audio from an unsolicited response cannot inherit the prior response permit', t => {
  const { voice, bridge } = delegationFixture(t);
  inputStarted(voice, 'progress');
  voice.emit('event', { type: 'response.output_audio.started', response_id: 'allowed-response' });
  voice.emit('event', { type: 'response.output_audio.done', response_id: 'allowed-response' });
  const interruptions = voice.interruptions;
  const outputFrames = bridge.status().providerOutputFrames;

  voice.emit('event', { type: 'response.output_audio.started', response_id: 'unsolicited-response' });
  voice.emit('event', {
    type: 'response.output_audio.delta',
    audio: Buffer.alloc(1920).toString('base64'),
  });

  assert.equal(voice.interruptions, interruptions, 'silent suppression must not trigger provider retries');
  assert.equal(bridge.status().providerOutputFrames, outputFrames, 'id-less audio stays bound to the blocked response');
  assert.equal(bridge.status().suppressedResponses, 1);
});

test('local audio authorizes work before ASR; late ASR never reopens the turn', async t => {
  const records = [];
  const { voice, bridge, delegated } = delegationFixture(t, {
    localVadEnabled: true, vadSilenceMs: 20,
    record: async event => records.push(event),
  });
  const audio = amplitude => {
    const delta = Buffer.alloc(960);
    for (let i = 0; i < delta.length; i += 2) delta.writeInt16LE(amplitude, i);
    bridge.audio({ meetingId, format: { encoding: 's16le', sampleRate: 24000 }, delta });
  };
  audio(1000);
  audio(0);
  requestTool(voice, 'query-before-asr', 'query-response');
  await tick();
  voice.emit('event', { type: 'response.done', response_id: 'result-summary' });
  inputStarted(voice, 'late-asr');
  voice.emit('event', { type: 'conversation.item.input_audio_transcription.completed',
    question_id: 'late-asr', text: '这才是用户的原话' });
  requestTool(voice, 'task-after-late-asr');
  assert.equal(delegated.length, 1);
  assert.equal(records.filter(event => event.role === 'user')[0].text, '这才是用户的原话');
  for (let i = 0; i < 50 && !bridge.status().vadCommits; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(bridge.status().vadCommits, 1);
  audio(1000);
  requestTool(voice, 'real-second-turn', 'second-response');
  await tick();
  assert.equal(delegated.length, 2);
});

test('reconnects discard unused input permissions and ignore old provider callbacks', async t => {
  let persisted = '{"tasks":[{"text":"整理审核结果","status":"running"}]}';
  const { voice, bridge, delegated } = delegationFixture(t, {
    reconnectDelayMs: 1,
    getContext: () => persisted,
  });
  assert.match(voice.options.context, /整理审核结果/);
  inputStarted(voice, 'old-input');
  persisted = '{"tasks":[{"text":"整理审核结果","status":"completed","result":"已整理完成"}]}';
  voice.emit('closed');
  for (let i = 0; i < 50 && FakeDoubao.instances.at(-1) === voice; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  const fresh = FakeDoubao.instances.at(-1);
  assert.notEqual(fresh, voice);
  assert.match(fresh.options.context, /已整理完成/);
  fresh.emit('event', { type: 'session.created' });
  requestTool(fresh, 'replayed-on-reconnect');
  requestTool(voice, 'old-callback');
  inputStarted(fresh, 'old-input');
  requestTool(fresh, 'replayed-asr');
  assert.equal(delegated.length, 0);
  inputStarted(fresh, 'fresh-input');
  requestTool(fresh, 'fresh-work');
  await tick();
  assert.equal(delegated.length, 1);
  assert.equal(bridge.status().voiceReconnects, 1);
});

test('meeting finalized transcripts are metrics-only and never echoed into the voice model', async () => {
  FakeDoubao.instances.length = 0;
  const recorded = [];
  const endedAt = Date.now();
  const bridge = createMeetingVoiceBridge({
    apiKey: 'test',
    realtime: { append: () => true, clear: () => true },
    logger: { info() {}, warn() {} },
    DoubaoImpl: FakeDoubao,
    speaker: 'voice',
    model: 'model',
    record: async event => recorded.push(event),
    now: () => endedAt + 500,
  });
  bridge.start({
    meetingId,
    chatId: 'oc_chat',
    sessionId: 'session-a',
    ownerOpenId: 'ou_owner',
  });
  const voice = FakeDoubao.instances[0];
  voice.emit('event', { type: 'session.created' });
  assert.equal(voice.sent[0].type, 'input_audio_mute.commit');
  const activity = {
    meetingId,
    eventType: 'transcript_received',
    payload: { transcript_received_items: [{
      sentence_id: 'sentence-1',
      end_time_ms: new Date(endedAt).toISOString(),
      text: '检查授权状态',
      speaker: { id: 'ou_owner', user_type: 1 },
    }] },
  };
  bridge.activity(activity);
  bridge.activity(activity);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(voice.sent.some(event => event.type === 'speech_text_buffer.commit'), false);
  assert.equal(recorded.length, 0);
  assert.equal(bridge.status().transcriptCommits, 1);
  assert.equal(bridge.status().transcriptDuplicates, 1);
  assert.equal(bridge.status().lastTranscriptCommitDelayMs, 500);

  bridge.activity({
    ...activity,
    payload: { transcript_received_items: [{
      ...activity.payload.transcript_received_items[0],
      sentence_id: 'bot-sentence',
      speaker: { id: 'ou_bot', user_type: 10 },
    }] },
  });
  assert.equal(bridge.status().transcriptIgnored, 1);
  bridge.stop(meetingId);
});

test('reconnect recovery submits one finalized owner transcript exactly once', async t => {
  FakeDoubao.instances.length = 0;
  const recorded = [];
  const delegated = [];
  let clock = Date.now();
  const bridge = createMeetingVoiceBridge({
    apiKey: 'test',
    realtime: { append: () => true, clear: () => true },
    logger: { info() {}, warn() {} },
    DoubaoImpl: FakeDoubao,
    reconnectDelayMs: 1,
    localVadEnabled: false,
    record: async event => recorded.push(event),
    delegate: async event => {
      delegated.push(event);
      return { id: 'recovered-task', status: 'completed', result: '已恢复执行。' };
    },
    now: () => clock,
  });
  t.after(() => bridge.dispose());
  bridge.start({
    meetingId,
    chatId: 'oc_chat',
    sessionId: 'session-a',
    ownerOpenId: 'ou_owner',
  });
  const failed = FakeDoubao.instances[0];
  failed.emit('event', { type: 'session.created' });
  clock += 1000;
  failed.emit('failure', '语音服务错误：45000000 / session_error / temporary failure');
  clock += 200;
  const activity = {
    meetingId,
    eventType: 'transcript_received',
    payload: { transcript_received_items: [{
      sentence_id: 'recovered-sentence',
      end_time_ms: new Date(clock).toISOString(),
      text: '把获取 Series ID 加到需求最前面',
      speaker: { id: 'ou_owner', user_type: 1 },
    }] },
  };
  bridge.activity(activity);
  bridge.activity(activity);
  failed.emit('closed');
  for (let index = 0; index < 50 && FakeDoubao.instances.at(-1) === failed; index++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  const recovered = FakeDoubao.instances.at(-1);
  assert.notEqual(recovered, failed);
  clock += 1000;
  recovered.emit('event', { type: 'session.created' });
  const recoveredInputs = recovered.sent.filter(event => event.type === 'speech_text_buffer.commit');
  assert.deepEqual(recoveredInputs.map(event => event.text), ['把获取 Series ID 加到需求最前面']);
  bridge.activity(activity);
  assert.equal(recovered.sent.filter(event => event.type === 'speech_text_buffer.commit').length, 1);
  requestTool(recovered, 'recovered-call', 'recovered-response');
  await tick();
  assert.equal(delegated.length, 1);
  assert.equal(recorded.filter(event => event.role === 'user').length, 1);
  assert.equal(bridge.status().transcriptRecoveriesQueued, 1);
  assert.equal(bridge.status().transcriptRecoveriesSent, 1);
  assert.equal(bridge.status().transcriptDuplicates, 2);
});

test('local VAD commits a meeting audio turn after 500ms silence', async () => {
  FakeDoubao.instances.length = 0;
  const bridge = createMeetingVoiceBridge({
    apiKey: 'test',
    realtime: { append: () => true, clear: () => true },
    logger: { info() {}, warn() {} },
    DoubaoImpl: FakeDoubao,
    speaker: 'voice',
    model: 'model',
  });
  bridge.start({ meetingId });
  const voice = FakeDoubao.instances[0];
  voice.emit('event', { type: 'session.created' });
  const frame = amplitude => {
    const value = Buffer.alloc(960);
    for (let offset = 0; offset < value.length; offset += 2) value.writeInt16LE(amplitude, offset);
    return value;
  };
  bridge.audio({
    meetingId,
    format: { encoding: 's16le', sampleRate: 24000 },
    delta: frame(1000),
  });
  for (let index = 0; index < 25; index++) {
    await new Promise(resolve => setTimeout(resolve, 20));
    bridge.audio({
      meetingId,
      format: { encoding: 's16le', sampleRate: 24000 },
      delta: frame(0),
    });
  }
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(voice.sent.filter(event => event.type === 'input_audio_unmute.commit').length, 1);
  assert.equal(voice.sent.filter(event => event.type === 'input_audio_mute.commit').length, 2);
  assert.equal(bridge.status().vadStarts, 1);
  assert.equal(bridge.status().vadCommits, 1);
  assert.equal(voice.audioFrames.length > 0, true);
  bridge.stop(meetingId);
});
