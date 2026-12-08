export function allowsVoiceInput(text, protectedPlayback, enabled) {
  return !enabled || !protectedPlayback || /^\s*助手(?:[\s，,。.!！?？：:]|$|[^a-zA-Z])/u.test(text);
}
/** Voice is an input/output adapter for the selected native conversation. */
export async function createNativeVoiceSession({ taskSessionId, audio, onState, onError, onText = () => {}, onMetric = () => {}, fetcher = fetch, pollMs = 200, isNoiseGuardEnabled = () => false }) {
  const requests = new AbortController();
  const request = async (path, body) => {
    const response = await fetcher('/api/voice/' + path, {
      signal: path === 'close' ? AbortSignal.timeout(5000) : AbortSignal.any([requests.signal, AbortSignal.timeout(15000)]),
      ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || 'VOICE_REQUEST_FAILED');
    return value;
  };
  const opened = await request('open', { taskSessionId }), voiceSessionId = opened.voiceSessionId;
  audio.bindSession(voiceSessionId);
  let active = true, handle, playback, epoch = 0, cursor = 0, timer, polling = false, tail = Promise.resolve();
  let queue = [], pumping = false, pendingAudio = 0, running = false, lastText = '', revision;
  let inputAt, textMeasured = false, audioMeasured = false;
  const seen = new Set();
  const status = () => request('status?id=' + encodeURIComponent(voiceSessionId));
  const phase = () => {
    if (!pendingAudio && !queue.length && !pumping) playback = undefined;
    if (active) onState(pendingAudio || queue.length ? 'speaking' : running ? 'thinking' : 'listening');
  };
  const interrupt = (remote = true) => {
    epoch++; queue = []; pendingAudio = 0; playback?.abort(); playback = undefined;
    handle?.stopPlayback({ remote });
    if (active) onState('listening');
  };
  const command = value => request('command', { voiceSessionId, ...value });
  // Synthesis is serial, but its completion does not wait for audio playback.
  // Polling can keep delivering text/phrases while this worker is busy.
  const pump = async () => {
    if (pumping || !active || !queue.length) return;
    pumping = true;
    const version = epoch;
    playback ??= new AbortController();
    const signal = playback.signal;
    try {
      while (active && version === epoch && queue.length) {
        const reply = queue.shift();
        for (const chunk of reply.text.match(/[\s\S]{1,900}/gu) ?? []) {
          signal.throwIfAborted();
          pendingAudio++; phase();
          const result = await handle.speak(chunk, {
            signal, enqueue: true,
            onFirstAudio: ({ delayMs = 0 } = {}) => {
              if (!audioMeasured && inputAt !== undefined && version === epoch) {
                audioMeasured = true;
                onMetric({ name: 'input-to-first-audio-scheduled', ms: performance.now() - inputAt + delayMs });
              }
            },
          });
          Promise.resolve(result?.finished).catch(error => {
            if (active && version === epoch && !signal.aborted) { interrupt(); onError(error); }
          }).finally(() => {
            if (version === epoch) { pendingAudio--; phase(); }
          });
        }
      }
    } catch (error) {
      if (active && version === epoch && !signal.aborted) { interrupt(); onError(error); }
    } finally {
      pumping = false;
      phase();
      if (active && queue.length) void pump();
    }
  };
  const accept = item => {
    if (!active || !item.final || seen.has(item.id)) return;
    seen.add(item.id);
    if (!allowsVoiceInput(item.text, !!playback || !!audio.outputActive || Date.now() < (audio.echoUntil ?? 0), isNoiseGuardEnabled())) return;
    interrupt();
    inputAt = performance.now(); textMeasured = false; audioMeasured = false;
    running = true; phase();
    // No intent classifier: greetings, questions and tasks all use native prompt.
    tail = tail.then(async () => {
      if (!active) return;
      // Finish clearing the previous answer before starting the next model turn.
      await audio.interruption;
      if (!active) return;
      const current = await status();
      await command({ action: 'input', generation: current.generation, requestId: `voice-${item.id}`, text: item.text });
    }).catch(error => { if (active) { running = false; phase(); onError(error); } });
    return tail;
  };
  const poll = async () => {
    if (!active || polling) return;
    polling = true;
    try {
      const version = epoch;
      await audio.interruption;
      const value = await request('replies?id=' + encodeURIComponent(voiceSessionId) + '&after=' + cursor);
      if (!active || version !== epoch) return;
      if (value.text) {
        if (revision !== undefined && revision !== value.text.revision) interrupt(false);
        revision = value.text.revision;
        const key = JSON.stringify([value.text.attemptId, value.text.text, value.text.done]);
        if (key !== lastText) {
          lastText = key; onText(value.text);
          if (value.text.text && !textMeasured && inputAt !== undefined) {
            textMeasured = true; onMetric({ name: 'input-to-first-text', ms: performance.now() - inputAt });
          }
        }
      }
      running = value.running ?? false;
      for (const reply of value.replies) {
        cursor = reply.seq;
        if (queue.length >= 256) { interrupt(); throw new Error('语音积压过多，已停止播报'); }
        queue.push(reply);
      }
      phase(); void pump();
    } catch (error) { if (active) onError(error); }
    finally { polling = false; }
  };
  try {
    handle = await audio.connect({ onSpeechStart: () => {}, onTranscript: accept, onError });
    onState('listening'); timer = setInterval(poll, pollMs);
  } catch (error) { active = false; await request('close', { voiceSessionId }); throw error; }
  let closing;
  return { status, command, conversation: { interrupt: () => interrupt(), accept },
    close() { return closing ??= (async () => { active = false; clearInterval(timer); interrupt(); requests.abort(); await handle.close(); await tail; await request('close', { voiceSessionId }); })(); },
  };
}
