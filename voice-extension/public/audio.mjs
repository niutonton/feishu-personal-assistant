async function request(path, body, signal) {
  const response = await fetch(`/api/voice/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  if (!response.ok) { const result = await response.json(); throw new Error(result.error ?? 'VOICE_REQUEST_FAILED'); }
  return response;
}
export function createDialogue(onReply, beforeDecide = async () => {}) {
  return { async decide({ text, status, signal }) {
    await beforeDecide(); signal.throwIfAborted();
    const response = await request('dialogue', { voiceSessionId: status.voiceSessionId, text }, signal);
    const value = await response.json(); signal.throwIfAborted(); onReply(value.reply); return value;
  } };
}
export function isPlaybackEcho(text, spoken) {
  const normalize = value => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const heard = normalize(text), output = normalize(spoken);
  if (/^(别说了|停止播报|停下|stop|停止)$/.test(heard)) return false;
  return heard.length >= 2 && output.includes(heard);
}
export class BrowserAudio {
  constructor({ onTranscript, onEnded, context, uploadBatchFrames = 1 }) {
    this.context = context;
    this.onTranscript = onTranscript;
    this.onEnded = onEnded;
    this.sources = new Set();
    this.epoch = 0;
    this.uploadBatchFrames = Math.max(1, Math.min(10, uploadBatchFrames));
  }
  bindSession(id) { this.id = id; }
  async connect(callbacks) {
    if (this.closed) throw new Error('AUDIO_CONNECT_CANCELLED');
    this.callbacks = callbacks; this.frames = []; this.lastSpeech = Date.now(); this.speech = false;
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      if (this.closed) throw new Error('AUDIO_CONNECT_CANCELLED');
      this.context ??= new AudioContext();
      await Promise.race([this.context.resume(), new Promise((_, reject) => { this.resumeTimeout = setTimeout(() => reject(new Error('音频未能启动，请重新点击语音按钮')), 5000); })]);
      clearTimeout(this.resumeTimeout);
      if (this.closed) throw new Error('AUDIO_CONNECT_CANCELLED');
      await this.context.audioWorklet.addModule('/api/voice/capture.mjs');
      if (this.closed) throw new Error('AUDIO_CONNECT_CANCELLED');
      await request('audio/open', { voiceSessionId: this.id });
      if (this.closed) throw new Error('AUDIO_CONNECT_CANCELLED');
      this.input = this.context.createMediaStreamSource(this.stream);
      this.worklet = new AudioWorkletNode(this.context, 'voice-capture');
      this.mute = this.context.createGain(); this.mute.gain.value = 0;
      this.input.connect(this.worklet); this.worklet.connect(this.mute); this.mute.connect(this.context.destination);
      this.worklet.port.onmessage = event => {
        if (this.closed) return;
        const view = new DataView(event.data); let energy = 0;
        for (let i = 0; i < view.byteLength; i += 2) energy += (view.getInt16(i, true) / 32768) ** 2;
        const speaking = Math.sqrt(energy / (view.byteLength / 2)) > 0.018;
        if (speaking) {
          this.lastSpeech = Date.now();
          if (!this.speech) { this.speech = true; if (!this.outputActive && Date.now() > (this.echoUntil ?? 0)) callbacks.onSpeechStart(); }
        } else if (Date.now() - this.lastSpeech > 600) this.speech = false;
        if (this.frames.length >= 10 * this.uploadBatchFrames) { this.fail(new Error('音频网络过慢，请重新连接')); return; }
        this.frames.push(event.data);
        if (this.frames.length >= this.uploadBatchFrames) this.drain();
      };
      this.timer = setInterval(() => {
        if (!this.sources.size && Date.now() - this.lastSpeech > 60000) this.fail(new Error('静默超过一分钟，语音已断开'));
      }, 1000);
      this.limit = setTimeout(() => this.fail(new Error('本次语音已达十分钟，请重新连接')), 600000);
      return { speak: (text, options) => this.speak(text, options), stopPlayback: options => this.stopPlayback(options), close: () => this.close() };
    } catch (error) { await this.close(); throw error; }
  }
  fail(error) { if (this.closed) return; this.callbacks.onError(error); this.close().finally(() => this.onEnded()); }
  async drain() {
    if (this.draining || this.closed) return;
    this.draining = true;
    try {
      while (this.frames.length && !this.closed) {
        if (this.frames.length < this.uploadBatchFrames) return;
        const frames = this.frames.splice(0, this.uploadBatchFrames);
        const size = frames.reduce((total, frame) => total + frame.byteLength, 0);
        const merged = new Uint8Array(size);
        let offset = 0;
        for (const frame of frames) {
          merged.set(new Uint8Array(frame), offset);
          offset += frame.byteLength;
        }
        this.upload = new AbortController();
        const response = await fetch(`/api/voice/audio/push?id=${encodeURIComponent(this.id)}`, { method: 'POST', body: merged, signal: AbortSignal.any([this.upload.signal, AbortSignal.timeout(15000)]) });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error ?? 'ASR_FAILED');
        if (this.closed) return;
        if (data.interim) this.onTranscript(data.interim, false);
        for (const item of data.events) {
          // Speaker leakage must not turn an assistant reply into a user command.
          if ((this.outputActive || Date.now() < (this.echoUntil ?? 0)) && isPlaybackEcho(item.text, this.recentSpeechText())) continue;
          this.onTranscript(item.text, true); this.callbacks.onTranscript(item);
        }
      }
    } catch (error) { if (!this.closed) this.fail(error); }
    finally { this.draining = false; }
  }
  stopPlayback({ remote = true } = {}) {
    this.epoch++; this.playAbort?.abort();
    for (const source of this.sources) { try { source.stop(); } catch {} }
    this.sources.clear(); this.nextPlay = 0;
    if (!this.closed && remote) this.interruption = (this.interruption ?? Promise.resolve()).then(() => request('interrupt', { voiceSessionId: this.id })).catch(() => {});
  }
  recentSpeechText(now = Date.now()) {
    this.spokenHistory = (this.spokenHistory ?? []).filter(item => now - item.time < 10000).slice(-12);
    return this.spokenHistory.map(item => item.text).join('');
  }
  async speak(text, options) {
    this.recentSpeechText();
    this.spokenHistory.push({ text, time: Date.now() });
    const token = {}; this.outputs ??= new Set(); this.outputs.add(token);
    this.outputActive = true; this.spokenText = text;
    const finish = () => {
      this.outputs.delete(token);
      this.outputActive = this.outputs.size > 0;
      this.echoUntil = Date.now() + 2500;
    };
    try {
      const result = await this.play(text, options);
      if (options?.enqueue && result?.finished) {
        const finished = result.finished.finally(finish);
        finished.catch(() => {});
        return { finished };
      }
      finish();
      return result;
    } catch (error) { finish(); throw error; }
  }
  async play(text, { signal, enqueue = false, onFirstAudio } = {}) {
    if (!/[\p{L}\p{N}]/u.test(text)) return;
    await this.interruption;
    if (this.context.state !== 'running') await this.context.resume();
    signal.throwIfAborted();
    const epoch = this.epoch;
    this.playAbort = new AbortController();
    const combined = AbortSignal.any([signal, this.playAbort.signal]);
    const response = await request('speak', { voiceSessionId: this.id, text }, combined);
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let pending = '', succeeded = false, odd = null, firstAudio = true;
    const ended = [];
    const wait = ms => new Promise((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(combined.reason); };
      const timer = setTimeout(() => { combined.removeEventListener('abort', abort); resolve(); }, ms);
      combined.addEventListener('abort', abort, { once: true });
      if (combined.aborted) { combined.removeEventListener('abort', abort); abort(); }
    });
    const consume = async line => {
      if (!line.trim()) return;
      const item = JSON.parse(line);
      if (item.code === 20000000) { succeeded = true; return; }
      // Provider normalization can also turn an otherwise nonempty phrase into
      // unreadable text. Skip only this documented error, not other failures.
      if (item.code === 45002001 && item.message === 'No readable text!' && firstAudio) {
        succeeded = true; return;
      }
      if (item.code !== 0) throw Object.assign(new Error('TTS_PROVIDER_ERROR'), { providerCode: item.code });
      if (!item.data || epoch !== this.epoch || this.closed) return;
      let bytes = Uint8Array.from(atob(item.data), c => c.charCodeAt(0));
      if (odd !== null) { const merged = new Uint8Array(bytes.length + 1); merged[0] = odd; merged.set(bytes, 1); bytes = merged; odd = null; }
      if (bytes.length % 2) { odd = bytes.at(-1); bytes = bytes.subarray(0, -1); }
      if (!bytes.length) return;
      // Schedule at most 2 seconds ahead, in 100ms PCM blocks. Reading pauses
      // when playback falls behind, so a fast provider cannot fill memory.
      for (let offset = 0; offset < bytes.length; offset += 4800) {
        while ((this.nextPlay ?? 0) - this.context.currentTime > 2) await wait(40);
        combined.throwIfAborted();
        if (epoch !== this.epoch || this.closed) throw new DOMException('Playback stopped', 'AbortError');
        const part = bytes.subarray(offset, offset + 4800);
        const buffer = this.context.createBuffer(1, part.length / 2, 24000), channel = buffer.getChannelData(0), view = new DataView(part.buffer, part.byteOffset, part.byteLength);
        for (let i = 0; i < channel.length; i++) channel[i] = view.getInt16(i * 2, true) / 32768;
        const source = this.context.createBufferSource(); source.buffer = buffer; source.connect(this.context.destination);
        this.sources.add(source);
        ended.push(new Promise(resolve => { source.onended = () => { this.sources.delete(source); source.disconnect(); resolve(); }; }));
        this.nextPlay = Math.max(this.context.currentTime + 0.03, this.nextPlay || 0);
        source.start(this.nextPlay);
        if (firstAudio) { firstAudio = false; onFirstAudio?.({ delayMs: (this.nextPlay - this.context.currentTime) * 1000 }); }
        this.nextPlay += buffer.duration;
      }
    };
    const abort = () => { for (const source of this.sources) { try { source.stop(); } catch {} } };
    combined.addEventListener('abort', abort, { once: true });
    let finished;
    try {
      while (true) {
        const { value, done } = await reader.read(); if (done) break;
        combined.throwIfAborted(); pending += decoder.decode(value, { stream: true });
        let index; while ((index = pending.indexOf('\n')) >= 0) {
          if (index > 2000000) throw new Error('TTS_FRAME_TOO_LARGE');
          await consume(pending.slice(0, index)); pending = pending.slice(index + 1);
        }
        if (pending.length > 2000000) throw new Error('TTS_FRAME_TOO_LARGE');
      }
      pending += decoder.decode(); await consume(pending);
      if (!succeeded) throw new Error('TTS_INCOMPLETE');
      if (odd !== null) throw new Error('TTS_TRUNCATED_PCM');
      finished = Promise.all(ended).then(() => { combined.throwIfAborted(); })
        .finally(() => combined.removeEventListener('abort', abort));
      finished.catch(() => {});
      if (enqueue) return { finished };
      await finished;
    } catch (error) { abort(); throw error; }
    finally { if (!finished) combined.removeEventListener('abort', abort); await reader.cancel().catch(() => {}); }
  }
  async close() {
    this.closed = true; this.stopPlayback(); this.upload?.abort();
    clearInterval(this.timer); clearTimeout(this.limit); clearTimeout(this.resumeTimeout); this.frames = [];
    this.stream?.getTracks().forEach(track => track.stop());
    this.input?.disconnect(); this.worklet?.disconnect(); this.mute?.disconnect();
    if (this.context && this.context.state !== 'closed') await this.context.close();
  }
}
