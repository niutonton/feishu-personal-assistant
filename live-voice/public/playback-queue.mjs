// Keep only a small playback window in the worklet. Providers may generate audio
// much faster than real time; that is not a network failure.
export class PlaybackQueue {
  constructor(port, { onLimit = () => {}, maxSeconds = 180 } = {}) {
    this.port = port; this.onLimit = onLimit; this.maxSamples = maxSeconds * 24000;
    this.epoch = 0; this.chunks = []; this.queued = 0; this.sent = 0; this.consumed = 0;
    this.finished = false; this.doneSent = false;
  }
  get pendingSamples() { return this.queued + this.sent - this.consumed; }
  enqueue(buffer) {
    if (buffer.byteLength % 4) throw new Error('音频格式不匹配');
    const samples = buffer.byteLength / 4;
    if (this.pendingSamples + samples > this.maxSamples) {
      this.clear(); this.onLimit(); return false;
    }
    this.chunks.push({ buffer, offset: 0 }); this.queued += samples;
    this.finished = false; this.doneSent = false; this.pump(); return true;
  }
  done() { this.finished = true; this.pump(); }
  progress(event) {
    if (event.epoch !== this.epoch || !Number.isFinite(event.consumed)) return;
    this.consumed = Math.max(this.consumed, Math.min(this.sent, event.consumed));
    this.pump();
  }
  pump() {
    const window = 14400; // At most 600 ms awaiting consumption in the worklet.
    while (this.chunks.length && this.sent - this.consumed < window) {
      const chunk = this.chunks[0];
      const take = Math.min(4800, window - (this.sent - this.consumed), (chunk.buffer.byteLength - chunk.offset) / 4);
      const buffer = chunk.buffer.slice(chunk.offset, chunk.offset + take * 4);
      chunk.offset += take * 4; this.queued -= take; this.sent += take;
      if (chunk.offset === chunk.buffer.byteLength) this.chunks.shift();
      this.port.postMessage({ type: 'audio', epoch: this.epoch, buffer }, [buffer]);
    }
    if (this.finished && !this.chunks.length && !this.doneSent) {
      this.doneSent = true;
      this.port.postMessage({ type: 'done', epoch: this.epoch });
    }
  }
  clear() {
    this.epoch++; this.chunks = []; this.queued = 0; this.sent = 0; this.consumed = 0;
    this.finished = false; this.doneSent = false;
    this.port.postMessage({ type: 'clear', epoch: this.epoch });
  }
}
