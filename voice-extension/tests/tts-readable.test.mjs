import test from 'node:test';
import assert from 'node:assert/strict';
import { SpeechStream } from '../src/speech-stream.mjs';
import { BrowserAudio } from '../public/audio.mjs';

test('emoji-only chunks stay visible but do not enter speech, independent of token boundaries', () => {
  const text = '你好！ 👋\n\n---\n我是你的助手。\n- 可以读写文件。\n谢谢！';
  for (const size of [1, 2, 7, text.length]) {
    const stream = new SpeechStream({ firstChars: 32 });
    stream.start('case');
    for (let i = 0; i < text.length; i += size) stream.push(text.slice(i, i + size));
    stream.push('', true);
    assert.equal(stream.read(0).text.text, text);
    assert.deepEqual(stream.items.map(item => item.text), ['你好！', '我是你的助手。', '可以读写文件。', '谢谢！']);
    assert.deepEqual(stream.items.map(item => item.seq), [1, 2, 3, 4]);
  }
});

test('symbols do not consume first phrase budget; numbers and multilingual text remain speakable', () => {
  const stream = new SpeechStream({ firstChars: 4 });
  stream.start('case'); stream.push('👋\n***\n中文四字继续。123。\nHello!\nこんにちは。', true);
  assert.equal(stream.items[0].text, '中文四字');
  assert.ok(stream.items.some(item => item.text === '123。'));
  assert.ok(stream.items.some(item => item.text === 'Hello!'));
  assert.ok(stream.items.some(item => item.text === 'こんにちは。'));
});

test('player skips unreadable errors and symbols but still plays following PCM and reports real failures', async () => {
  const original = globalThis.fetch;
  const calls = [];
  let played = 0;
  const context = {
    state: 'running', currentTime: 0, destination: {},
    createBuffer(_, n, rate) { return { duration: n / rate, getChannelData: () => new Float32Array(n) }; },
    createBufferSource() { return { connect() {}, disconnect() {}, stop() { this.onended?.(); },
      start() { played++; queueMicrotask(() => this.onended?.()); } }; },
    async close() { this.state = 'closed'; },
  };
  const audio = new BrowserAudio({ context });
  audio.bindSession('test');
  const options = { signal: new AbortController().signal, enqueue: true };
  try {
    globalThis.fetch = async (_url, init) => {
      const { text } = JSON.parse(init.body); calls.push(text);
      if (text === 'provider-normalized-empty') return new Response(JSON.stringify({ code: 45002001, message: 'No readable text!' }));
      if (text === 'real-failure') return new Response(JSON.stringify({ code: 55000000, message: 'Provider unavailable' }));
      return new Response(JSON.stringify({ code: 0, data: 'AAAAAA==' }) + '\n' + JSON.stringify({ code: 20000000 }));
    };
    await audio.speak(' 👋\n', options);
    assert.equal(calls.length, 0);
    await (await audio.speak('provider-normalized-empty', options)).finished;
    await (await audio.speak('下一句继续播报', options)).finished;
    assert.equal(played, 1);
    assert.equal(audio.outputActive, false);
    await assert.rejects(audio.speak('real-failure', options), error =>
      error.message === 'TTS_PROVIDER_ERROR' && error.providerCode === 55000000);
  } finally { await audio.close(); globalThis.fetch = original; }
});
