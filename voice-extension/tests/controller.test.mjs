import test from 'node:test';
import assert from 'node:assert/strict';
import { VoiceController, parseCommand } from '../src/controller.mjs';

function fixture() {
  const calls = []; let running = false, queued = 0;
  const backend = {
    async create() { return 'task-1'; },
    status() { return { running, queued, steering: 0 }; },
    async prompt(...args) { calls.push(args); if (running) queued++; running = true; },
    async cancel() { calls.push(['cancel']); running = false; queued = 0; },
  };
  return { controller: new VoiceController(backend, { maxSessions: 2, maxRequests: 8 }), calls };
}
const command = (state, action, requestId, text = 'hello') => ({ voiceSessionId: state.voiceSessionId, generation: state.generation, requestId, action, ...(action === 'cancel' ? {} : { text }) });
test('idempotent retries do not dispatch twice and conflicting reuse is rejected', async () => {
  const { controller, calls } = fixture(); const state = await controller.open();
  const input = command(state, 'start', 'one');
  const results = await Promise.all([controller.command(input), controller.command(input)]);
  assert.deepEqual(results[0], results[1]); assert.equal(calls.length, 1);
  await assert.rejects(controller.command({ ...input, text: 'different' }), /REQUEST_ID_CONFLICT/);
});
test('steering and queueing preserve the running task; cancellation clears pending work', async () => {
  const { controller, calls } = fixture(); let state = await controller.open();
  await assert.rejects(controller.command(command(state, 'steer', 'idle')), /NO_RUNNING_TASK/);
  state = await controller.command(command(state, 'start', 'start'));
  state = await controller.command(command(state, 'steer', 'steer'));
  assert.equal(calls.at(-1)[2], 'steer');
  state = await controller.command(command(state, 'queue', 'queue'));
  state = await controller.command(command(state, 'cancel', 'cancel'));
  assert.equal(state.running, false); assert.equal(state.queued, 0);
});
test('stale cancellation cannot stop a newer activity', async () => {
  const { controller, calls } = fixture(); const old = await controller.open();
  await controller.command(command(old, 'start', 'start'));
  await assert.rejects(controller.command(command(old, 'cancel', 'stale')), /STALE_TASK/);
  assert.equal(calls.length, 1);
});
test('disconnect leaves the background task alone and rejects future commands', async () => {
  const { controller, calls } = fixture(); let state = await controller.open();
  state = await controller.command(command(state, 'start', 'start'));
  assert.deepEqual(await controller.close(state.voiceSessionId), { closed: true, taskContinues: true });
  await assert.rejects(controller.command(command(state, 'cancel', 'late')), /SESSION_NOT_FOUND/);
  assert.equal(calls.length, 1);
});
test('untrusted commands reject invalid identities, unknown fields and oversized text', () => {
  const input = { voiceSessionId: 'voice', requestId: 'request', generation: 0, action: 'start', text: 'hi' };
  assert.equal(parseCommand(input, 2), input);
  for (const extra of [{ text: 'long' }, { generation: -1 }, { action: 'shell' }, { workspace: '/' }, { requestId: '../x' }]) assert.throws(() => parseCommand({ ...input, ...extra }, 2));
});
test('dispose drains already queued commands without dispatching them', async () => {
  const { controller, calls } = fixture(); const state = await controller.open();
  const result = controller.command(command(state, 'start', 'one'));
  await controller.dispose(); await assert.rejects(result, /SESSION_CLOSED/);
  assert.equal(calls.length, 0); await assert.rejects(controller.open(), /DISPOSED/);
});

test('closing during an admitted command preserves its receipt and waits for settlement', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const backend = { async create() { return 'task'; }, status() { return { running: true }; }, async prompt() { await gate; } };
  const controller = new VoiceController(backend, { maxSessions: 1, maxRequests: 4 });
  const state = await controller.open(); const pending = controller.command(command(state, 'queue', 'one'));
  await Promise.resolve(); const closing = controller.close(state.voiceSessionId); release();
  assert.equal((await pending).accepted, true); assert.equal((await closing).closed, true);
});

test('binding controls the selected existing session without creating a new task', async () => {
  let created = 0; const calls = [];
  const controller = new VoiceController({ create() { created++; }, async attach(id) { return id; }, status() { return { running: false, queued: 0, steering: 0 }; }, async prompt(...args) { calls.push(args); } }, { maxSessions: 3, maxRequests: 10 });
  const selected = await controller.open('session-selected');
  assert.equal(created, 0); assert.equal(selected.taskSessionId, 'session-selected');
  assert.deepEqual(controller.idsForTask('session-selected'), [selected.voiceSessionId]);
  await assert.rejects(controller.open('session-selected'), /SESSION_ALREADY_CONNECTED/);
  await controller.command(command(selected, 'start', 'speak'));
  assert.equal(calls[0][0], 'session-selected');
  await controller.close(selected.voiceSessionId);
  assert.deepEqual(controller.idsForTask('session-selected'), []);
  assert.equal((await controller.open('session-selected')).taskSessionId, 'session-selected');
});
test('a task started from the original text interface invalidates old voice decisions', async () => {
  const { controller } = fixture(); const old = await controller.open();
  controller.observe(old.taskSessionId, { type: 'turn/start', seq: 7 });
  await assert.rejects(controller.command(command(old, 'cancel', 'late')), /STALE_TASK/);
});
