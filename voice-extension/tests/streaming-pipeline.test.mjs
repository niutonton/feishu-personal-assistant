import test from 'node:test';
import assert from 'node:assert/strict';
import { SpeechStream } from '../src/speech-stream.mjs';
import { BrowserAudio } from '../public/audio.mjs';
import { createNativeVoiceSession } from '../public/native-session.mjs';

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};
async function until(check) {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Condition timed out');
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

test('text is available before a phrase; comma and time budget release early speech', () => {
  let now = 0;
  const s = new SpeechStream({ firstChars: 32, now: () => now });
  s.start('a'); s.push('你好');
  assert.equal(s.read(0).text.text, '你好');
  assert.equal(s.items.length, 0);
  s.push('我们今天聊一个话题，后面的部分');
  assert.equal(s.items[0].text, '你好我们今天聊一个话题，');
  s.push('还在继续生成');
  now = 401;
  assert.equal(s.read(1).replies[0].text, '后面的部分还在继续生成');
  assert.equal(s.read(2).text.done, false);
  assert.deepEqual(s.read(2).replies, []);
});

test('first phrase is bounded and preserves emoji; reasoning never enters subtitles', () => {
  const s = new SpeechStream({ firstChars: 32 });
  s.start('a');
  s.frame({ type: 'chunk', attemptId: 'a', chunk: { type: 'reasoning-delta', text: 'secret' } });
  s.push('中'.repeat(31) + '😀' + '文'.repeat(10));
  assert.equal(s.items[0].text, '中'.repeat(31));
  assert.ok(s.pending.startsWith('😀'));
  assert.equal(s.read(0).text.text.includes('secret'), false);
  s.interrupt();
  s.push('must be ignored');
  assert.deepEqual(s.read(0).replies, []);
  assert.equal(s.read(0).text.revision, 1);
});

function fakeContext() {
  const sources = [];
  return {
    state: 'running', currentTime: 0, destination: {}, sources,
    createBuffer(_, samples, rate) {
      return { duration: samples / rate, getChannelData: () => new Float32Array(samples) };
    },
    createBufferSource() {
      const source = {
        connect() {}, disconnect() {},
        start(at) { this.at = at; sources.push(this); },
        stop() { if (!this.stopped) { this.stopped = true; this.onended?.(); } },
      };
      return source;
    },
    async close() { this.state = 'closed'; },
  };
}
const line = value => new TextEncoder().encode(JSON.stringify(value) + '\n');

test('PCM plays before provider EOF, handles split JSON/odd bytes, and synthesis returns before playback ends', async () => {
  const original = globalThis.fetch;
  let stream;
  globalThis.fetch = async () => new Response(new ReadableStream({ start(value) { stream = value; } }));
  const context = fakeContext(), audio = new BrowserAudio({ context });
  audio.bindSession('test');
  let firstAudio = false, complete = false;
  try {
    const speech = audio.speak('流式测试', { signal: new AbortController().signal, enqueue: true, onFirstAudio() { firstAudio = true; } });
    await until(() => stream);
    const first = line({ code: 0, data: Buffer.from([0, 1, 2]).toString('base64') });
    stream.enqueue(first.slice(0, 9));
    stream.enqueue(first.slice(9));
    await until(() => firstAudio);
    assert.equal(context.sources.length, 1, 'audio starts while HTTP stream is still open');
    stream.enqueue(line({ code: 0, data: Buffer.from([3]).toString('base64') }));
    stream.enqueue(line({ code: 20000000 }));
    stream.close();
    const result = await speech;
    result.finished.then(() => { complete = true; });
    assert.equal(complete, false);
    assert.equal(audio.outputActive, true);
    assert.equal(context.sources.length, 2);
    assert.ok(context.sources[1].at >= context.sources[0].at + context.sources[0].buffer.duration);
    context.sources.forEach(source => source.stop());
    await result.finished;
    assert.equal(audio.outputActive, false);
  } finally { await audio.close(); globalThis.fetch = original; }
});

test('PCM buffering is bounded and interruption stops pending audio without resuming it', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    Buffer.concat([line({ code: 0, data: Buffer.alloc(240000).toString('base64') }), line({ code: 20000000 })]),
  );
  const context = fakeContext(), audio = new BrowserAudio({ context });
  try {
    const speech = audio.speak('长音频', { signal: new AbortController().signal, enqueue: true });
    await until(() => context.sources.length >= 20);
    assert.ok(context.sources.length <= 21);
    audio.stopPlayback({ remote: false });
    await assert.rejects(speech, { name: 'AbortError' });
    const count = context.sources.length;
    context.currentTime = 20;
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(context.sources.length, count);
    assert.ok(context.sources.every(source => source.stopped));
  } finally { await audio.close(); globalThis.fetch = original; }
});

test('provider truncation is reported, not treated as successful speech', async () => {
  const original = globalThis.fetch;
  const context = fakeContext(), audio = new BrowserAudio({ context });
  try {
    for (const [chunks, message] of [
      [[{ code: 0, data: 'AAAAAA==' }], /TTS_INCOMPLETE/],
      [[{ code: 0, data: 'AA==' }, { code: 20000000 }], /TTS_TRUNCATED_PCM/],
    ]) {
      globalThis.fetch = async () => new Response(Buffer.concat(chunks.map(line)));
      await assert.rejects(audio.speak('测试', { signal: new AbortController().signal }), message);
    }
  } finally { await audio.close(); globalThis.fetch = original; }
});

test('text polling continues during synthesis; next phrase synthesizes before previous playback finishes', async () => {
  const firstSynthesis = deferred(), playback = deferred(), secondStarted = deferred();
  const snapshots = [], spoken = [];
  let polls = 0, finished = false;
  const client = await createNativeVoiceSession({
    pollMs: 5, onState() {}, onText(value) { snapshots.push(value.text); }, onError(error) { throw error; },
    audio: { bindSession() {}, async connect() { return {
      stopPlayback() { playback.resolve(); }, async close() {},
      async speak(text, options) {
        spoken.push(text);
        assert.equal(options.enqueue, true);
        if (spoken.length === 1) await firstSynthesis.promise;
        else { assert.equal(finished, false); secondStarted.resolve(); }
        return { finished: playback.promise };
      },
    }; } },
    async fetcher(path) {
      if (path.includes('/replies')) {
        polls++;
        return Response.json({
          replies: polls <= 2 ? [{ seq: polls, text: `句子${polls}` }] : [],
          text: { attemptId: 'a', text: polls === 1 ? '第一' : '第一段完整正文', done: false, revision: 0 },
          running: true,
        });
      }
      return Response.json({ voiceSessionId: 'test' });
    },
  });
  try {
    await until(() => snapshots.includes('第一段完整正文'));
    assert.deepEqual(spoken, ['句子1']);
    firstSynthesis.resolve();
    await secondStarted.promise;
    assert.deepEqual(spoken, ['句子1', '句子2']);
    finished = true; playback.resolve();
  } finally { firstSynthesis.resolve(); playback.resolve(); await client.close(); }
});

test('interruption discards queued speech while allowing a new response and never cancels the task', async () => {
  const gate = deferred(), spoken = [], commands = [];
  let offered = false, newReply = false;
  const client = await createNativeVoiceSession({
    pollMs: 5, onState() {}, onError(error) { throw error; },
    audio: { bindSession() {}, async connect() { return {
      stopPlayback() { gate.resolve(); }, async close() {},
      async speak(text, { signal }) { spoken.push(text); if (text === '旧一') { await gate.promise; signal.throwIfAborted(); } },
    }; } },
    async fetcher(path, init) {
      if (path.includes('/command')) commands.push(JSON.parse(init.body));
      if (path.includes('/replies')) {
        const replies = newReply ? [{ seq: 3, text: '新回复' }] : offered ? [] : [{ seq: 1, text: '旧一' }, { seq: 2, text: '旧二' }];
        offered = true; newReply = false;
        return Response.json({ replies });
      }
      return Response.json({ voiceSessionId: 'test', generation: 1 });
    },
  });
  try {
    await until(() => spoken.length);
    await client.conversation.accept({ id: 'new', text: '新问题', final: true });
    newReply = true;
    await until(() => spoken.includes('新回复'));
    assert.deepEqual(spoken, ['旧一', '新回复']);
    assert.deepEqual(commands.map(value => value.action), ['input']);
  } finally { gate.resolve(); await client.close(); }
});
