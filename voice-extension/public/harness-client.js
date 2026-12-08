window.__ModuleLoader__.load({
  id: '@deepseek-ai/dsh-voice-extension',
  factory: require => {
    const { createElement: h, useState, useEffect, useRef } = require('react');
    const zh = { guard: '抗干扰', guardHint: '开启后，播报时说“助手……”才能插话；平时直接说话', start: '开始语音', stop: '停止播报', end: '结束语音通话', cancel: '取消后台任务', title: '语音对话', disconnected: '语音未连接', connecting: '正在连接', listening: '正在听你说话', thinking: '正在理解', speaking: '正在回答', running: '后台执行中', idle: '后台空闲', you: '你', assistant: '助手', hint: '说话会直接发送到当前对话。结束通话不停止任务；取消后台任务会停止执行。', history: '语音记录', done: '请简短播报刚刚结束的后台任务结果。只说明事实，不执行新任务。' };
    const en = { guard: 'Noise guard', guardHint: 'During playback, begin with 助手 to interrupt. Speak normally when idle.', start: 'Start voice', stop: 'Stop speaking', end: 'End voice', cancel: 'Cancel task', title: 'Voice conversation', disconnected: 'Voice disconnected', connecting: 'Connecting', listening: 'Listening', thinking: 'Thinking', speaking: 'Speaking', running: 'Task running', idle: 'Task idle', you: 'You', assistant: 'Assistant', hint: 'Voice and text share this session. Ending voice does not cancel the task.', history: 'Voice transcript', done: 'Briefly report the task that just ended. State facts only; do not execute a new task.' };
    const buttonStyle = { border: '1px solid #94a3b855', borderRadius: 16, background: 'transparent', color: 'inherit', padding: '6px 12px', cursor: 'pointer', fontSize: 13 };
    function VoiceDock({ sessionId, t, useSession }) {
      const [phase, setPhase] = useState('disconnected'), [error, setError] = useState(''), [partial, setPartial] = useState('');
      const [guard, setGuard] = useState(() => { try { return localStorage.getItem('harness.voice.noiseGuard') === 'true'; } catch { return false; } });
      const guardRef = useRef(guard);
      const live = useRef(null), audioRef = useRef(null), life = useRef(0), busy = useRef(false), phaseRef = useRef('disconnected');

      const state = value => { phaseRef.current = value; setPhase(value); };
      const end = async () => {
        life.current++; const current = live.current, audio = audioRef.current; live.current = null; audioRef.current = null;
        state('disconnected'); setPartial('');
        await audio?.close();
        if (current) await current.close();
      };
      useEffect(() => {
        setPartial(''); setError(''); state('disconnected');
        return () => { life.current++; const old = live.current; live.current = null; audioRef.current?.close(); old?.close().catch(() => {}); };
      }, [sessionId]);
      async function start() {
        if (busy.current || live.current) return;
        busy.current = true; const version = ++life.current; state('connecting'); setError('');
        let context;
        try {
          // Unlock audio synchronously inside the user click, before imports or HTTP.
          context = new AudioContext();
          const resumed = context.resume();
          resumed.catch(() => {});
          const [{ BrowserAudio }, { createNativeVoiceSession }] = await Promise.all([import('/api/voice/audio.mjs'), import('/api/voice/native-session.mjs')]);
          if (version !== life.current) { await context.close(); return; }
          const audio = new BrowserAudio({ context, onTranscript: (text, final) => { if (version !== life.current) return; if (final) { setPartial(''); } else setPartial(text); }, onEnded: () => { if (version === life.current) end().catch(() => {}); } });
          audioRef.current = audio;
          const current = await createNativeVoiceSession({ taskSessionId: sessionId, audio, isNoiseGuardEnabled: () => guardRef.current,
            onState: value => { if (version === life.current) state(value); }, onError: e => { if (version === life.current) setError(e.message); } });
          if (version !== life.current) { await current.close(); return; }
          live.current = current;
        } catch (e) { await context?.close().catch(() => {}); if (version === life.current) { setError(e.message); state('disconnected'); } }
        finally { busy.current = false; }
      }
      const run = fn => Promise.resolve().then(fn).catch(e => setError(e.message));
      const connected = phase !== 'disconnected';
      const label = connected ? t('end') : t('start');
      return h('div', { 'aria-label': t('title'), style: { order: 100, position: 'relative', display: 'flex', alignItems: 'center', flexShrink: 0 } },
        h('button', { type: 'button', 'aria-label': t('guard'), 'aria-pressed': guard, title: t('guardHint'),
          onClick: () => { const value = !guardRef.current; guardRef.current = value; setGuard(value); try { localStorage.setItem('harness.voice.noiseGuard', String(value)); } catch {} },
          style: { ...buttonStyle, padding: '5px 8px', marginRight: 6, fontSize: 12, color: guard ? '#3964fe' : 'inherit', background: guard ? '#3964fe18' : 'transparent' } }, t('guard')),
        h('button', { type: 'button', 'aria-label': label, 'aria-pressed': connected, 'aria-busy': phase === 'connecting', 'data-voice-state': phase,
          onClick: () => connected ? run(end) : start(),
          style: { ...buttonStyle, width: 34, height: 34, padding: 0, borderRadius: '50%', display: 'grid', placeItems: 'center', background: phase === 'connecting' ? '#94a3b8' : connected ? '#3964fe' : 'transparent', color: connected ? '#fff' : 'inherit' } },
          h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', 'aria-hidden': true },
            ...(connected
              ? [h('path', { key: 'close', d: 'M6 6L18 18M18 6L6 18' })]
              : [ [4,9,15], [8,5,19], [12,2,22], [16,5,19], [20,9,15] ].map(([x,y1,y2]) => h('line', { key: x, x1: x, x2: x, y1, y2 }))))),
        error && h('div', { role: 'alert', style: { position: 'absolute', bottom: 44, right: 0, width: 230, padding: 12, borderRadius: 12, border: '1px solid #94a3b855', background: 'Canvas', color: '#d05b51', zIndex: 20, fontSize: 12 } }, error));


    }
    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('voice', { zh, en }));
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({ name: 'conversation.input.right', id: 'voice', order: 20, locale: 'voice' }, VoiceDock));
      },
    };
  },
});
