import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  opusToPcm,
  pcmDurationMs,
  pcmToOpus,
  readBoundedStream,
  readTtsPcm,
} from '../src/audio.mjs';

test('reads bounded streams and rejects oversized input', async () => {
  assert.deepEqual(await readBoundedStream(Readable.from([Buffer.from('ab'), Buffer.from('cd')]), 4), Buffer.from('abcd'));
  await assert.rejects(
    readBoundedStream(Readable.from([Buffer.from('abc')]), 2),
    /AUDIO_TOO_LARGE/,
  );
});

test('collects PCM from a streamed TTS response', async () => {
  const response = new Response([
    `${JSON.stringify({ code: 0, data: Buffer.from([1, 2]).toString('base64') })}\n`,
    `${JSON.stringify({ code: 0, data: Buffer.from([3, 4]).toString('base64') })}\n`,
    `${JSON.stringify({ code: 0, data: null, sentence: { text: 'done' } })}\n`,
    JSON.stringify({ code: 20000000 }),
  ].join(''));
  assert.deepEqual(await readTtsPcm(response), Buffer.from([1, 2, 3, 4]));
});

test('round trips PCM through the bundled Opus encoder', async () => {
  const pcm = Buffer.alloc(24000 * 2);
  const opus = await pcmToOpus(pcm);
  assert.ok(opus.length > 0);
  const decoded = await opusToPcm(opus, 100000);
  assert.ok(decoded.length >= 30000);
  assert.equal(pcmDurationMs(pcm), 1000);
});
