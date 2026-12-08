import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { PlaybackQueue } from '../public/playback-queue.mjs';
import { speakAcknowledgement } from '../src/acknowledgement.mjs';

test('60-second provider burst drains fully with <=600ms in the worklet', async () => {
  let Processor, queue; const events = [];
  const sandbox = {
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage: event => { events.push(event); if (event.type === 'progress') queue.progress(event); } }; } },
    sampleRate: 48000, currentTime: 0, Float32Array, Int16Array,
    registerProcessor: (_, cls) => { Processor = cls; },
  };
  vm.runInNewContext(await readFile(new URL('../public/audio-worklet.js', import.meta.url), 'utf8'), sandbox);
  const processor = new Processor();
  queue = new PlaybackQueue({ postMessage: data => processor.port.onmessage({ data }) });
  const total = 60 * 24000;
  for (let i = 0; i < 60; i++) queue.enqueue(new Float32Array(24000).fill(.1).buffer);
  queue.done();
  let maxBuffered = processor.size;
  for (let i = 0; i < 23000; i++) {
    processor.process([[]], [[new Float32Array(128)]]);
    maxBuffered = Math.max(maxBuffered, processor.size);
  }
  assert.equal(processor.played, total);
  assert.equal(queue.pendingSamples, 0);
  assert.equal(processor.underruns, 0);
  assert.ok(maxBuffered <= 14400);
  assert.ok(!events.some(x => x.type === 'overflow'));
});
test('interrupt clears both queues and ignores stale progress from the preceding generation', () => {
  const sent = [];
  const queue = new PlaybackQueue({ postMessage: e => sent.push(e) });
  queue.enqueue(new Float32Array(24000 * 30).buffer);
  queue.clear();
  const count = sent.length;
  queue.progress({ epoch: 0, consumed: 14400 });
  assert.equal(sent.length, count); assert.equal(queue.pendingSamples, 0);
  queue.enqueue(new Float32Array(4800).buffer);
  assert.equal(sent.at(-1).epoch, 1);
});
test('extremely long output invokes speech-only cancellation and empties queues', () => {
  let limits = 0;
  const queue = new PlaybackQueue({ postMessage() {} }, { maxSeconds: 1, onLimit: () => limits++ });
  assert.equal(queue.enqueue(new Float32Array(48000).buffer), false);
  assert.equal(limits, 1); assert.equal(queue.pendingSamples, 0);
});
test('native acknowledgement uses model text, streams PCM conversion and preserves the tool conversation', async () => {
  let spoken, output, done = false;
  const audio = { speak: async text => {
    spoken = text;
    const pcm = Buffer.alloc(4); pcm.writeInt16LE(16384); pcm.writeInt16LE(-16384, 2);
    return new Response(`${JSON.stringify({ code: 0, data: pcm.toString('base64') })}\n${JSON.stringify({ code: 20000000 })}\n`);
  } };
  const result = await speakAcknowledgement(audio, '我先核对一下架构风险。', {
    onAudio: buffer => { output = buffer; }, onDone: () => { done = true; },
  });
  assert.equal(spoken, '我先核对一下架构风险。');
  assert.equal(output.readFloatLE(0), .5); assert.equal(output.readFloatLE(4), -.5);
  assert.equal(result.status, 'audio'); assert.equal(done, true);
});
