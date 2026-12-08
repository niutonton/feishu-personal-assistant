// Opt-in real service test: synthetic speech only; no microphone and no Feishu writes.
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Doubao, WebSocket } from './src/doubao.mjs';
import assert from 'node:assert/strict';
const { apiKey } = JSON.parse(await readFile(new URL('../work/voice-provider.local.json', import.meta.url)));
const base = 'http://127.0.0.1:3084';
const initial = await fetch(`${base}/api/state`);
const cookie = initial.headers.getSetCookie().map(x => x.split(';')[0]).join('; ');
let state = await initial.json();
const report = { checkedAt: new Date().toISOString(), sessionId: state.id, syntheticAudio: true };
async function api(path, body) {
  const r = await fetch(`${base}/api/${path}`, { headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  assert.ok(r.ok, `${path} HTTP ${r.status}`); return r.json();
}
await api('text', { sessionId: state.id, requestId: 'smoke-text-1', text: '我的测试口令是青竹。请只回复已记住。' });
for (let i = 0; i < 50; i++) {
  state = await api('state');
  if (state.tasks[0]?.status === 'completed') break;
  if (state.tasks[0]?.status === 'unknown') throw new Error(state.tasks[0].result);
  await delay(500);
}
assert.equal(state.tasks[0]?.status, 'completed'); report.textTask = 'completed';
console.log('Text task completed; synthesizing test speech.');
const speech = await new Promise((resolve, reject) => {
  const voice = new Doubao({ apiKey }); const chunks = [];
  const timer = setTimeout(() => { voice.close(); reject(new Error('合成超时')); }, 20000);
  voice.on('failure', message => { clearTimeout(timer); voice.close(); reject(new Error(message)); });
  voice.on('event', e => {
    if (e.type === 'session.created') {
      voice.send({ type: 'input_audio_mute.commit' });
      voice.send({ type: 'speech_text_buffer.commit', text: '请让后台根据语音架构草案分析一个风险，并且重复我刚才说的测试口令。' });
    }
    if (e.type === 'response.output_audio.delta') chunks.push(Buffer.from(e.audio ?? e.delta, 'base64'));
    if (e.type === 'response.output_audio.done') { clearTimeout(timer); voice.close(); resolve(Buffer.concat(chunks)); }
  });
});
assert.ok(speech.length > 24000);
// Confirm float32 format, then convert 24k float32 output to 16k PCM16 input.
const count = speech.length / 4, samples = Buffer.alloc(Math.floor(count * 2 / 3) * 2);
for (let i = 0; i < samples.length / 2; i++) {
  const at = i * 1.5, n = Math.floor(at), frac = at - n;
  const a = speech.readFloatLE(n * 4), b = speech.readFloatLE(Math.min(n + 1, count - 1) * 4);
  assert.ok(Number.isFinite(a) && Math.abs(a) <= 1, 'downstream PCM is bounded float32');
  samples.writeInt16LE(Math.round(Math.max(-1, Math.min(1, a + (b - a) * frac)) * 32767), i * 2);
}
report.inputSeconds = samples.length / 32000; report.outputFormat = 'float32le/24000';
const client = new WebSocket(`${base.replace('http', 'ws')}/voice`, { headers: { Cookie: cookie, Origin: base } });
let ready = false, audioBytes = 0, answer = '', input = '', failure, speechEnd = 0, firstAudio = 0;
client.on('message', raw => {
  const e = JSON.parse(raw);
  if (e.type === 'ready') ready = true;
  if (e.type === 'failure') failure = e.message;
  if (e.type === 'audio') { audioBytes += Buffer.from(e.audio, 'base64').length; firstAudio ||= performance.now(); }
  if (e.type === 'output') {
    answer = e.text;
    if (e.responseId?.startsWith('ack:')) report.acknowledgement = e.text;
  }
  if (e.type === 'ack.timing') report.ackTiming = e;
  if (e.type === 'input') input = e.text;
});
client.on('error', e => { failure = e.message; });
let clock;
try {
  for (let i = 0; i < 50 && !ready && !failure; i++) await delay(200);
  assert.ok(ready, failure ?? 'voice not ready');
  let offset = -640 * 20;
  clock = setInterval(() => {
    const frame = Buffer.alloc(640);
    if (offset >= 0 && offset < samples.length) samples.copy(frame, 0, offset, Math.min(offset + 640, samples.length));
    offset += 640;
    if (client.readyState === WebSocket.OPEN) client.send(frame);
    if (offset >= samples.length && !speechEnd) speechEnd = performance.now();
  }, 20);
  console.log(`Streaming ${report.inputSeconds.toFixed(1)} seconds of synthetic speech in real time.`);
  const deadline = Date.now() + 65000;
  while (Date.now() < deadline) {
    if (failure) throw new Error(failure);
    state = await api('state');
    const delegated = state.tasks.find(t => t.key.startsWith('fc:'));
    if (delegated?.status === 'completed' && answer.includes('青竹') && audioBytes > 24000) {
      report.delegatedTask = 'completed'; report.contextPreserved = true; break;
    }
    await delay(700);
  }
  Object.assign(report, { inputTranscript: input, generatedReply: answer, audioBytes,
    firstAudioAfterInputEndMs: firstAudio && speechEnd ? Math.round(firstAudio - speechEnd) : null,
    tasks: state.tasks.map(t => ({ source: t.key.startsWith('fc:') ? 'voice' : 'text', status: t.status })),
    passed: report.delegatedTask === 'completed' && report.contextPreserved });
  await writeFile(new URL('../work/live-voice-smoke.json', import.meta.url), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
  assert.ok(report.passed, 'voice delegation and context roundtrip');
} finally {
  clearInterval(clock);
  if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: 'close' }));
  client.close();
}
