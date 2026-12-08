import { randomUUID } from 'node:crypto';
import {
  DEFAULT_VOICE, Doubao, WebSocket, WebSocketServer,
} from '../../live-voice/src/doubao.mjs';
import { speakAcknowledgement } from '../../live-voice/src/acknowledgement.mjs';
import { DoubaoAudio } from '../../voice-extension/src/doubao.mjs';

export function nativeGateway({
  server, apiKey, voice = DEFAULT_VOICE, model, ttsResourceId,
  authenticate, requireCurrentSession, rpc, origin,
}) {
  const bridges = new Map();
  const audio = new DoubaoAudio({ apiKey, speaker: voice, ttsResourceId });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const context = state => JSON.stringify({
    note: '当前飞书会话的历史数据，不重做历史任务。',
    records: state.records.slice(-30), tasks: state.tasks.slice(-8),
  });
  server.on('upgrade', async (req, socket, head) => {
    let claims;
    try {
      if (req.url !== '/voice' || req.headers.origin !== origin) throw new Error('INVALID_ORIGIN');
      claims = authenticate(req);
      if (claims.type !== 'session') throw new Error('INVALID_SESSION');
      await requireCurrentSession(claims);
      const state = await rpc(claims, 'state');
      if (socket.destroyed) return;
      wss.handleUpgrade(req, socket, head, client => connect(claims, state, client));
    } catch { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); }
  });
  function connect(claims, initialState, client) {
    bridges.get(claims.chatId)?.close();
    const id = randomUUID();
    const dialogue = new Doubao({
      apiKey, voice, model, context: context(initialState), product: true,
    });
    let closed = false, currentResponse, inputKey, asr = '', pending = 0, saveChain = Promise.resolve();
    let ack = new AbortController(), lastAudio = 0, polling = false, currentContext = context(initialState);
    const replies = new Map(), persisted = new Map(), returned = new Set(), blocked = new Set();
    const valid = () => !closed && bridges.get(claims.chatId)?.id === id;
    const send = event => { if (valid() && client.readyState === WebSocket.OPEN) client.send(JSON.stringify(event)); };
    const persist = (role, text, key, purpose) => {
      if (!text?.trim() || persisted.get(key) === text) return;
      persisted.set(key, text);
      saveChain = saveChain.then(() => rpc(claims, 'record', { role, text, key, purpose })).catch(() => {
        send({ type: 'warning', message: '部分记录同步失败，请在飞书聊天核对。' });
      });
    };
    const close = () => {
      if (closed) return;
      closed = true; clearInterval(poll); clearTimeout(lifetime); ack.abort(); dialogue.close();
      client.close(1000, '通话已结束');
      if (bridges.get(claims.chatId)?.id === id) bridges.delete(claims.chatId);
    };
    const poll = setInterval(async () => {
      if (polling || !valid()) return;
      polling = true;
      try {
        await requireCurrentSession(claims);
        if (claims.exp <= Date.now()) throw new Error('EXPIRED');
        const state = await rpc(claims, 'state');
        send({ type: 'state', state });
        const next = context(state);
        if (next !== currentContext) { currentContext = next; dialogue.update(next); }
      } catch { send({ type: 'failure', message: '会话已切换或连接失效，请从飞书重新发起通话。' }); close(); }
      finally { polling = false; }
    }, 1000);
    const lifetime = setTimeout(close, Math.min(30 * 60 * 1000, claims.exp - Date.now()));
    bridges.set(claims.chatId, { id, close });
    dialogue.on('closed', close);
    dialogue.on('failure', message => { send({ type: 'failure', message }); close(); });
    dialogue.on('event', event => {
      if (!valid()) return;
      const type = event.type, text = event.text ?? event.delta ?? event.transcript ?? '';
      if (['response.output_audio.started', 'response.output_audio.done', 'response.done'].includes(type))
        console.log(JSON.stringify({ event: 'native_lifecycle', type, responseId: event.response_id ?? null }));
      if (type === 'session.created') send({ type: 'ready', connectionId: id });
      if (type === 'conversation.item.input_audio_transcription.started') {
        ack.abort(); ack = new AbortController();
        if (currentResponse) blocked.add(currentResponse);
        inputKey = event.question_id ?? randomUUID(); asr = '';
        send({ type: 'interrupt' });
      }
      if (type === 'conversation.item.input_audio_transcription.delta') {
        asr = text; send({ type: 'input', text });
      }
      if (type === 'conversation.item.input_audio_transcription.completed') {
        asr = text || asr;
        persist('user', asr, `voice:${id}:${event.question_id ?? inputKey ?? randomUUID()}`);
        send({ type: 'input', text: asr });
      }
      const rid = event.response_id ?? currentResponse ?? 'response';
      if (type === 'response.output_audio.started') currentResponse = rid;
      if (['response.output_text.delta', 'response.output_text.done'].includes(type)) {
        const prior = replies.get(rid) ?? '';
        const next = type.endsWith('.delta') ? prior + text : (text && (!prior || text.startsWith(prior)) ? text : prior);
        replies.set(rid, next);
        send({ type: 'output', text: next, responseId: rid });
        if (type.endsWith('.done')) persist('assistant', next, `reply:${id}:${rid}`);
      }
      if (type === 'response.done') for (const [rid, reply] of replies) persist('assistant', reply, `reply:${id}:${rid}`);
      if (type === 'response.output_audio.delta' && !blocked.has(rid)) {
        if (client.bufferedAmount > 512000) { send({ type: 'failure', message: '播放连接积压，请重新拨号。后台任务继续。' }); close(); return; }
        send({ type: 'audio', audio: event.audio ?? event.delta, responseId: rid });
      }
      if (type === 'response.output_audio.done') send({ type: 'audio.done', responseId: rid });
      if (type === 'response.function_call_arguments.done') {
        pending++;
        void delegate(event).catch(() => send({ type: 'warning', message: '后台状态暂不可用，请在飞书查看结果。' })).finally(() => pending--);
      }
    });
    async function delegate(event) {
      await saveChain;
      const items = (Array.isArray(event.items) ? event.items : [event.items]).filter(Boolean);
      const results = [], signal = ack.signal;
      for (const item of items) {
        if (typeof item.call_id !== 'string' || returned.has(item.call_id)) continue;
        returned.add(item.call_id);
        let result;
        try {
          if (item.name !== 'delegate_harness') throw new Error('不支持此工具');
          const args = typeof item.arguments === 'string' ? JSON.parse(item.arguments) : item.arguments;
          if (valid() && !signal.aborted) await speakAcknowledgement(audio, args.acknowledgement, {
            signal,
            onText: text => {
              send({ type: 'output', text, responseId: `ack:${item.call_id}` });
              persist('assistant', text, `ack:${id}:${item.call_id}`, 'acknowledgement');
            },
            onAudio: buffer => { if (!signal.aborted) send({ type: 'audio', audio: buffer.toString('base64') }); },
            onDone: () => { if (!signal.aborted) send({ type: 'audio.done' }); },
          });
          // Once accepted, the task belongs to the bot process, independent of
          // this WebSocket's lifetime. Never resubmit on an uncertain response.
          let task = await rpc(claims, 'enqueue', { text: args.task, key: `fc:${id}:${item.call_id}` });
          const deadline = Date.now() + 900000;
          while (['queued', 'running'].includes(task.status) && valid() && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 650));
            task = await rpc(claims, 'task', { taskId: task.id });
          }
          result = { status: task.status, taskId: task.id, result: task.result?.slice(0, 12000) };
        } catch (e) { result = { status: 'failed', error: e.message }; }
        results.push({ call_id: item.call_id, role: 'tool', content: [{ type: 'input_text', text: JSON.stringify(result) }] });
      }
      if (valid() && results.length) {
        dialogue.send({ type: 'conversation.item.create', items: results });
        console.log(JSON.stringify({ event: 'native_tool_return', count: results.length }));
      }
    }
    client.on('message', (raw, binary) => {
      if (!valid()) return;
      if (binary) {
        if (raw.length !== 640 || Date.now() - lastAudio < 10) return;
        lastAudio = Date.now(); dialogue.audio(raw); return;
      }
      try {
        const event = JSON.parse(raw);
        if (event.type === 'stop') {
          ack.abort(); if (currentResponse) blocked.add(currentResponse);
          if (!pending) dialogue.interrupt();
          send({ type: 'interrupt' });
        } else if (event.type === 'mute') dialogue.send({ type: event.value ? 'input_audio_mute.commit' : 'input_audio_unmute.commit' });
        else if (event.type === 'close') close();
      } catch { send({ type: 'warning', message: '无效通话事件' }); }
    });
    client.on('close', close); client.on('error', close);
  }
  return { close() { for (const bridge of bridges.values()) bridge.close(); audio.dispose(); } };
}
