import { gzipSync, gunzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { VoiceError } from './errors.mjs';
import { markdownToSpeech } from './markdown-speech.mjs';
const runtime = createRequire(new URL('../../runtime/package.json', import.meta.url));
const WebSocket = runtime('ws');

export function encodeAsr(type, payload, final = false) {
  const data = gzipSync(payload);
  const header = Buffer.from([0x11, (type << 4) | (final ? 2 : 0), (type === 1 ? 0x10 : 0) | 1, 0]);
  const size = Buffer.alloc(4); size.writeUInt32BE(data.length);
  return Buffer.concat([header, size, data]);
}
export function decodeAsr(buffer) {
  if (buffer.length < 8) throw new VoiceError('ASR_BAD_FRAME', 502);
  const type = buffer[1] >> 4, flags = buffer[1] & 15;
  let offset = (buffer[0] & 15) * 4;
  if (type === 15) throw new VoiceError('ASR_PROVIDER_ERROR', 502);
  if (type !== 9) return null;
  if (flags & 1) offset += 4;
  if (offset + 4 > buffer.length) throw new VoiceError('ASR_BAD_FRAME', 502);
  const size = buffer.readUInt32BE(offset); offset += 4;
  if (size > 1048576 || offset + size > buffer.length) throw new VoiceError('ASR_BAD_FRAME', 502);
  const body = buffer.subarray(offset, offset + size);
  return JSON.parse(((buffer[2] & 15) === 1 ? gunzipSync(body, { maxOutputLength: 1048576 }) : body).toString());
}
export async function loadVoiceConfig(path) {
  if (!path) return null;
  const config = JSON.parse(await readFile(path, 'utf8'));
  if (config.provider !== 'doubao' || typeof config.apiKey !== 'string' || !config.apiKey.trim()) throw new VoiceError('VOICE_CONFIG_INVALID', 503);
  return {
    apiKey: config.apiKey.trim(),
    speaker: config.speaker || 'zh_female_vv_uranus_bigtts',
    ttsResourceId: config.ttsResourceId || 'seed-tts-2.0',
    realtimeModel: config.realtimeModel || '1.2.6.1',
  };
}
export class DoubaoAudio {
  constructor(config) { this.config = config; this.connections = new Map(); }
  async open(id) {
    if (this.connections.has(id)) throw new VoiceError('AUDIO_ALREADY_OPEN', 409);
    const state = { events: [], seen: new Set(), bytes: 0, touched: Date.now(), born: Date.now(), error: null };
    const ws = state.ws = new WebSocket('wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async', {
      headers: { 'X-Api-Key': this.config.apiKey, 'X-Api-Resource-Id': 'volc.seedasr.sauc.duration', 'X-Api-Request-Id': randomUUID() },
      handshakeTimeout: 10000, maxPayload: 1048576,
    });
    this.connections.set(id, state);
    ws.on('error', () => { state.error = 'ASR_CONNECTION_FAILED'; });
    ws.on('close', () => { state.error ||= 'ASR_CONNECTION_CLOSED'; });
    ws.on('message', raw => {
      try {
        const data = decodeAsr(Buffer.from(raw));
        if (!data) return;
        if (data.code && data.code !== 1000 && data.code !== 20000000) throw new Error();
        const result = data.result;
        if (result?.text) state.interim = result.text.slice(-16000);
        for (const utterance of result?.utterances ?? []) {
          if (!utterance.definite || !utterance.text?.trim()) continue;
          const key = `${utterance.start_time}-${utterance.end_time}`;
          if (state.seen.has(key)) continue;
          state.seen.add(key);
          state.events.push({ id: randomUUID(), text: utterance.text.slice(0, 16000), final: true });
        }
        if (state.events.length > 32 || state.seen.size > 256) throw new Error();
      } catch { state.error = 'ASR_PROVIDER_ERROR'; ws.close(); }
    });
    try {
      await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', () => reject(new VoiceError('ASR_CONNECTION_FAILED', 502))); });
      ws.send(encodeAsr(1, Buffer.from(JSON.stringify({ user: { uid: id }, audio: { format: 'pcm', codec: 'raw', rate: 16000, bits: 16, channel: 1 }, request: { model_name: 'bigmodel', enable_itn: true, enable_punc: true, show_utterances: true, enable_nonstream: true, end_window_size: 800 } }))));
      return { connected: true };
    } catch (error) { this.close(id); throw error; }
  }
  push(id, bytes) {
    const state = this.connections.get(id);
    if (!state) throw new VoiceError('AUDIO_NOT_OPEN', 409);
    if (state.error) throw new VoiceError(state.error, 502);
    if (Date.now() - state.born > 600000 || state.bytes + bytes.length > 19200000) { this.close(id); throw new VoiceError('AUDIO_TIME_LIMIT', 409); }
    if (bytes.length > 12800 || bytes.length % 2) throw new VoiceError('INVALID_AUDIO');
    if (state.ws.readyState !== WebSocket.OPEN || state.ws.bufferedAmount > 64000) throw new VoiceError('AUDIO_BACKPRESSURE', 503);
    state.touched = Date.now(); state.bytes += bytes.length;
    if (bytes.length) state.ws.send(encodeAsr(2, bytes));
    return { events: state.events.splice(0), interim: state.interim ?? '' };
  }
  close(id) {
    const state = this.connections.get(id);
    if (!state) return;
    this.connections.delete(id);
    state.ws.terminate();
  }
  sweep() { for (const [id, state] of this.connections) if (Date.now() - state.touched > 15000 || Date.now() - state.born > 600000) this.close(id); }
  dispose() { for (const id of this.connections.keys()) this.close(id); }
  async speak(text, signal) {
    text = markdownToSpeech(text);
    if (!/[\p{L}\p{N}]/u.test(text)) {
      return new Response(`${JSON.stringify({ code: 20000000 })}\n`, {
        headers: { 'Content-Type': 'application/x-ndjson' },
      });
    }
    // #region debug-point A:tts-input
    if (process.env.TTS_DEBUG_RUN) void fetch('http://127.0.0.1:7778/event', { method: 'POST', body: JSON.stringify({ sessionId: 'tts-provider-error', runId: process.env.TTS_DEBUG_RUN, hypothesisId: 'A', location: 'doubao:speak', msg: '[DEBUG] TTS input category', data: { length: text.length, hasWords: /[\p{L}\p{N}]/u.test(text) }, ts: Date.now() }) }).catch(() => {});
    // #endregion
    const response = await fetch('https://openspeech.bytedance.com/api/v3/tts/unidirectional', {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json', 'X-Api-Key': this.config.apiKey, 'X-Api-Resource-Id': this.config.ttsResourceId || 'seed-tts-2.0', 'X-Api-Request-Id': randomUUID() },
      body: JSON.stringify({ user: { uid: 'harness-voice' }, req_params: { text, speaker: this.config.speaker, audio_params: { format: 'pcm', sample_rate: 24000 } } }),
    });
    // #region debug-point A:voice-missing-replies-tts-http
    if (process.env.DEBUG_SESSION_ID === 'voice-missing-replies') void (async () => { const body = response.ok ? {} : await response.clone().json().catch(() => ({})); const error = body.error ?? body.header ?? body; await fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: 'A', location: 'doubao-audio:speak', msg: '[DEBUG] TTS HTTP status', data: { status: response.status, code: error.code, message: String(error.message ?? '').slice(0, 250), resource: this.config.ttsResourceId }, ts: Date.now() }) }); })().catch(() => {});
    // #endregion
    // #region debug-point B:tts-http
    if (process.env.TTS_DEBUG_RUN) void fetch('http://127.0.0.1:7778/event', { method: 'POST', body: JSON.stringify({ sessionId: 'tts-provider-error', runId: process.env.TTS_DEBUG_RUN, hypothesisId: 'B', location: 'doubao:speak', msg: '[DEBUG] TTS HTTP response', data: { status: response.status }, ts: Date.now() }) }).catch(() => {});
    // #endregion
    // #region debug-point C:tts-frames
    if (process.env.TTS_DEBUG_RUN) void (async () => { let pending = ''; const decoder = new TextDecoder(); for await (const bytes of response.clone().body) { pending += decoder.decode(bytes, { stream: true }); let end; while ((end = pending.indexOf('\n')) >= 0) { const line = pending.slice(0, end); pending = pending.slice(end + 1); if (!line.trim()) continue; const frame = JSON.parse(line); if (frame.code !== 0) await fetch('http://127.0.0.1:7778/event', { method: 'POST', body: JSON.stringify({ sessionId: 'tts-provider-error', runId: process.env.TTS_DEBUG_RUN, hypothesisId: 'C', location: 'doubao:speak', msg: '[DEBUG] TTS terminal frame', data: { code: frame.code, hasWords: /[\p{L}\p{N}]/u.test(text), emptyText: /empty|no.*text|invalid.*text/i.test(frame.message ?? '') }, ts: Date.now() }) }).catch(() => {}); } } })().catch(() => {});
    // #endregion
    if (!response.ok) { await response.body?.cancel(); throw new VoiceError(`TTS_HTTP_${response.status}`, 502); }
    return response;
  }
}
