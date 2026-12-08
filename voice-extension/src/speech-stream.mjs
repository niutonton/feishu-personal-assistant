import { MarkdownSpeech } from '../public/markdown-speech.mjs';

/** Bounded speech buffer; subtitles retain the original user-visible Markdown. */
export class SpeechStream {
  constructor({ firstChars = 120, maxWaitMs = 400, now = Date.now } = {}) {
    this.seq = 0; this.items = []; this.pending = ''; this.muted = false;
    this.firstChars = firstChars; this.maxWaitMs = maxWaitMs; this.now = now;
    this.text = ''; this.done = true; this.revision = 0;
  }
  start(id) {
    this.attempt = id; this.pending = ''; this.muted = false;
    this.markdown = new MarkdownSpeech();
    this.text = ''; this.done = false; this.first = true; this.pendingSince = null;
  }
  interrupt() {
    this.items = []; this.pending = ''; this.muted = true; this.done = true;
    this.revision++;
  }
  push(text, final = false, due = false) {
    if (this.muted) return;
    this.text = (this.text + text).slice(-16000);
    this.markdown ??= new MarkdownSpeech();
    const spoken = this.markdown.push(text, final);
    if (!this.pending && spoken) this.pendingSince = this.now();
    this.pending += spoken;
    while (this.pending) {
      const boundary = this.pending.search(/[。！？!?；;\n]/u);
      const limit = this.first ? this.firstChars : 120;
      const soft = this.pending.search(/[，,：:]/u);
      let size = boundary >= 0 ? Math.min(boundary + 1, limit)
        : soft >= (this.first ? 7 : 23) ? Math.min(soft + 1, limit)
          : this.pending.length >= limit ? limit
            : final || (due && this.pending.length >= 8) ? this.pending.length : 0;
      if (!size) break;
      size = Math.min(size, 900);
      // Do not split a UTF-16 surrogate pair at a length boundary.
      if (/[\uD800-\uDBFF]/u.test(this.pending[size - 1]) && size < this.pending.length) size--;
      const part = this.pending.slice(0, size); this.pending = this.pending.slice(size);
      // Keep emoji/Markdown in subtitles, but never synthesize a symbols-only phrase.
      if (/[\p{L}\p{N}]/u.test(part)) { this.items.push({ seq: ++this.seq, text: part }); this.first = false; }
      this.items = this.items.slice(-256);
      this.pendingSince = this.pending ? this.now() : null;
    }
  }
  read(after) {
    if (this.pendingSince !== null && this.now() - this.pendingSince >= this.maxWaitMs) this.push('', false, true);
    return {
      replies: this.items.filter(item => item.seq > after),
      text: { attemptId: this.attempt, text: this.text, done: this.done, revision: this.revision },
    };
  }
  frame(frame) {
    if (frame.type === 'start') { this.start(frame.attemptId); return; }
    if (frame.attemptId !== this.attempt) return;
    if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') this.push(frame.chunk.text);
    if (frame.type === 'end') {
      if (frame.outcome.kind === 'committed' && frame.outcome.eventType === 'assistant/message') this.push('', true);
      else this.interrupt();
      this.done = true;
    }
  }
}
