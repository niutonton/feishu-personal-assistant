// Explicit live acceptance: sends the native transcript and result to the
// current authorized Feishu chat. No messages are sent without --live.
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { signCallToken } from '../feishu-extension/src/call-token.mjs';
import { Harness } from '../live-voice/src/harness.mjs';
import { Doubao, WebSocket } from '../live-voice/src/doubao.mjs';
if (!process.argv.includes('--live')) throw new Error('Requires --live (syncs to current Feishu chat)');
const root = new URL('../', import.meta.url), base = 'http://127.0.0.1:3083';
const config = JSON.parse(await readFile(new URL('work/voice-gateway.local.json', root)));
const bot = JSON.parse(await readFile(new URL('work/feishu-bot-state.local.json', root)));
const entries = Object.entries(bot.chats);
assert.equal(entries.length, 1, 'Select a chat explicitly if more than one exists');
const [chatId, { sessionId }] = entries[0];
const credentials = JSON.parse(await readFile(new URL('work/feishu-bot.local.json', root)));
const patch = await readFile(new URL('feishu-extension/config/feishu.patch.yml', root), 'utf8');
const openId = credentials.allowedOpenIds?.[0] ?? /allowedOpenIds:\s*\n\s*-\s*(ou_\w+)/.exec(patch)?.[1];
assert.ok(openId, 'Authorized user missing');
const claims = { type: 'invite', chatId, sessionId, openId, exp: Date.now() + 600000 };
const invite = signCallToken(config.signingSecret, claims);
const init = await fetch(`${base}/call?token=${invite}`, { redirect: 'manual' });
assert.equal(init.status, 303);
const cookie = init.headers.getSetCookie().map(x => x.split(';')[0]).join('; ');
const api = async () => {
  const r = await fetch(`${base}/api/state`, { headers: { Cookie: cookie } });
  assert.ok(r.ok); return r.json();
};
const h = new Harness(root), code = `青竹${Math.floor(Math.random() * 900 + 100)}`;
await h.run(sessionId, randomUUID(), `这是正式通话集成验收。待会搜索的关键词准确拼写是“AD1010”，没有空格或连字符。请记住本次口令“${code}”，只回复记住，不调用工具。`);
console.log('Text context stored; synthesizing read-only query.');
const { apiKey } = JSON.parse(await readFile(new URL('work/voice-provider.local.json', root)));
const speech = await new Promise((resolve, reject) => {
  const voice = new Doubao({ apiKey }), chunks = [];
  const timer = setTimeout(() => { voice.close(); reject(new Error('speech timeout')); }, 30000);
  voice.on('failure', message => { clearTimeout(timer); voice.close(); reject(new Error(message)); });
  voice.on('event', e => {
    if (e.type === 'session.created') {
      voice.send({ type: 'input_audio_mute.commit' });
      voice.send({ type: 'speech_text_buffer.commit', text: '请让后台真实搜索AD一零一零相关的飞书文档，给出来源链接，最后重复我刚才文字告诉你的口令。' });
    }
    if (e.type === 'response.output_audio.delta') chunks.push(Buffer.from(e.audio ?? e.delta, 'base64'));
    if (e.type === 'response.output_audio.done') { clearTimeout(timer); voice.close(); resolve(Buffer.concat(chunks)); }
  });
});
const samples = Buffer.alloc(Math.floor(speech.length / 4 * 2 / 3) * 2);
for (let i = 0; i < samples.length / 2; i++) {
  const at = i * 1.5, n = Math.floor(at), frac = at - n;
  const a = speech.readFloatLE(n * 4), b = speech.readFloatLE(Math.min(n + 1, speech.length / 4 - 1) * 4);
  samples.writeInt16LE(Math.round(Math.max(-1, Math.min(1, a + (b - a) * frac)) * 32767), i * 2);
}
const before = new Set((await api()).tasks.map(t => t.id));
const ws = new WebSocket('ws://127.0.0.1:3083/voice', { headers: { Cookie: cookie, Origin: base } });
const report = { at: new Date().toISOString(), sessionId, syntheticAudio: true, endpoint: '/call' };
let ready, failure, task, stopped = false, audioBytes = 0, answer = '', clock;
ws.on('error', e => { failure = e.message; });
ws.on('message', raw => {
  const e = JSON.parse(raw);
  if (e.type === 'ready') ready = true;
  if (e.type === 'failure') failure = e.message;
  if (e.type === 'input') report.transcript = e.text;
  if (e.type === 'output' && !e.responseId?.startsWith('ack:')) answer = e.text;
  if (e.type === 'state') {
    task = e.state.tasks.find(t => !before.has(t.id));
    if (task?.status === 'running' && !stopped) {
      stopped = true; ws.send(JSON.stringify({ type: 'stop' }));
    }
  }
  if (e.type === 'audio' && task && !['queued', 'running'].includes(task.status)) audioBytes += Buffer.from(e.audio, 'base64').length;
});
try {
  for (let i = 0; i < 80 && !ready && !failure; i++) await delay(200);
  assert.ok(ready, failure ?? 'native not ready');
  let offset = -640 * 15;
  clock = setInterval(() => {
    const frame = Buffer.alloc(640);
    if (offset >= 0 && offset < samples.length) samples.copy(frame, 0, offset, Math.min(offset + 640, samples.length));
    offset += 640;
    if (ws.readyState === WebSocket.OPEN) ws.send(frame);
  }, 20);
  console.log('Formal gateway streaming; stopping playback during backend execution.');
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    if (failure) throw new Error(failure);
    if (task && !['queued', 'running'].includes(task.status) && audioBytes > 24000) break;
    await delay(500);
  }
  clearInterval(clock);
  ws.send(JSON.stringify({ type: 'close' })); ws.close();
  console.log(JSON.stringify({ status: task?.status, stopped, audioBytes, answer, tools: task?.tools }));
  assert.equal(task?.status, 'completed', task?.result);
  assert.ok(stopped && audioBytes > 24000, 'stop does not discard tool return');
  const followup = await h.run(sessionId, randomUUID(), '刚才语音后台查询的结果是什么？复述刚才口令并给出一条刚才结果中的原始来源链接。这次只读取共享历史，不重新搜索、不调用工具。');
  const stored = JSON.parse(await readFile(new URL('work/feishu-native/state.json', root))).sessions[sessionId];
  const shared = await api();
  Object.assign(report, {
    stoppedDuringTask: stopped, status: task.status, tools: task.tools, evidence: task.evidence,
    audioBytes, generatedReply: answer,
    textToVoice: task.result.includes(code),
    voiceToText: followup.text.includes(code) && /https:\/\/.*\/(docx|wiki)\//.test(followup.text),
    followupTools: followup.tools,
    syncedTask: stored.delivered.includes(`task:${task.id}`),
    syncedTranscript: stored.records.some(r => r.role === 'user' && stored.delivered.includes(r.key)),
    sharedSession: shared.id === sessionId,
  });
  await writeFile(new URL('work/native-product-smoke.json', root), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
  assert.ok(report.textToVoice && report.voiceToText && report.syncedTask && report.syncedTranscript && report.sharedSession);
} finally { clearInterval(clock); ws.close(); }
