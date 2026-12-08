// One continuous render clock. Upstream: PCM16/16k. Downstream: float32 LE/24k.
class DuplexAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ring = new Float32Array(24000 * 2);
    this.epoch = 0; this.consumed = 0; this.progress = 0;
    this.read = 0; this.write = 0; this.size = 0; this.phase = 0;
    this.started = false; this.finished = false; this.played = 0; this.underruns = 0; this.fade = 0;
    this.capture = new Int16Array(320); this.captureIndex = 0;
    this.inputPhase = 0; this.inputSum = 0; this.inputCount = 0; this.last = 0; this.report = 0;
    this.port.onmessage = ({ data }) => {
      if (data.type === 'clear') {
        this.epoch = data.epoch ?? this.epoch + 1; this.consumed = 0; this.reset(); return;
      }
      if (data.epoch !== undefined && data.epoch !== this.epoch) return;
      if (data.type === 'audio') {
        const samples = new Float32Array(data.buffer);
        if (samples.length + this.size > this.ring.length) {
          this.port.postMessage({ type: 'overflow', epoch: this.epoch }); this.reset(); return;
        }
        for (const sample of samples) {
          this.ring[this.write] = Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample)) : 0;
          this.write = (this.write + 1) % this.ring.length; this.size++;
        }
        this.finished = false;
      } else if (data.type === 'done') this.finished = true;
    };
  }
  reset() {
    this.size = 0; this.read = this.write; this.phase = 0; this.started = false; this.finished = false;
  }
  process(inputs, outputs) {
    const input = inputs[0]?.[0], out = outputs[0][0];
    if (input) for (const value of input) {
      this.inputSum += value; this.inputCount++; this.inputPhase += 16000;
      if (this.inputPhase >= sampleRate) {
        this.inputPhase -= sampleRate;
        const x = Math.max(-1, Math.min(1, this.inputSum / this.inputCount));
        this.capture[this.captureIndex++] = Math.round(x * (x < 0 ? 32768 : 32767));
        this.inputSum = 0; this.inputCount = 0;
        if (this.captureIndex === 320) {
          this.port.postMessage({ type: 'capture', buffer: this.capture.buffer, time: currentTime }, [this.capture.buffer]);
          this.capture = new Int16Array(320); this.captureIndex = 0;
        }
      }
    }
    if (!this.started && (this.size >= 24000 * .12 || (this.finished && this.size))) {
      this.started = true; this.fade = 0;
    }
    for (let i = 0; i < out.length; i++) {
      if (this.started && this.size > 0) {
        const a = this.ring[this.read], b = this.ring[(this.read + (this.size > 1 ? 1 : 0)) % this.ring.length];
        const value = a + (b - a) * this.phase;
        // A 3 ms fade on resumption; steady audio is left untouched.
        this.fade = Math.min(1, this.fade + 1 / (sampleRate * .003));
        this.last = value * this.fade;
        out[i] = this.last;
        this.phase += 24000 / sampleRate;
        while (this.phase >= 1 && this.size) {
          this.phase--; this.read = (this.read + 1) % this.ring.length; this.size--; this.played++; this.consumed++;
        }
      } else {
        this.last *= .94; out[i] = this.last;
        if (this.started) {
          if (!this.finished) this.underruns++;
          this.started = false; this.phase = 0;
        }
      }
    }
    this.report += out.length;
    this.progress += out.length;
    if (this.progress >= sampleRate * .05) {
      this.progress = 0;
      this.port.postMessage({ type: 'progress', epoch: this.epoch, consumed: this.consumed, bufferedMs: this.size / 24 });
    }
    if (this.report >= sampleRate * 2) {
      this.report = 0;
      this.port.postMessage({ type: 'stats', samples: this.played, underruns: this.underruns, bufferedMs: this.size / 24 });
    }
    return true;
  }
}
registerProcessor('duplex-audio', DuplexAudio);
