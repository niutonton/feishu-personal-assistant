// Capture and resample to 16 kHz mono PCM; keep state across render quanta.
class VoiceCapture extends AudioWorkletProcessor {
  constructor() { super(); this.sum = 0; this.count = 0; this.phase = 0; this.samples = []; }
  process(inputs) {
    const data = inputs[0]?.[0]; if (!data) return true;
    for (const value of data) {
      this.sum += value; this.count++; this.phase += 16000;
      if (this.phase >= sampleRate) {
        this.phase -= sampleRate;
        this.samples.push(Math.max(-32768, Math.min(32767, Math.round(this.sum / this.count * 32767))));
        this.sum = 0; this.count = 0;
      }
      if (this.samples.length === 3200) {
        const frame = new ArrayBuffer(6400), view = new DataView(frame);
        this.samples.forEach((v, i) => view.setInt16(i * 2, v, true));
        this.port.postMessage(frame, [frame]); this.samples = [];
      }
    }
    return true;
  }
}
registerProcessor('voice-capture', VoiceCapture);
