import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { Coordinator } from '../src/coordinator.mjs';

async function fixture(t, run) {
  const dir = await mkdtemp(new URL('../../work/live-test-', import.meta.url));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = pathToFileURL(`${dir}/state.json`);
  const coordinator = new Coordinator({ file, harness: { create: async () => 'harness-test', run } });
  await coordinator.load();
  const browser = await coordinator.browser();
  return { coordinator, browser, session: coordinator.current(browser), file };
}
const until = async condition => {
  const end = Date.now() + 1500;
  while (!condition()) {
    if (Date.now() > end) throw new Error('condition timeout');
    await new Promise(r => setTimeout(r, 5));
  }
};
test('duplicate request IDs dispatch once, and later input stays queued', async t => {
  const releases = [], calls = [];
  const { coordinator: c, session } = await fixture(t, async (_sid, id) => {
    calls.push(id); return new Promise(r => releases.push(r));
  });
  const first = await c.enqueue(session, '一', 'same-key');
  const duplicate = await c.enqueue(session, '一', 'same-key');
  const second = await c.enqueue(session, '二', 'next-key');
  await until(() => releases.length === 1);
  assert.equal(first, duplicate); assert.equal(second.status, 'queued'); assert.equal(calls.length, 1);
  releases[0]('first result');
  await until(() => releases.length === 2);
  assert.equal(first.status, 'completed'); assert.equal(second.status, 'running');
  releases[1]('second result'); await c.wait(session, second);
  assert.equal(calls.length, 2);
});
test('old task results stay in the old session after creating a new context', async t => {
  let resolve;
  const { coordinator: c, session, browser } = await fixture(t, async () => new Promise(r => { resolve = r; }));
  const task = await c.enqueue(session, '旧任务', 'old');
  await until(() => resolve);
  const fresh = await c.newSession(browser);
  resolve('只属于旧会话'); await c.wait(session, task);
  assert.equal(c.current(browser), fresh);
  assert.equal(fresh.tasks.length, 0);
  assert.equal(session.tasks[0].result, '只属于旧会话');
});
test('restart restores browser selection and marks unfinished jobs unknown without replay', async t => {
  const { coordinator: c, session, browser, file } = await fixture(t, async () => 'unused');
  session.tasks.push({ id: 'interrupted', key: 'x', status: 'running', text: '旧任务' });
  await c.save();
  const restored = new Coordinator({ file, harness: { run() { assert.fail('must not replay'); } } });
  await restored.load();
  assert.equal(restored.current(browser).id, session.id);
  assert.equal(restored.current(browser).tasks[0].status, 'unknown');
  await assert.rejects(restored.enqueue(restored.current(browser), '后续任务', 'y'), /未确认/);
});
test('unknown dispatch outcome blocks queued work instead of duplicating or overtaking it', async t => {
  let reject;
  const { coordinator: c, session } = await fixture(t, () => new Promise((_r, j) => { reject = j; }));
  const one = await c.enqueue(session, '一', '1');
  const two = await c.enqueue(session, '二', '2');
  await until(() => reject); reject(new Error('timeout'));
  await c.wait(session, two);
  assert.equal(one.status, 'unknown'); assert.equal(two.status, 'blocked');
});
test('repeated transcript finals deduplicate; generated and playback records remain distinct', async t => {
  const { coordinator: c, session } = await fixture(t, async () => '');
  await c.record(session, 'assistant', '还没听完', 'reply', { generated: true });
  await c.record(session, 'assistant', '还没听完', 'reply', { generated: true });
  await c.record(session, 'playback', '0.4秒', 'playback');
  assert.equal(session.records.length, 2);
  assert.equal(session.records[0].generated, true);
  assert.equal(JSON.parse(c.context(session)).records.length, 1);
});
test('audio worklet uses one clock, resamples capture, drains short tails and clears interrupted output', async () => {
  const messages = []; let Processor;
  const sandbox = {
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage: m => messages.push(m) }; } },
    sampleRate: 48000, currentTime: 0, Float32Array, Int16Array,
    registerProcessor: (_name, cls) => { Processor = cls; },
  };
  vm.runInNewContext(await readFile(new URL('../public/audio-worklet.js', import.meta.url), 'utf8'), sandbox);
  const p = new Processor();
  p.port.onmessage({ data: { type: 'audio', buffer: new Float32Array(2400).fill(.25).buffer } });
  const process = () => {
    const output = new Float32Array(128);
    p.process([[new Float32Array(128).fill(.5)]], [[output]]);
    return output;
  };
  assert.ok(process().every(v => v === 0), 'wait for jitter buffer');
  p.port.onmessage({ data: { type: 'done' } });
  for (let i = 0; i < 40; i++) process();
  assert.equal(p.size, 0, 'sub-threshold last chunk must drain');
  assert.ok(messages.some(m => m.type === 'capture' && m.buffer.byteLength === 640));
  assert.equal(p.underruns, 0, 'finished tail is not an underrun');
  p.port.onmessage({ data: { type: 'audio', buffer: new Float32Array(6000).fill(.5).buffer } });
  process(); p.port.onmessage({ data: { type: 'clear' } });
  assert.equal(p.size, 0);
  for (let i = 0; i < 8; i++) process();
  assert.ok(process().every(v => Math.abs(v) < 1e-8), 'interrupted audio must not reappear');
});
