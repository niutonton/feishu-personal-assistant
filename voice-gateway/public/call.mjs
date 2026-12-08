import { BrowserAudio } from '/assets/audio.mjs';
import { createNativeVoiceSession } from '/assets/native-session.mjs';
import { ReplyText } from '/assets/reply-text.mjs';

const el = id => document.getElementById(id);
const replyText = new ReplyText(el('reply'));
const labels = {
  disconnected: '准备开始语音通话',
  connecting: '正在建立安全连接',
  listening: '正在听你说话',
  thinking: '正在理解',
  speaking: '正在回答',
};

let live;
let audio;
let starting = false;
let startedAt = 0;
let timer;
let hasReply = false;

function errorText(error) {
  if (error?.message?.startsWith('TTS_')) return `语音播报暂时失败${error.providerCode ? `（${error.providerCode}）` : ''}，文字回复仍可查看，请继续说话或重新发起通话。`;
  if (error?.message === 'CHAT_SESSION_CHANGED') return '已切换聊天会话。请回到飞书，重新点击“语音通话”。';
  if (error?.name === 'NotAllowedError') return '请允许飞书使用麦克风后重试。';
  if (error?.message === 'Failed to fetch') return '语音服务连接已断开，请点击麦克风重新连接。';
  return `连接失败：${error?.message ?? '未知错误'}`;
}

function setPhase(phase) {
  el('state').textContent = labels[phase] ?? phase;
  if (hasReply) return;
  el('reply').textContent = phase === 'speaking'
    ? '正在播放回答'
    : phase === 'thinking'
      ? '正在处理你的问题'
      : phase === 'listening'
        ? '请直接说话'
        : '通话中会在这里显示当前状态';
}

function render(active) {
  el('toggle').classList.toggle('active', active);
  el('toggle').setAttribute('aria-label', active ? '结束语音通话' : '开始语音通话');
  el('stop').disabled = !active;
}

function startTimer() {
  startedAt = Date.now();
  clearInterval(timer);
  replyText.stop();
  const update = () => {
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    el('timer').textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  };
  update();
  timer = setInterval(update, 1000);
}

async function disconnect() {
  const current = live;
  live = undefined;
  clearInterval(timer);
  render(false);
  setPhase('disconnected');
  if (current) await current.close();
  audio = undefined;
}

async function connect() {
  if (starting || live) return;
  starting = true;
  hasReply = false;
  el('error').textContent = '';
  setPhase('connecting');
  try {
    const context = new AudioContext();
    await context.resume();
    audio = new BrowserAudio({
      context,
      uploadBatchFrames: 5,
      onTranscript: text => { el('transcript').textContent = text || '正在聆听'; },
      onEnded: () => disconnect().catch(() => {}),
    });
    live = await createNativeVoiceSession({
      audio,
      pollMs: 200,
      onState: setPhase,
      onText: snapshot => {
        hasReply = !!snapshot.text;
        replyText.update(snapshot);
      },
      onMetric: metric => {
        // Timing only: never log transcript text or session credentials.
        console.debug('[voice latency]', metric.name, Math.round(metric.ms));
      },
      onError: error => {
        el('error').textContent = errorText(error);
        if (['CHAT_SESSION_CHANGED', 'SESSION_CLOSED', 'SESSION_NOT_FOUND'].includes(error?.message)) {
          void disconnect().catch(() => {});
          el('toggle').disabled = true;
        }
      },
    });
    render(true);
    startTimer();
  } catch (error) {
    await audio?.close().catch(() => {});
    audio = undefined;
    live = undefined;
    render(false);
    setPhase('disconnected');
    el('error').textContent = errorText(error);
  } finally {
    starting = false;
  }
}

el('toggle').addEventListener('click', () => {
  (live ? disconnect() : connect()).catch(error => { el('error').textContent = error.message; });
});
el('stop').addEventListener('click', () => { live?.conversation.interrupt(); replyText.stop(); });
el('close').addEventListener('click', () => {
  disconnect().finally(() => window.close());
});
window.addEventListener('pagehide', () => { live?.close(); });

fetch('/api/voice/capabilities')
  .then(async response => {
    const value = await response.json();
    if (!response.ok) throw new Error(value.error ?? '通话链接已失效');
    return value;
  })
  .then(value => {
    if (!value.audio?.configured) throw new Error('语音服务尚未配置');
  })
  .catch(error => {
    el('error').textContent = errorText(error);
    el('toggle').disabled = true;
  });
