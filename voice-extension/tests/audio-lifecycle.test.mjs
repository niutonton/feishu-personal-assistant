import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserAudio } from '../public/audio.mjs';

test('ending while microphone permission is pending releases the late stream', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let resolve, stopped = 0;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: () => new Promise(r => { resolve = r; }) } } });
  try {
    const audio = new BrowserAudio({ onTranscript() {}, onEnded() {} });
    const pending = audio.connect({});
    await audio.close();
    resolve({ getTracks: () => [{ stop() { stopped++; } }] });
    await assert.rejects(pending, /AUDIO_CONNECT_CANCELLED/);
    assert.equal(stopped, 1);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
    else delete globalThis.navigator;
  }
});

test('speaker echo is ignored but a different request and explicit stop remain actionable', async () => {
  const { isPlaybackEcho } = await import('../public/audio.mjs');
  assert.equal(isPlaybackEcho('你好，我在呢。', '你好，我在呢。有什么需要我帮忙的？'), true);
  assert.equal(isPlaybackEcho('读取文件', '你好，我在呢。'), false);
  assert.equal(isPlaybackEcho('别说了', '你可以说别说了'), false);
});

test('playback protection spans synthesis and drains even when playback fails', async () => {
  const audio = new BrowserAudio({});
  let release;
  audio.play = () => new Promise((resolve, reject) => { release = reject; });
  const playing = audio.speak('你好', {});
  assert.equal(audio.outputActive, true);
  release(new Error('network'));
  await assert.rejects(playing, /network/);
  assert.equal(audio.outputActive, false);
  assert.ok(audio.echoUntil > Date.now());
});

test('streamed speech echo filtering retains earlier sentences and expires them', async () => {
  const { isPlaybackEcho } = await import('../public/audio.mjs');
  const audio = new BrowserAudio({});
  audio.play = async () => {};
  await audio.speak('第一句话。', {});
  await audio.speak('第二句话。', {});
  assert.equal(isPlaybackEcho('第一句话。第二句话。', audio.recentSpeechText()), true);
  assert.equal(audio.recentSpeechText(Date.now() + 11000), '');
});
