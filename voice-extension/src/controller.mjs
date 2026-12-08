import { randomUUID } from 'node:crypto';

import { VoiceError } from '../../voice-core/src/errors.mjs';
export { VoiceError } from '../../voice-core/src/errors.mjs';

/** Serializes task mutations per voice conversation; audio never shares this queue. */
export class VoiceController {
  constructor(backend, limits) {
    this.backend = backend;
    this.limits = limits;
    this.sessions = new Map();
    this.disposed = false;
    this.opening = 0; this.pendingOpens = new Set();
  }
  open(taskSessionId) {
    const promise = this.openSession(taskSessionId);
    this.pendingOpens.add(promise);
    promise.then(() => this.pendingOpens.delete(promise), () => this.pendingOpens.delete(promise));
    return promise;
  }
  async openSession(taskSessionId) {
    if (this.disposed) throw new VoiceError('DISPOSED', 503);
    if (this.sessions.size + this.opening >= this.limits.maxSessions) throw new VoiceError('SESSION_LIMIT', 429);
    this.opening++;
    try {
      const taskId = taskSessionId === undefined ? await this.backend.create() : await this.backend.attach(taskSessionId);
      if ([...this.sessions.values()].some(state => state.taskId === taskId && !state.closed)) throw new VoiceError('SESSION_ALREADY_CONNECTED', 409);
      if (this.disposed) throw new VoiceError('DISPOSED', 503);
      const id = randomUUID();
      this.sessions.set(id, { id, taskId, generation: 0, closed: false, requests: new Map(), tail: Promise.resolve(), event: null });
      return this.status(id);
    } finally { this.opening--; }
  }
  get(id) {
    const state = this.sessions.get(id);
    if (!state || state.closed) throw new VoiceError('SESSION_NOT_FOUND', 404);
    return state;
  }
  idsForTask(taskId) {
    return [...this.sessions.values()]
      .filter(state => state.taskId === taskId && !state.closed)
      .map(state => state.id);
  }
  status(id) {
    return this.snapshot(this.get(id));
  }
  snapshot(state) {
    return { voiceSessionId: state.id, taskSessionId: state.taskId, generation: state.generation,
      ...this.backend.status(state.taskId), lastEvent: state.event };
  }
  observe(taskId, event) {
    for (const state of this.sessions.values()) if (state.taskId === taskId) { state.event = event; if (event.type === 'turn/start') { state.generation++; state.result = ''; } }
  }
  async command(input) {
    const state = this.get(input.voiceSessionId);
    const fingerprint = JSON.stringify([input.action, input.generation, input.text ?? null]);
    const previous = state.requests.get(input.requestId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new VoiceError('REQUEST_ID_CONFLICT', 409);
      return previous.promise;
    }
    if (state.requests.size >= this.limits.maxRequests) throw new VoiceError('REQUEST_LIMIT', 429);
    const promise = state.tail.then(async () => {
      if (this.disposed || state.closed) throw new VoiceError('SESSION_CLOSED', 410);
      if (input.action !== 'input' && input.generation !== state.generation) throw new VoiceError('STALE_TASK', 409);
      const current = this.backend.status(state.taskId);
      if (input.action === 'cancel') {
        await this.backend.cancel(state.taskId);
        state.generation++;
      } else {
        if (input.action === 'start' && current.running) throw new VoiceError('TASK_BUSY', 409);
        if (input.action === 'steer' && !current.running) throw new VoiceError('NO_RUNNING_TASK', 409);
        await this.backend.prompt(state.taskId, input.requestId, input.action === 'steer' ? 'steer' : 'queue', input.text);
        if (input.action === 'start') state.generation++;
      }
      return { accepted: true, ...this.snapshot(state) };
    });
    state.requests.set(input.requestId, { fingerprint, promise });
    // Keep failures for idempotency, but permit later distinct commands.
    state.tail = promise.then(() => undefined, () => undefined);
    return promise;
  }
  async close(id) {
    const state = this.get(id);
    state.closed = true;
    await state.tail;
    this.sessions.delete(id);
    return { closed: true, taskContinues: this.backend.status(state.taskId).running };
  }
  async dispose() {
    this.disposed = true;
    for (const state of this.sessions.values()) state.closed = true;
    await Promise.all([...this.sessions.values()].map(state => state.tail));
    await Promise.allSettled([...this.pendingOpens]);
    this.sessions.clear();
  }
}

/** Validate the complete untrusted command before touching task state. */
export function parseCommand(value, maxTextChars) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new VoiceError('INVALID_COMMAND');
  const allowed = ['voiceSessionId', 'requestId', 'generation', 'action', 'text'];
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new VoiceError('UNKNOWN_FIELD');
  for (const key of ['voiceSessionId', 'requestId'])
    if (typeof value[key] !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(value[key])) throw new VoiceError('INVALID_ID');
  if (!Number.isSafeInteger(value.generation) || value.generation < 0) throw new VoiceError('INVALID_GENERATION');
  if (!['input', 'start', 'steer', 'queue', 'cancel'].includes(value.action)) throw new VoiceError('INVALID_ACTION');
  if (value.action !== 'cancel' && (typeof value.text !== 'string' || !value.text.trim() || value.text.length > maxTextChars)) throw new VoiceError('INVALID_TEXT');
  if (value.action === 'cancel' && value.text !== undefined) throw new VoiceError('UNEXPECTED_TEXT');
  return value;
}
