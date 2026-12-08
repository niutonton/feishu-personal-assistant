/**
 * Provider-neutral foreground conversation. An audio provider owns capture and
 * playback; a dialogue provider decides intents without running Harness tools.
 * Interim transcripts never enter task control. No provider is selected here.
 */
export class VoiceConversation {
  constructor({ audio, dialogue, tasks, onState, onError, maxUtterances }) {
    this.audio = audio; this.dialogue = dialogue; this.tasks = tasks;
    this.onState = onState; this.onError = onError; this.maxUtterances = maxUtterances;
    this.seen = new Set(); this.epoch = 0; this.active = false; this.pending = new Set();
  }
  async connect() {
    if (this.active) throw new Error('ALREADY_CONNECTED');
    this.active = true; this.audioClose = undefined;
    try {
      this.connectionReady = this.audio.connect({
        onSpeechStart: () => this.interrupt(),
        onTranscript: item => {
          const pending = this.accept(item).catch(error => { if (this.active) this.onState('listening'); this.onError(error); });
          this.pending.add(pending); pending.finally(() => this.pending.delete(pending));
        },
        onError: error => this.onError(error),
      });
      this.handle = await this.connectionReady;
      if (!this.active) { await this.closeAudio(); return; }
      this.onState('listening');
    } catch (error) { this.active = false; throw error; }
  }
  interrupt() {
    this.epoch++;
    this.decisionAbort?.abort();
    this.speechAbort?.abort();
    // stopPlayback must synchronously discard buffered audio; cancellation alone
    // cannot prevent old audio from reaching a speaker after a barge-in.
    this.handle?.stopPlayback();
    if (this.active) this.onState('listening');
  }
  async accept(item) {
    if (!this.active || !item.final || this.seen.has(item.id)) return;
    if (typeof item.id !== 'string' || typeof item.text !== 'string' || !item.text.trim()) throw new Error('INVALID_TRANSCRIPT');
    if (this.seen.size >= this.maxUtterances) throw new Error('UTTERANCE_LIMIT');
    this.seen.add(item.id);
    this.interrupt();
    const epoch = this.epoch;
    this.decisionAbort = new AbortController();
    this.onState('thinking');
    const status = await this.tasks.status();
    if (!this.active || epoch !== this.epoch) return;
    let decision;
    try { decision = await this.dialogue.decide({ text: item.text, status, signal: this.decisionAbort.signal }); }
    catch (error) { if (!this.active || epoch !== this.epoch) return; throw error; }
    if (!this.active || epoch !== this.epoch) return;
    if (!decision || !['reply', 'status', 'stop-output', 'start', 'steer', 'queue', 'cancel'].includes(decision.action)) throw new Error('INVALID_INTENT');
    if (item.passive && !['reply', 'status'].includes(decision.action)) { this.onState('listening'); return; }
    if (decision.action === 'stop-output') { this.onState('listening'); return; }
    if (['start', 'steer', 'queue', 'cancel'].includes(decision.action)) {
      // Capture generation before reasoning; an adapter must reject stale commands.
      await this.tasks.command({ action: decision.action, text: decision.text, requestId: item.id, generation: status.generation });
    }
    if (!this.active || epoch !== this.epoch) return;
    if (typeof decision.reply === 'string' && decision.reply) {
      this.speechAbort = new AbortController();
      this.onState('speaking');
      try { await this.handle.speak(decision.reply, { signal: this.speechAbort.signal, epoch }); }
      catch (error) { if (this.active && epoch === this.epoch) throw error; }
      finally { if (this.active && epoch === this.epoch) this.onState('listening'); }
    } else if (this.active && epoch === this.epoch) this.onState('listening');
  }
  async closeAudio() {
    if (this.handle) this.audioClose ??= this.handle.close();
    await this.audioClose;
  }
  async close() {
    this.active = false; this.interrupt();
    try { await this.connectionReady; } catch (error) { /* connect() owns reporting connection failure. */ }
    await this.closeAudio();
    await Promise.allSettled([...this.pending]);
    this.onState('disconnected');
  }
}
