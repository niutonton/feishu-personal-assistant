import { PlaybackQueue } from './playback-queue.mjs';
const $ = id => document.getElementById(id);
const product = document.documentElement.dataset.product === 'feishu';
let state, call, starting = false, pollBusy = false;
const labels = { queued: '排队中', running: '处理中', completed: '已完成', needs_attention: '查询未成功', unknown: '状态待核对', blocked: '已暂停' };
const toolLabels = { search_documents: '文档搜索', read_document: '文档读取', read_agenda: '日程查询' };
async function api(path, body) {
  const response = await fetch(`/api/${path}`, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? '请求失败');
  return result;
}
function error(e) { $('error').textContent = e.message ?? String(e); }
function node(tag, text, className) {
  const n = document.createElement(tag); if (text) n.textContent = text; if (className) n.className = className; return n;
}
function render(next) {
  if (state && state.id !== next.id && call) endCall();
  state = next; $('session').textContent = product ? '与飞书共享' : next.id.slice(0, 8);
  const history = $('history'), nearBottom = history.scrollHeight - history.scrollTop - history.clientHeight < 60;
  const messages = next.records.filter(r => r.role === 'user' || r.role === 'assistant').slice(-40);
  history.replaceChildren(...messages.map(r => {
    const el = node('div', '', `message ${r.role}`);
    el.append(node('small', r.role === 'user' ? `你 · ${r.source === 'voice' ? '语音' : '文字'}` : '语音助手 · 生成字幕'), node('div', r.text)); return el;
  }));
  if (!messages.length) history.append(node('p', '从一句话开始，语音和文字会保存在这里。', 'empty'));
  if (nearBottom) history.scrollTop = history.scrollHeight;
  const openIds = new Set([...$('tasks').querySelectorAll('details[open]')].map(x => x.dataset.id));
  $('tasks').replaceChildren(...[...next.tasks].reverse().map(t => {
    const el = node('article', '', 'task');
    el.append(node('span', labels[t.status] ?? t.status, 'badge'), node('h3', t.text));
    if (t.tools?.length) el.append(node('p', `已调用：${t.tools.map(x => toolLabels[x] ?? x).join(' → ')}`, 'fine'));
    if (t.evidence?.some(e => e.status === 'authorization_required')) el.append(node('p', '需要恢复飞书用户授权；本次没有获取到真实数据。', 'fine'));
    if (t.result) {
      const details = node('details'); details.dataset.id = t.id; details.open = openIds.has(t.id) || t.status === 'needs_attention';
      const content = node('pre');
      // Render only HTTPS links; never inject model-provided HTML.
      let offset = 0;
      for (const match of t.result.matchAll(/https:\/\/[^\s<>"'）)]+/g)) {
        content.append(document.createTextNode(t.result.slice(offset, match.index)));
        const link = node('a', match[0]); link.href = match[0]; link.target = '_blank'; link.rel = 'noopener noreferrer';
        content.append(link); offset = match.index + match[0].length;
      }
      content.append(document.createTextNode(t.result.slice(offset)));
      details.append(node('summary', '查看完整结果'), content); el.append(details);
    }
    return el;
  }));
  if (!next.tasks.length) $('tasks').append(node('p', '后台就绪，等待第一个任务。', 'empty'));
}
async function refresh() {
  if (pollBusy) return; pollBusy = true;
  try { render(await api('state')); } catch (e) {
    if (product && call) endCall();
    error(product ? '会话链接已失效或服务暂不可用，请返回飞书重新发起通话。' : e);
  } finally { pollBusy = false; }
}
function send(event) { if (call?.ws.readyState === WebSocket.OPEN) call.ws.send(JSON.stringify(event)); }
function endCall() {
  const old = call; call = null;
  if (old) {
    clearInterval(old.clock); clearTimeout(old.timeout);
    if (old.ws?.readyState === WebSocket.OPEN) old.ws.send(JSON.stringify({ type: 'close' }));
    old.ws?.close(); old.stream?.getTracks().forEach(t => t.stop());
    old.worklet?.disconnect(); old.source?.disconnect(); void old.ctx?.close().catch(() => {});
  }
  $('orb').classList.remove('active'); $('status').textContent = '通话已结束';
  $('call').textContent = '开始通话'; $('mute').disabled = $('stop').disabled = true; $('mute').textContent = '静音';
}
async function startCall() {
  if (starting) return;
  starting = true; $('call').disabled = true; $('error').textContent = '';
  const c = { muted: false, frames: [], lastTick: performance.now() }; call = c;
  try {
    c.ctx = new AudioContext();
    await c.ctx.resume();
    c.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    if (call !== c) { c.stream.getTracks().forEach(t => t.stop()); return; }
    await c.ctx.audioWorklet.addModule('/audio-worklet.js');
    c.worklet = new AudioWorkletNode(c.ctx, 'duplex-audio', { outputChannelCount: [1] });
    c.playback = new PlaybackQueue(c.worklet.port, { onLimit: () => {
      send({ type: 'stop' }); error('本次回复过长，已停止播报；通话和后台任务继续。');
    } });
    c.source = c.ctx.createMediaStreamSource(c.stream);
    c.source.connect(c.worklet); c.worklet.connect(c.ctx.destination);
    c.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/voice`);
    $('status').textContent = product ? '正在接通…' : '正在连接豆包…';
    c.timeout = setTimeout(() => { if (call === c) { error('连接超时，请重试'); endCall(); } }, 16000);
    c.worklet.port.onmessage = ({ data }) => {
      if (call !== c) return;
      if (data.type === 'capture' && c.ready && !c.muted && c.ctx.currentTime - data.time < .15) {
        c.frames.push(data.buffer);
        if (c.frames.length > 3) c.frames.shift();
      }
      if (data.type === 'stats') {
        if (!product) $('stats').textContent = `已播放 ${(data.samples / 24000).toFixed(1)} 秒 · 待播放 ${(c.playback.pendingSamples / 24000).toFixed(1)} 秒 · 断流 ${data.underruns} 次`;
        send({ type: 'playback', samples: data.samples });
      }
      if (data.type === 'progress') c.playback.progress(data);
      if (data.type === 'overflow') {
        c.playback.clear(); send({ type: 'stop' });
        error('音频缓冲异常，已停止本次播报；通话仍可继续。');
      }
    };
    c.clock = setInterval(() => {
      const now = performance.now(), gap = now - c.lastTick; c.lastTick = now;
      if (gap > 150) c.frames = [];
      if (call === c && c.ready && !c.muted && c.ws.readyState === WebSocket.OPEN && c.frames.length) {
        if (c.ws.bufferedAmount > 12800) { error('上行网络积压，请重新拨号'); endCall(); return; }
        c.ws.send(c.frames.shift());
      }
    }, 20);
    c.ws.onmessage = ({ data }) => {
      if (call !== c) return;
      const event = JSON.parse(data);
      if (event.type === 'ready') {
        c.ready = true; clearTimeout(c.timeout); c.frames = [];
        $('status').textContent = '正在听你说'; $('call').textContent = '结束通话';
        $('mute').disabled = $('stop').disabled = false; $('orb').classList.add('active');
      } else if (event.type === 'state') render(event.state);
      else if (event.type === 'input') $('input-caption').textContent = event.text;
      else if (event.type === 'output') $('output-caption').textContent = event.text;
      else if (event.type === 'interrupt') c.playback.clear();
      else if (event.type === 'audio') {
        const raw = atob(event.audio), bytes = Uint8Array.from(raw, x => x.charCodeAt(0));
        // PCM output is float32 LE; never interpret it as the input PCM16 format.
        if (bytes.length % 4 !== 0) { error('音频格式不匹配'); endCall(); return; }
        c.playback.enqueue(bytes.buffer);
      } else if (event.type === 'audio.done') c.playback.done();
      else if (event.type === 'warning') error(event.message);
      else if (event.type === 'failure') { error(event.message); endCall(); }
    };
    c.ws.onerror = () => { if (call === c) { error('通话连接失败，请重试'); endCall(); } };
    c.ws.onclose = () => { if (call === c) endCall(); };
  } catch (e) {
    error(e.name === 'NotAllowedError' ? '请在浏览器地址栏允许麦克风，再点击开始通话。' : e);
    if (call === c) endCall();
  } finally { starting = false; $('call').disabled = false; }
}
$('call').onclick = () => call ? endCall() : void startCall();
$('stop').onclick = () => { call?.playback?.clear(); send({ type: 'stop' }); };
$('mute').onclick = () => {
  if (!call?.ready) return;
  call.muted = !call.muted; call.frames = [];
  call.stream.getAudioTracks().forEach(t => { t.enabled = !call.muted; });
  send({ type: 'mute', value: call.muted });
  $('mute').textContent = call.muted ? '恢复麦克风' : '静音';
  $('status').textContent = call.muted ? '麦克风已静音' : '正在听你说';
};
if ($('new')) $('new').onclick = async () => {
  $('new').disabled = true; endCall();
  try {
    render(await api('new', {})); $('status').textContent = '新会话已就绪';
    $('input-caption').textContent = '等待你开口…'; $('output-caption').textContent = '字幕将在这里逐步显示';
  } catch (e) { error(e); } finally { $('new').disabled = false; }
};
$('text-form').onsubmit = async e => {
  e.preventDefault(); const text = $('text').value.trim(); if (!text || !state) return;
  $('send').disabled = true; $('error').textContent = '';
  try { await api('text', { sessionId: state.id, text, requestId: crypto.randomUUID() }); $('text').value = ''; await refresh(); }
  catch (e) { error(e); } finally { $('send').disabled = false; }
};
window.addEventListener('pagehide', endCall);
// Hidden tabs throttle timers. Pause explicitly instead of replaying stale microphone audio.
document.addEventListener('visibilitychange', () => {
  if (document.hidden && call?.ready && !call.muted) { $('mute').click(); $('status').textContent = '页面转入后台，麦克风已暂停'; }
});
await refresh();
setInterval(refresh, 2000);
