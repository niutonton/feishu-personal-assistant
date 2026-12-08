import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Harness } from './harness.mjs';
import { Coordinator } from './coordinator.mjs';
import { Doubao, WebSocketServer, WebSocket } from './doubao.mjs';
import { speakAcknowledgement } from './acknowledgement.mjs';
import { DoubaoAudio } from '../../voice-extension/src/doubao.mjs';

const root = new URL('../../', import.meta.url);
const origin = 'http://127.0.0.1:3084';
const {
  apiKey, speaker, ttsResourceId, realtimeModel,
} = JSON.parse(
  await readFile(new URL('work/voice-provider.local.json', root)),
);
const acknowledgementAudio = new DoubaoAudio({ apiKey, speaker, ttsResourceId });
const coordinator = new Coordinator({
  file: new URL('work/live-voice/state.json', root), harness: new Harness(root),
  reference: await readFile(new URL('outputs/原生语音与Harness协作架构草案.md', root), 'utf8'),
});
await coordinator.load();
const bridges = new Map();
const cookieId = req => /(?:^|;\s*)live_lab=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
const safeRequest = req => req.headers.host === '127.0.0.1:3084' &&
  (!req.headers.origin || req.headers.origin === origin) &&
  (!req.headers['sec-fetch-site'] || ['same-origin', 'none'].includes(req.headers['sec-fetch-site']));
const json = (res, status, value) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
};
async function body(req) {
  let raw = '';
  for await (const b of req) { raw += b; if (raw.length > 32000) throw new Error('请求过大'); }
  return JSON.parse(raw || '{}');
}
const assets = new Map([
  ['/', ['index.html', 'text/html']], ['/app.mjs', ['app.mjs', 'text/javascript']],
  ['/audio-worklet.js', ['audio-worklet.js', 'text/javascript']], ['/style.css', ['style.css', 'text/css']],
  ['/playback-queue.mjs', ['playback-queue.mjs', 'text/javascript']],
]);
const server = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self' ws://127.0.0.1:3084; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  if (!safeRequest(req)) return json(res, 403, { error: '只允许本机同源访问' });
  try {
    const path = new URL(req.url, origin).pathname;
    if (req.method === 'GET' && assets.has(path)) {
      const [file, type] = assets.get(path);
      res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
      return res.end(await readFile(new URL(`../public/${file}`, import.meta.url)));
    }
    if (path === '/api/state' && req.method === 'GET') {
      const id = await coordinator.browser(cookieId(req));
      res.setHeader('Set-Cookie', `live_lab=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`);
      return json(res, 200, coordinator.view(coordinator.current(id)));
    }
    const id = cookieId(req);
    const session = coordinator.current(id);
    if (!session) return json(res, 401, { error: '请刷新页面初始化会话' });
    if (req.method !== 'POST' || req.headers.origin !== origin) return json(res, 403, { error: '请求来源不匹配' });
    const value = await body(req);
    if (path === '/api/new') {
      bridges.get(id)?.close();
      return json(res, 200, coordinator.view(await coordinator.newSession(id)));
    }
    if (value.sessionId !== session.id) return json(res, 409, { error: '当前会话已变化，请刷新后重试' });
    if (path === '/api/text') {
      if (typeof value.text !== 'string' || !value.text.trim() || value.text.length > 8000 ||
          typeof value.requestId !== 'string' || value.requestId.length > 100) return json(res, 400, { error: '输入不合法' });
      await coordinator.record(session, 'user', value.text, `text:${value.requestId}`, { source: 'text' });
      const task = await coordinator.enqueue(session, value.text, `text:${value.requestId}`);
      return json(res, 202, { taskId: task.id });
    }
    return json(res, 404, { error: '不存在的接口' });
  } catch (e) { json(res, 400, { error: e.message }); }
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
server.on('upgrade', (req, socket, head) => {
  const id = cookieId(req);
  if (req.url !== '/voice' || !safeRequest(req) || req.headers.origin !== origin || !coordinator.current(id)) {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return;
  }
  wss.handleUpgrade(req, socket, head, client => connect(id, client));
});
function connect(browser, client) {
  bridges.get(browser)?.close();
  const session = coordinator.current(browser);
  const connectionId = randomUUID();
  const voice = new Doubao({
    apiKey, voice: speaker, model: realtimeModel, context: coordinator.context(session),
  });
  let closed = false, currentResponse, asrText = '', inputKey = randomUUID(), saveChain = Promise.resolve();
  let inputCompletedAt = 0, ackAbort = new AbortController(), pendingCalls = 0;
  const replies = new Map(), returned = new Set(), blockedAudio = new Set();
  const valid = () => !closed && bridges.get(browser)?.connectionId === connectionId && coordinator.current(browser)?.id === session.id;
  const send = event => { if (valid() && client.readyState === WebSocket.OPEN) client.send(JSON.stringify(event)); };
  const persist = (...args) => {
    saveChain = saveChain.then(() => coordinator.record(session, ...args)).catch(() => send({ type: 'failure', message: '记录保存失败，请挂断重试' }));
  };
  const close = () => {
    if (closed) return;
    closed = true; clearTimeout(lifetime); ackAbort.abort(); voice.close();
    client.close(1000, '通话已结束');
    if (bridges.get(browser)?.connectionId === connectionId) bridges.delete(browser);
    coordinator.off('change', change);
  };
  const change = sid => {
    if (sid !== session.id || !valid()) return;
    send({ type: 'state', state: coordinator.view(session) });
    // Also sync text-origin tasks into an already running voice conversation.
    const context = coordinator.context(session);
    if (context !== voice.context) { voice.context = context; voice.update(context); }
  };
  const lifetime = setTimeout(close, 30 * 60 * 1000);
  bridges.set(browser, { connectionId, close });
  coordinator.on('change', change);
  voice.on('failure', message => { send({ type: 'failure', message }); close(); });
  voice.on('closed', close);
  voice.on('event', event => {
    if (!valid()) return;
    const type = event.type, text = event.text ?? event.delta ?? event.transcript ?? '';
    if (type === 'session.created') send({ type: 'ready', connectionId });
    if (type === 'conversation.item.input_audio_transcription.started') {
      ackAbort.abort(); ackAbort = new AbortController();
      if (currentResponse) blockedAudio.add(currentResponse);
      asrText = ''; inputKey = event.question_id ?? randomUUID();
      send({ type: 'interrupt' });
    }
    if (type === 'conversation.item.input_audio_transcription.delta') {
      asrText = text; send({ type: 'input', text: asrText });
    }
    if (type === 'conversation.item.input_audio_transcription.completed') {
      inputCompletedAt = performance.now();
      asrText = text || asrText;
      persist('user', asrText, `voice:${connectionId}:${event.question_id ?? inputKey}`, { source: 'voice' });
      send({ type: 'input', text: asrText });
    }
    const rid = event.response_id ?? currentResponse ?? 'response';
    if (type === 'response.output_audio.started') currentResponse = rid;
    if (type === 'response.output_text.delta' || type === 'response.output_text.done') {
      const prior = replies.get(rid) ?? '';
      const next = type.endsWith('.delta') ? prior + text : (text && (!prior || text.startsWith(prior)) ? text : prior);
      replies.set(rid, next);
      send({ type: 'output', text: next, responseId: rid });
      if (type.endsWith('.done')) persist('assistant', next, `reply:${connectionId}:${rid}`, { source: 'voice', generated: true });
    }
    if (type === 'response.done') {
      for (const [id, reply] of replies) persist('assistant', reply, `reply:${connectionId}:${id}`, { source: 'voice', generated: true });
    }
    if (type === 'response.output_audio.delta' && !blockedAudio.has(rid)) {
      if (client.bufferedAmount > 512000) { send({ type: 'failure', message: '播放网络积压，请重新拨号' }); close(); return; }
      send({ type: 'audio', audio: event.audio ?? event.delta, responseId: rid });
    }
    if (type === 'response.output_audio.done') send({ type: 'audio.done', responseId: rid });
    if (type === 'response.function_call_arguments.done') {
      pendingCalls++;
      void handleCalls(event).catch(() => {
        send({ type: 'failure', message: '后台委派失败，请查看任务记录' });
      }).finally(() => { pendingCalls--; });
    }
  });
  async function handleCalls(event) {
    await saveChain;
    const items = (Array.isArray(event.items) ? event.items : [event.items]).filter(Boolean);
    const results = [];
    const completedAt = inputCompletedAt, acknowledgementSignal = ackAbort.signal;
    let acknowledged = false;
    for (const item of items) {
      if (typeof item.call_id !== 'string' || returned.has(item.call_id)) continue;
      returned.add(item.call_id);
      let result;
      try {
        if (item.name !== 'delegate_harness') throw new Error('不支持此工具');
        const args = typeof item.arguments === 'string' ? JSON.parse(item.arguments) : item.arguments;
        if (!acknowledged && valid() && !acknowledgementSignal.aborted) {
          acknowledged = true;
          const ackStart = performance.now();
          const acknowledgement = await speakAcknowledgement(acknowledgementAudio, args.acknowledgement, {
            signal: acknowledgementSignal,
            onText: text => {
              send({ type: 'output', text, responseId: `ack:${item.call_id}` });
              persist('assistant', text, `ack:${connectionId}:${item.call_id}`, { source: 'voice', generated: true, purpose: 'acknowledgement' });
            },
            onAudio: buffer => {
              if (valid() && !acknowledgementSignal.aborted) send({ type: 'audio', responseId: `ack:${item.call_id}`, audio: buffer.toString('base64') });
            },
            onDone: () => { if (valid() && !acknowledgementSignal.aborted) send({ type: 'audio.done', responseId: `ack:${item.call_id}` }); },
          });
          const elapsed = completedAt && acknowledgement.firstAudioMs !== null ? Math.round(ackStart - completedAt + acknowledgement.firstAudioMs) : null;
          console.log(JSON.stringify({ event: 'voice_ack', status: acknowledgement.status, firstAudioAfterTranscriptMs: elapsed, synthesisMs: acknowledgement.firstAudioMs }));
          send({ type: 'ack.timing', status: acknowledgement.status, elapsedMs: elapsed });
        }
        const task = await coordinator.enqueue(session, args.task, `fc:${connectionId}:${item.call_id}`);
        await coordinator.wait(session, task);
        result = { status: task.status, taskId: task.id, result: task.result?.slice(0, 12000) };
      } catch (e) { result = { status: 'failed', error: e.message }; }
      results.push({ call_id: item.call_id, role: 'tool', content: [{ type: 'input_text', text: JSON.stringify(result) }] });
    }
    if (valid() && results.length) voice.send({ type: 'conversation.item.create', items: results });
  }
  let lastAudio = 0;
  client.on('message', (raw, binary) => {
    if (!valid()) return;
    if (binary) {
      // Exactly one 20 ms frame; drop bursts after browser suspension.
      if (raw.length !== 640 || Date.now() - lastAudio < 10) return;
      lastAudio = Date.now(); voice.audio(raw); return;
    }
    try {
      const event = JSON.parse(raw);
      if (event.type === 'stop') {
        ackAbort.abort();
        if (currentResponse) blockedAudio.add(currentResponse);
        // Cancelling a native response while its function call is pending can discard
        // the later tool result. Local playback/ack cancellation is sufficient here.
        if (!pendingCalls) voice.interrupt();
        send({ type: 'interrupt' });
        persist('system', '用户停止语音播报；后台任务继续。', randomUUID());
      } else if (event.type === 'mute') voice.send({ type: event.value ? 'input_audio_mute.commit' : 'input_audio_unmute.commit' });
      else if (event.type === 'close') close();
      else if (event.type === 'playback' && Number.isFinite(event.samples)) {
        persist('playback', `本次连接累计播放约 ${(Math.max(0, event.samples) / 24000).toFixed(1)} 秒音频；不代表完整听完字幕。`,
          `playback:${connectionId}`, { generated: false });
      }
    } catch { send({ type: 'failure', message: '无效通话事件' }); }
  });
  client.on('close', close); client.on('error', close);
}
server.listen(3084, '127.0.0.1', () => {
  console.log(`Live voice lab: ${origin}`);
  if (process.env.LIVE_VOICE_OPEN_BROWSER === '1') {
    const opener = spawn('open', [origin], { stdio: 'ignore' });
    opener.on('error', () => {});
  }
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  for (const bridge of bridges.values()) bridge.close();
  server.close(() => process.exit(0));
});
