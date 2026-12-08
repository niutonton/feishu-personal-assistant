import { createVoiceSession } from '/api/voice/client.mjs';
import { BrowserAudio, createDialogue } from '/api/voice/audio.mjs';
const el = id => document.getElementById(id);
let live, connecting = false, poll, foreground = 'disconnected', lastCompletion, reporting = false;
const states = { listening: '正在听你说话', speaking: '正在回答', thinking: '正在理解你的话', disconnected: '语音已断开' };
async function disconnect() { const previous = live; live = null; clearInterval(poll); if (previous) await previous.close(); el('voice-start').disabled = false; el('voice-end').disabled = true; el('voice-stop').disabled = true; }
el('voice-start').onclick = async () => {
  if (connecting || live) return;
  connecting = true; el('voice-start').disabled = true; el('voice-error').textContent = '';
  try {
    const audio = new BrowserAudio({ onTranscript: text => { el('transcript').textContent = text; }, onEnded: () => disconnect().catch(() => {}) });
    live = await createVoiceSession({ audio, dialogue: createDialogue(text => { el('reply').textContent = text; }, () => audio.interruption), maxUtterances: 256,
      onState: state => { foreground = state; el('voice-state').textContent = states[state] ?? state; }, onError: error => { el('voice-error').textContent = error.message; } });
    el('voice-end').disabled = false; el('voice-stop').disabled = false;
    lastCompletion = undefined;
    poll = setInterval(async () => {
      try {
        const current = live; if (!current) return;
        const state = await current.status(); if (live !== current) return;
        el('voice-task').textContent = state.running ? '后台执行中' : '后台空闲';
        if (state.lastEvent?.type === 'turn/end' && state.lastEvent.seq !== lastCompletion && foreground === 'listening' && !audio.speech && Date.now() - audio.lastSpeech > 1500 && !reporting) {
          lastCompletion = state.lastEvent.seq; reporting = true;
          try { await current.conversation.accept({ id: crypto.randomUUID(), text: '请简短播报刚刚结束的后台任务结果。只说明当前事实，不执行任何新任务。', final: true, passive: true }); }
          finally { reporting = false; }
        }
      } catch (error) { el('voice-error').textContent = error.message; }
    }, 1500);
  } catch (error) { el('voice-error').textContent = error.message; el('voice-start').disabled = false; }
  finally { connecting = false; }
};
el('voice-end').onclick = () => disconnect().catch(error => { el('voice-error').textContent = error.message; });
el('voice-stop').onclick = () => live?.conversation.interrupt();
window.addEventListener('pagehide', () => { live?.conversation.close(); });
fetch('/api/voice/capabilities').then(r => r.json()).then(v => { el('voice-start').disabled = !(v.audio.configured && v.dialogue.configured); });
