/** Public errors carry stable codes, never credentials or model context. */
export class VoiceError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}
