import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Harness } from '../src/harness.mjs';
import { Coordinator } from '../src/coordinator.mjs';

const root = new URL('../../', import.meta.url);
const event = (seq, type, data) => ({ seq, type, data });
const history = (id, reason = 'completed') => [
  event(0, 'turn/start', { turn: 1 }),
  event(1, 'user/message', { source: { rpcId: id } }),
  event(2, 'tool/call', { turn: 1, name: 'read' }),
  event(3, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'late result' }] } }),
  event(4, 'turn/end', { turn: 1, reason: { kind: reason } }),
];
async function fixture(t, harness) {
  const dir = await mkdtemp(new URL('../../work/recovery-test-', import.meta.url));
  const file = pathToFileURL(`${dir}/state.json`);
  const c = new Coordinator({ file, harness });
  await c.load();
  const browser = await c.browser();
  t.after(async () => { harness.close?.(); await c.saving; await rm(dir, { recursive: true, force: true }); });
  return { c, file, session: c.current(browser) };
}

test('long task survives deadline and transient transport errors without resubmitting', async t => {
  const h = new Harness(root, { pollMs: 5, slowAfterMs: 0 });
  h.create = async () => 'h';
  let prompts = 0, polls = 0;
  h.rpc = async method => {
    if (method === 'prompt') { prompts++; throw new Error('lost admission response'); }
    if (method === 'list') {
      if (++polls === 1) throw new Error('network disconnected');
      return { items: [{ sessionId: 'h', projections: { asOfSeq: 4 } }] };
    }
    return { records: history(id).map(event => ({ event })), hasMore: false };
  };
  const { c, session } = await fixture(t, h);
  let id;
  const task = await c.enqueue(session, 'one task', 'key');
  id = task.id;
  const duplicate = await c.enqueue(session, 'one task', 'key');
  let settled = false;
  const waiting = c.wait(session, task).then(result => { settled = true; return result; });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('slow progress not observed')), 1500);
    const observe = () => {
      if (!task.slow) return;
      clearTimeout(timeout); c.off('change', observe); resolve();
    };
    c.on('change', observe); observe();
  });
  assert.equal(settled, false);
  assert.equal(task.status, 'running');
  assert.equal(task.slow, true);
  assert.equal(duplicate, task);
  await waiting;
  assert.equal(task.status, 'completed');
  assert.equal(task.result, 'late result');
  assert.equal(prompts, 1);
});

test('request lookup pages past long history and never adopts a different turn result', async t => {
  const h = new Harness(root);
  t.after(() => h.close());
  const calls = [];
  h.rpc = async (method, args) => {
    if (method === 'list') return { items: [{ sessionId: 'h', projections: { asOfSeq: 8 } }] };
    calls.push(args.request.beforeSeq);
    const events = args.request.beforeSeq === undefined
      ? [event(5, 'turn/start', { turn: 2 }), event(6, 'assistant/message', { turn: 2, message: { content: [{ type: 'text', text: 'wrong result' }] } })]
      : history('original');
    return { records: events.map(event => ({ event })), hasMore: args.request.beforeSeq === undefined };
  };
  const result = await h.inspectRequest('h', 'original');
  assert.equal(result.result.text, 'late result');
  assert.deepEqual(calls, [undefined, 5]);
});

test('restart reconciles only submitted tasks, preserves queue safety, and updates delivery revision', async t => {
  let tracked = 0;
  const h = { revision: 'r', track: async () => { tracked++; return { text: 'recovered', outcome: 'completed', evidence: [] }; },
    run() { assert.fail('must not resubmit'); } };
  const { c, session, file } = await fixture(t, h);
  session.harnessId = 'h';
  session.tasks.push(
    { id: 'old', key: 'old', text: 'old', status: 'running', meetingDelivery: { completed: true } },
    { id: 'unsent', key: 'unsent', text: 'queued', status: 'queued' },
  );
  await c.save();
  const restored = new Coordinator({ file, harness: h });
  await restored.load();
  const s = restored.state.sessions[session.id];
  const waiting = restored.wait(s, s.tasks[0]);
  restored.resumePending(); restored.resumePending();
  await waiting;
  assert.equal(tracked, 1);
  assert.equal(s.tasks[0].status, 'completed');
  assert.equal(s.tasks[0].deliveryRevision, 1);
  assert.equal(s.tasks[0].meetingDelivery, undefined);
  assert.equal(s.tasks[1].status, 'blocked');
  await restored.saving;
});

test('confirmed failure terminates waiting and permits the next task', async t => {
  const h = new Harness(root, { pollMs: 1 });
  h.create = async () => 'h';
  let requestId;
  h.rpc = async (method, args) => {
    if (method === 'prompt') { requestId = args.request.requestId; return {}; }
    if (method === 'list') return { items: [{ sessionId: 'h', projections: { asOfSeq: 4 } }] };
    return { records: history(requestId, 'error').map(event => ({ event })), hasMore: false };
  };
  const { c, session } = await fixture(t, h);
  const one = await c.enqueue(session, 'first', '1');
  await c.wait(session, one);
  assert.equal(one.status, 'failed');
  const two = await c.enqueue(session, 'second', '2');
  await c.wait(session, two);
  assert.equal(two.status, 'failed');
});
