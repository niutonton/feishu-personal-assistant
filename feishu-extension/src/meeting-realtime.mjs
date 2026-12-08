import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import protobuf from 'protobufjs';
import Long from 'long';
import WebSocket from 'ws';
import { getMeetingRealtimeEndpoint } from './meeting-api.mjs';

const SERVICE_ID = 33555721;
const METHOD = 1;
const NORMAL_FRAME = 0;
const protoPath = name => fileURLToPath(new URL(`../proto/${name}`, import.meta.url));

let protocolPromise;

export function loadMeetingRealtimeProtocol() {
  // Harness's plugin loader can prevent protobufjs's optional require("long").
  // Configure before generating decoders: longs:String cannot recover bits
  // already rounded by a Number-based int64 reader.
  protobuf.util.Long = Long;
  protobuf.configure();
  protocolPromise ??= protobuf.load([
    protoPath('frontier.proto'),
    protoPath('meeting-realtime.proto'),
  ]).then(root => ({
    Frame: root.lookupType('frontier.Frame'),
    ClientEvent: root.lookupType('meeting_realtime.v1.ClientEvent'),
    ServerEvent: root.lookupType('meeting_realtime.v1.ServerEvent'),
  }));
  return protocolPromise;
}

const longString = value => value?.toString?.() ?? String(value);

export function createMeetingRealtimeCodec(protocol) {
  const { Frame, ClientEvent, ServerEvent } = protocol;
  const encodeClientEvent = event => {
    const message = ClientEvent.fromObject(event);
    const error = ClientEvent.verify(message);
    if (error) throw new Error(`INVALID_CLIENT_EVENT: ${error}`);
    const payload = ClientEvent.encode(message).finish();
    const frame = {
      SeqID: 0, LogID: 0, service: SERVICE_ID, method: METHOD,
      payloadEncoding: 'binary', payloadType: 'application/x-protobuf',
      payload, msgId: event.eventId, frameType: NORMAL_FRAME,
    };
    const frameMessage = Frame.fromObject(frame);
    const frameError = Frame.verify(frameMessage);
    if (frameError) throw new Error(`INVALID_FRONTIER_FRAME: ${frameError}`);
    return Buffer.from(Frame.encode(frameMessage).finish());
  };
  const decodeServerEvent = raw => {
    const frame = Frame.decode(raw);
    if (frame.service !== SERVICE_ID || frame.method !== METHOD) {
      throw new Error('UNEXPECTED_FRONTIER_FRAME');
    }
    const event = ServerEvent.toObject(ServerEvent.decode(frame.payload), {
      longs: String, bytes: Buffer, enums: String, defaults: false, oneofs: true,
    });
    return event;
  };
  return { encodeClientEvent, decodeServerEvent };
}

export async function createMeetingRealtimeManager({
  client,
  logger,
  WebSocketImpl = WebSocket,
  endpoint = meetingId => getMeetingRealtimeEndpoint(client, meetingId),
  onAudio = () => {},
  onUpstreamState = () => {},
  reconnectDelay = attempt => Math.min(1000 * (2 ** (attempt - 1)), 15000),
  connectTimeoutMs = 15000,
  closeTimeoutMs = 1500,
  heartbeatIntervalMs = 10000,
}) {
  const codec = createMeetingRealtimeCodec(await loadMeetingRealtimeProtocol());
  const sessions = new Map();
  const metrics = {
    opened: 0, connected: 0, reconnects: 0, stopped: 0, failed: 0,
    serverEvents: 0, upstreamStateEvents: 0,
    receivedAudioFrames: 0, receivedAudioBytes: 0,
    lastServerEvent: null, lastUpstreamAvailable: null,
    lastUpstreamReason: null, lastSessionIdValid: null,
    lastSessionIdDigits: null, lastFailedEventType: null, lastError: null,
    lastReceivedAt: null, lastSentAt: null, lastAudioReceivedAt: null,
    lastAudioSentAt: null, lastPongAt: null, lastCloseCode: null,
    heartbeatTimeouts: 0,
  };
  const openState = WebSocketImpl.OPEN ?? 1;
  const safeError = error => String(error?.code ?? error?.message ?? 'MEETING_REALTIME_ERROR')
    .replace(/wss?:\/\/\S+/g, '[url hidden]').slice(0, 160);
  const status = () => ({
    audioConnected: [...sessions.values()].some(item => item.state === 'connected'),
    audioSessions: sessions.size,
    upstreamAvailable: [...sessions.values()].filter(item => item.upstreamAvailable).length,
    bufferedBytes: [...sessions.values()].reduce((sum, item) => sum + (item.socket?.bufferedAmount ?? 0), 0),
    ...metrics,
  });
  const send = (entry, payload) => {
    if (entry.socket?.readyState !== openState) return false;
    const eventId = randomUUID();
    entry.socket.send(codec.encodeClientEvent({
      eventId, createdAt: new Date().toISOString(),
      sessionId: entry.sessionId ?? 0, ...payload,
    }));
    metrics.lastSentAt = Date.now();
    if (payload.type === 'audio.upstream.append') metrics.lastAudioSentAt = metrics.lastSentAt;
    entry.sentTypes.set(eventId, payload.type);
    if (entry.sentTypes.size > 32) entry.sentTypes.delete(entry.sentTypes.keys().next().value);
    return true;
  };
  const scheduleReconnect = entry => {
    if (entry.closing || sessions.get(entry.meetingId) !== entry || entry.timer) return;
    const delay = reconnectDelay(++entry.attempt);
    metrics.reconnects++;
    entry.state = 'reconnecting';
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void connect(entry);
    }, delay);
    entry.timer.unref?.();
  };
  const handleEvent = (entry, event) => {
    metrics.serverEvents++;
    metrics.lastServerEvent = event.type ?? null;
    if (event.type === 'session.created') {
      entry.sessionId = longString(event.sessionId);
      metrics.lastSessionIdValid = /^[1-9]\d*$/.test(entry.sessionId);
      metrics.lastSessionIdDigits = entry.sessionId.length;
      entry.state = 'connected';
      entry.attempt = 0;
      metrics.connected++;
      // The initial state event is optional and may arrive before created.
      // Preserve explicit false, and retry queued output after becoming ready.
      entry.upstreamAvailable ??= true;
      onUpstreamState({ meetingId: entry.meetingId, available: entry.upstreamAvailable, reason: metrics.lastUpstreamReason });
      logger.info(`feishu-meeting-audio: connected ${entry.meetingId}`);
      return;
    }
    if (event.type === 'session.upstream_state.changed') {
      const state = event.sessionUpstreamStateChanged ?? {};
      entry.upstreamAvailable = Boolean(state.available);
      metrics.upstreamStateEvents++;
      metrics.lastUpstreamAvailable = entry.upstreamAvailable;
      metrics.lastUpstreamReason = typeof state.reason === 'string' ? state.reason.slice(0, 160) : null;
      onUpstreamState({
        meetingId: entry.meetingId,
        available: entry.upstreamAvailable,
        reason: metrics.lastUpstreamReason,
      });
      return;
    }
    if (event.type === 'audio.downstream.delta') {
      const audio = event.audioDownstreamDelta;
      if (!Buffer.isBuffer(audio?.delta)) return;
      metrics.receivedAudioFrames++;
      metrics.receivedAudioBytes += audio.delta.length;
      metrics.lastAudioReceivedAt = Date.now();
      onAudio({
        meetingId: entry.meetingId,
        trackId: audio.trackId,
        source: audio.source,
        format: audio.format,
        ptsMs: longString(audio.ptsMs),
        durationMs: audio.durationMs,
        delta: audio.delta,
      });
      return;
    }
    if (event.type === 'error') {
      const protocolError = event.error ?? {};
      metrics.failed++;
      metrics.lastError = String(protocolError.code ?? 'PROTOCOL_ERROR');
      metrics.lastFailedEventType = entry.sentTypes.get(protocolError.clientEventId) ?? null;
      logger.warn(`feishu-meeting-audio: protocol error (${metrics.lastError})`);
      if (protocolError.retryable || ['ERROR_CODE_SESSION_EXPIRED', 'ERROR_CODE_CONNECTION_REPLACED'].includes(protocolError.code)) {
        entry.socket?.terminate();
      }
      return;
    }
    if (event.type === 'session.closed') {
      entry.socket?.close(1000);
    }
  };
  const connect = async entry => {
    const generation = ++entry.generation;
    entry.state = entry.attempt ? 'reconnecting' : 'connecting';
    entry.sessionId = null;
    entry.upstreamAvailable = null;
    try {
      const { websocketUrl } = await endpoint(entry.meetingId);
      if (entry.closing || sessions.get(entry.meetingId) !== entry || generation !== entry.generation) return;
      const socket = new WebSocketImpl(websocketUrl, {
        handshakeTimeout: connectTimeoutMs,
        maxPayload: 16 * 1024 * 1024,
      });
      entry.socket = socket;
      let opened = false;
      let heartbeatTimer;
      let awaitingPong = false;
      const timeout = setTimeout(() => {
        if (!opened) socket.terminate();
      }, connectTimeoutMs);
      timeout.unref?.();
      socket.on('open', () => {
        opened = true;
        clearTimeout(timeout);
        if (entry.closing || generation !== entry.generation) return socket.close(1000);
        metrics.opened++;
        if (heartbeatIntervalMs > 0 && typeof socket.ping === 'function') {
          heartbeatTimer = setInterval(() => {
            if (entry.closing || generation !== entry.generation || socket.readyState !== openState) return;
            if (awaitingPong) {
              metrics.heartbeatTimeouts++;
              metrics.lastError = 'HEARTBEAT_TIMEOUT';
              socket.terminate();
              return;
            }
            awaitingPong = true;
            socket.ping();
          }, heartbeatIntervalMs);
          heartbeatTimer.unref?.();
        }
        send(entry, {
          type: 'session.create',
          sessionCreate: { session: { media: {
            audioUpstreamFormat: { type: 'audio/pcm', encoding: 's16le', sampleRate: 24000 },
            audioDownstreamFormat: { type: 'audio/pcm', encoding: 's16le', sampleRate: 24000 },
          } } },
        });
      });
      socket.on('message', (raw, binary = true) => {
        if (!binary || entry.closing || generation !== entry.generation) return;
        metrics.lastReceivedAt = Date.now();
        // #region debug-point E:media-health
        if (process.env.DEBUG_SESSION_ID === 'meeting-response-delay' && (!entry.debugHealthAt || Date.now() - entry.debugHealthAt >= 5000)) { entry.debugHealthAt = Date.now(); void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'post-fix-2', hypothesisId: 'E', location: 'meeting-realtime:receive', msg: '[DEBUG] media connection health', data: { available: entry.upstreamAvailable, bufferedBytes: socket.bufferedAmount ?? 0, lastAudioSentAt: metrics.lastAudioSentAt, lastAudioReceivedAt: metrics.lastAudioReceivedAt, lastCloseCode: metrics.lastCloseCode }, ts: Date.now() }) }).catch(() => {}); }
        // #endregion
        try {
          handleEvent(entry, codec.decodeServerEvent(raw));
        } catch (error) {
          metrics.failed++;
          metrics.lastError = safeError(error);
          logger.warn(`feishu-meeting-audio: invalid frame (${metrics.lastError})`);
        }
      });
      socket.on('unexpected-response', (_request, response) => {
        response.resume();
        metrics.failed++;
        metrics.lastError = `HTTP_${response.statusCode}`;
      });
      socket.on('error', error => {
        metrics.lastError = safeError(error);
      });
      socket.on('pong', () => {
        awaitingPong = false;
        metrics.lastPongAt = Date.now();
      });
      socket.on('close', code => {
        metrics.lastCloseCode = code ?? null;
        clearTimeout(timeout);
        clearInterval(heartbeatTimer);
        if (generation !== entry.generation) return;
        if (entry.socket === socket) entry.socket = null;
        entry.sessionId = null;
        entry.upstreamAvailable = false;
        onUpstreamState({ meetingId: entry.meetingId, available: false, reason: 'connection-closed' });
        if (!entry.closing && sessions.get(entry.meetingId) === entry) scheduleReconnect(entry);
      });
    } catch (error) {
      metrics.failed++;
      metrics.lastError = safeError(error);
      logger.warn(`feishu-meeting-audio: connection failed (${metrics.lastError})`);
      scheduleReconnect(entry);
    }
  };
  const start = ({ meetingId }) => {
    if (sessions.has(meetingId)) return;
    const entry = {
      meetingId, socket: null, sessionId: null, upstreamAvailable: null,
      state: 'connecting', attempt: 0, generation: 0, timer: null,
      sentTypes: new Map(), closing: false,
    };
    sessions.set(meetingId, entry);
    void connect(entry);
  };
  const stop = (meetingId, reason = 'user-left') => {
    const entry = sessions.get(meetingId);
    if (!entry) return;
    sessions.delete(meetingId);
    entry.closing = true;
    entry.generation++;
    clearTimeout(entry.timer);
    entry.upstreamAvailable = false;
    if (entry.socket?.readyState === openState && entry.sessionId) {
      send(entry, { type: 'session.close', sessionClose: { reason: 1 } });
      const timer = setTimeout(() => entry.socket?.terminate(), closeTimeoutMs);
      timer.unref?.();
    } else {
      entry.socket?.terminate();
    }
    metrics.stopped++;
    logger.info(`feishu-meeting-audio: stopped ${meetingId} (${reason})`);
  };
  const append = (meetingId, delta) => {
    if (!Buffer.isBuffer(delta) || delta.length < 2 || delta.length > 8000 || delta.length % 2) {
      throw new Error('音频帧必须是 2 到 8000 字节的偶数字节 PCM');
    }
    const entry = sessions.get(meetingId);
    if (!entry || entry.state !== 'connected' || !entry.upstreamAvailable) return false;
    return send(entry, { type: 'audio.upstream.append', audioUpstreamAppend: { delta } });
  };
  const clear = meetingId => {
    const entry = sessions.get(meetingId);
    return Boolean(entry?.sessionId && entry.upstreamAvailable) && send(entry, {
      type: 'audio.upstream.clear', audioUpstreamClear: {},
    });
  };
  const dispose = () => {
    for (const meetingId of [...sessions.keys()]) stop(meetingId, 'dispose');
  };
  return { start, stop, append, clear, status, dispose };
}
