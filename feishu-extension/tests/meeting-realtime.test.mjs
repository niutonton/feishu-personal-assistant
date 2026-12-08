import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as waitImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import {
  createMeetingRealtimeManager,
  loadMeetingRealtimeProtocol,
} from '../src/meeting-realtime.mjs';

const meetingId = '7689111590965267651';

function socketFactory() {
  const instances = [];
  class FakeSocket extends EventEmitter {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = FakeSocket.CONNECTING;
      this.sent = [];
      instances.push(this);
      queueMicrotask(() => {
        this.readyState = FakeSocket.OPEN;
        this.emit('open');
      });
    }
    send(data) { this.sent.push(Buffer.from(data)); }
    close() {
      this.readyState = FakeSocket.CLOSED;
      this.emit('close', 1000);
    }
    terminate() {
      if (this.readyState === FakeSocket.CLOSED) return;
      this.readyState = FakeSocket.CLOSED;
      this.emit('close', 1006);
    }
  }
  return { FakeSocket, instances };
}

test('meeting realtime creates a protobuf session and handles bidirectional audio state', async () => {
  const protocol = await loadMeetingRealtimeProtocol();
  const { FakeSocket, instances } = socketFactory();
  const audio = [];
  const upstreamStates = [];
  const manager = await createMeetingRealtimeManager({
    client: {},
    logger: { info() {}, warn() {} },
    WebSocketImpl: FakeSocket,
    endpoint: async () => ({ websocketUrl: 'wss://example.test/realtime?ticket=secret' }),
    onAudio: event => audio.push(event),
    onUpstreamState: event => upstreamStates.push(event),
    reconnectDelay: () => 0,
  });
  manager.start({ meetingId });
  await waitImmediate();

  assert.equal(instances.length, 1);
  const firstFrame = protocol.Frame.decode(instances[0].sent[0]);
  assert.equal(firstFrame.service, 33555721);
  assert.equal(firstFrame.method, 1);
  assert.equal(firstFrame.payloadEncoding, 'binary');
  assert.equal(firstFrame.payloadType, 'application/x-protobuf');
  assert.equal(firstFrame.frameType, 0);
  const create = protocol.ClientEvent.toObject(protocol.ClientEvent.decode(firstFrame.payload), {
    longs: String, defaults: false,
  });
  assert.equal(create.type, 'session.create');
  assert.equal(create.sessionId, '0');
  assert.deepEqual(create.sessionCreate.session.media.audioUpstreamFormat, {
    type: 'audio/pcm', encoding: 's16le', sampleRate: 24000,
  });
  assert.equal(manager.status().audioConnected, false);

  const serverFrame = event => protocol.Frame.encode(protocol.Frame.create({
    SeqID: 0, LogID: 0, service: 33555721, method: 1,
    payloadEncoding: 'binary', payloadType: 'application/x-protobuf',
    payload: protocol.ServerEvent.encode(protocol.ServerEvent.create(event)).finish(),
    frameType: 0,
  })).finish();
  instances[0].emit('message', serverFrame({
    type: 'session.created', eventId: create.eventId, sessionId: '123',
    createdAt: new Date().toISOString(),
    sessionCreated: { clientEventId: create.eventId, session: create.sessionCreate.session },
  }), true);
  assert.equal(manager.status().audioConnected, true);
  assert.equal(manager.status().upstreamAvailable, 1);
  assert.equal(manager.status().lastSessionIdValid, true);
  assert.equal(manager.status().lastSessionIdDigits, 3);
  assert.equal(upstreamStates.length, 1);
  assert.equal(manager.append(meetingId, Buffer.alloc(960)), true);

  instances[0].emit('message', serverFrame({
    type: 'session.upstream_state.changed', eventId: 'upstream', sessionId: '123',
    sessionUpstreamStateChanged: { sessionId: '123', available: true, reason: '' },
  }), true);
  assert.equal(manager.status().upstreamAvailable, 1);
  assert.equal(manager.status().upstreamStateEvents, 1);
  assert.equal(manager.status().lastUpstreamAvailable, true);
  assert.equal(manager.status().lastUpstreamReason, '');
  assert.equal(manager.append(meetingId, Buffer.alloc(960)), true);
  const appendFrame = protocol.Frame.decode(instances[0].sent.at(-1));
  const append = protocol.ClientEvent.toObject(protocol.ClientEvent.decode(appendFrame.payload), {
    longs: String, bytes: Buffer, defaults: false,
  });
  assert.equal(append.type, 'audio.upstream.append');
  assert.equal(append.audioUpstreamAppend.delta.length, 960);

  instances[0].emit('message', serverFrame({
    type: 'audio.downstream.delta', eventId: 'audio', sessionId: '123',
    audioDownstreamDelta: {
      trackId: 'track', source: 'meeting',
      format: { type: 'audio/pcm', encoding: 's16le', sampleRate: 24000 },
      ptsMs: '20', durationMs: 20, delta: Buffer.alloc(960, 1),
    },
  }), true);
  assert.equal(audio.length, 1);
  assert.equal(audio[0].delta.length, 960);
  assert.equal(manager.status().receivedAudioBytes, 960);

  assert.equal(manager.clear(meetingId), true);
  manager.stop(meetingId, 'bot-left');
  const closeFrame = protocol.Frame.decode(instances[0].sent.at(-1));
  const close = protocol.ClientEvent.toObject(protocol.ClientEvent.decode(closeFrame.payload), {
    longs: String, enums: String, defaults: false,
  });
  assert.equal(close.type, 'session.close');
  assert.equal(close.sessionClose.reason, 'USER_LEFT');
  assert.equal(manager.status().audioConnected, false);
  assert.equal(manager.status().audioSessions, 0);
});

test('meeting realtime refreshes the one-time URL after an unexpected disconnect', async () => {
  const { FakeSocket, instances } = socketFactory();
  let endpoints = 0;
  const manager = await createMeetingRealtimeManager({
    client: {},
    logger: { info() {}, warn() {} },
    WebSocketImpl: FakeSocket,
    endpoint: async () => ({ websocketUrl: `wss://example.test/realtime?ticket=${++endpoints}` }),
    reconnectDelay: () => 0,
  });
  manager.start({ meetingId });
  await waitImmediate();
  instances[0].terminate();
  await new Promise(resolve => setTimeout(resolve, 5));
  await waitImmediate();
  assert.equal(endpoints, 2);
  assert.equal(instances.length, 2);
  assert.notEqual(instances[0].url, instances[1].url);
  manager.stop(meetingId);
});

test('meeting realtime rejects malformed PCM frames', async () => {
  const { FakeSocket } = socketFactory();
  const manager = await createMeetingRealtimeManager({
    client: {}, logger: { info() {}, warn() {} }, WebSocketImpl: FakeSocket,
    endpoint: async () => ({ websocketUrl: 'wss://example.test/realtime' }),
  });
  manager.start({ meetingId });
  await waitImmediate();
  assert.equal(manager.append(meetingId, Buffer.alloc(960)), false, 'upstream stays closed before server availability');
  assert.throws(() => manager.append(meetingId, Buffer.alloc(8001)), /2 到 8000/);
  manager.stop(meetingId);
});

test('early upstream state preserves mute and wakes output only once session is ready', async () => {
  const protocol = await loadMeetingRealtimeProtocol();
  for (const available of [false, true]) {
    const { FakeSocket, instances } = socketFactory();
    const sends = [];
    const manager = await createMeetingRealtimeManager({
      client: {}, logger: { info() {}, warn() {} }, WebSocketImpl: FakeSocket,
      endpoint: async () => ({ websocketUrl: 'wss://example.test/realtime' }),
      onUpstreamState: state => {
        if (state.available) sends.push(manager.append(meetingId, Buffer.alloc(960)));
      },
    });
    manager.start({ meetingId });
    await waitImmediate();
    const emit = event => instances[0].emit('message', protocol.Frame.encode({
      SeqID: 0, LogID: 0, service: 33555721, method: 1,
      payload: protocol.ServerEvent.encode(protocol.ServerEvent.fromObject(event)).finish(),
    }).finish(), true);
    emit({
      type: 'session.upstream_state.changed', sessionId: '123',
      sessionUpstreamStateChanged: { available, reason: available ? '' : 'mic_muted' },
    });
    emit({ type: 'session.created', sessionId: '123' });
    assert.equal(manager.status().upstreamAvailable, available ? 1 : 0);
    assert.deepEqual(sends, available ? [false, true] : []);
    if (!available) {
      assert.equal(manager.append(meetingId, Buffer.alloc(960)), false);
      assert.equal(manager.clear(meetingId), false);
    }
    manager.stop(meetingId);
  }
});
