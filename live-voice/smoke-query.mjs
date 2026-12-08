// Opt-in real-provider verification. Uses synthetic speech and read-only Lark queries.
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { Doubao, WebSocket } from './src/doubao.mjs';
const base = 'http://127.0.0.1:3084';
const { apiKey } = JSON.parse(await readFile(new URL('../work/voice-provider.local.json', import.meta.url)));
const init = await fetch(`${base}/api/state`);
const cookie = init.headers.getSetCookie().map(x => x.split(';')[0]).join('; ');
let state = await init.json();
const api = async (path, body) => {
  const r = await fetch(`${base}/api/${path}`, { headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  assert.ok(r.ok); return r.json();
};
const report = { checkedAt: new Date().toISOString(), sessionId: state.id, syntheticAudio: true };
await api('text', { sessionId: state.id, requestId: 'query-context',
  text: '待会我要搜索的关键词写作 AD1010。我的测试口令是青竹，现在只回复记住，不要查。' });
for (let i = 0; i < 60; i++) {
  state = await api('state');
  if (state.tasks[0]?.status === 'completed') break;
  await delay(500);
}
assert.equal(state.tasks[0]?.status, 'completed');
const speech = await new Promise((resolve, reject) => {
  const v = new Doubao({ apiKey }), chunks = [];
  const timer = setTimeout(() => { v.close(); reject(new Error('合成超时')); }, 25000);
  v.on('failure', message => { clearTimeout(timer); v.close(); reject(new Error(message)); });
  v.on('event', e => {
    if (e.type === 'session.created') {
      v.send({ type: 'input_audio_mute.commit' });
      v.send({ type: 'speech_text_buffer.commit', text: '请让后台真实搜索我刚才写的那个关键词相关的飞书文档，给出来源链接。如果失败就告诉我原因，最后重复我的测试口令。' });
    }
    if (e.type === 'response.output_audio.delta') chunks.push(Buffer.from(e.audio ?? e.delta, 'base64'));
    if (e.type === 'response.output_audio.done') { clearTimeout(timer); v.close(); resolve(Buffer.concat(chunks)); }
  });
});
const count = speech.length / 4, samples = Buffer.alloc(Math.floor(count * 2 / 3) * 2);
for (let i = 0; i < samples.length / 2; i++) {
  const at = i * 1.5, n = Math.floor(at), frac = at - n;
  const a = speech.readFloatLE(n * 4), b = speech.readFloatLE(Math.min(n + 1, count - 1) * 4);
  samples.writeInt16LE(Math.round(Math.max(-1, Math.min(1, a + (b - a) * frac)) * 32767), i * 2);
}
const client = new WebSocket('ws://127.0.0.1:3084/voice', { headers: { Cookie: cookie, Origin: base } });
let ready = false, failure, answer = '', resultAudioBytes = 0, stopped = false, clock, result;
client.on('error', e => { failure = e.message; });
client.on('message', raw => {
  const e = JSON.parse(raw);
  if (e.type === 'ready') ready = true;
  if (e.type === 'failure') failure = e.message;
  if (e.type === 'input') report.transcript = e.text;
  if (e.type === 'ack.timing') report.ack = e;
  if (e.type === 'output' && !e.responseId?.startsWith('ack:')) answer = e.text;
  if (e.type === 'state') {
    const task = e.state.tasks.find(t => t.key.startsWith('fc:'));
    if (task?.status === 'running' && !stopped) {
      stopped = true; client.send(JSON.stringify({ type: 'stop' }));
    }
    if (task && !['running', 'queued'].includes(task.status)) result = task;
  }
  if (e.type === 'audio' && result && !e.responseId?.startsWith('ack:'))
    resultAudioBytes += Buffer.from(e.audio, 'base64').length;
});
try {
  for (let i = 0; i < 60 && !ready && !failure; i++) await delay(200);
  assert.ok(ready, failure ?? 'not ready');
  let offset = -640 * 20;
  clock = setInterval(() => {
    const frame = Buffer.alloc(640);
    if (offset >= 0 && offset < samples.length) samples.copy(frame, 0, offset, Math.min(offset + 640, samples.length));
    offset += 640;
    if (client.readyState === WebSocket.OPEN) client.send(frame);
  }, 20);
  console.log(`Streaming ${(samples.length / 32000).toFixed(1)}s; will stop playback while the query is running.`);
  const deadline = Date.now() + 100000;
  while (Date.now() < deadline) {
    if (failure) throw new Error(failure);
    if (result && resultAudioBytes > 24000 && /青竹/.test(answer)) break;
    await delay(500);
  }
  Object.assign(report, { stoppedDuringTask: stopped, status: result?.status, evidence: result?.evidence,
    tools: result?.tools, generatedReply: answer, resultAudioBytes,
    sourceQueryPassed: result?.evidence?.some(e => e.action === 'search_documents' && e.status === 'succeeded') ?? false,
    transportPassed: stopped && !!result?.tools?.includes('search_documents') && resultAudioBytes > 24000 && /青竹/.test(answer) });
  if (result?.evidence?.some(e => e.status === 'authorization_required'))
    report.authorizationReported = /授权|登录/.test(answer) && result.status === 'needs_attention';
  await writeFile(new URL('../work/live-query-smoke.json', import.meta.url), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
  assert.ok(report.transportPassed, 'actual tool call, stop without cancellation, context and audio return');
  if (!report.sourceQueryPassed) assert.ok(report.authorizationReported, 'authorization failures must be explicit');
} finally {
  clearInterval(clock);
  if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: 'close' }));
  client.close();
}
