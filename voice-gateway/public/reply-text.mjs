/** Display only received text; keep visual smoothing under 400ms of backlog. */
export class ReplyText {
  constructor(element) { this.element = element; this.target = []; this.visible = 0; }
  update({ attemptId, text, done }) {
    if (attemptId !== this.attempt || !text.startsWith(this.target.join(''))) {
      this.stop(); this.visible = 0; this.element.textContent = '';
    }
    this.attempt = attemptId;
    this.target = Array.from(text);
    this.done = done;
    this.element.classList.toggle('streaming', !done);
    if (!this.frame && this.visible < this.target.length) {
      this.last = performance.now() - 16;
      this.tick();
    }
  }
  tick = () => {
    const now = performance.now();
    const count = Math.max(1, Math.floor((now - this.last) / 12), this.target.length - this.visible - 32);
    this.visible = Math.min(this.target.length, this.visible + count);
    this.element.textContent = this.target.slice(0, this.visible).join('');
    this.last = now;
    this.frame = this.visible < this.target.length ? requestAnimationFrame(this.tick) : undefined;
  };
  stop() { cancelAnimationFrame(this.frame); this.frame = undefined; this.element.classList.remove('streaming'); }
}
