// Wording must come from the model. This function schedules speech; it never
// fabricates an intent, selects a canned phrase, or treats it as a task result.
export function validateAcknowledgement(value) {
  if (typeof value !== 'string') throw new Error('MODEL_ACK_MISSING');
  const text = value.trim();
  if (!text || text.length > 80 || !/[\p{L}\p{N}]/u.test(text)) throw new Error('MODEL_ACK_INVALID');
  return text;
}
export async function speakAcknowledgement(audio, text, { signal, timeoutMs = 3000, onText = () => {}, onAudio = () => {}, onDone = () => {} } = {}) {
  text = validateAcknowledgement(text);
  const bounded = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  let firstAudioMs = null, bytes = 0, success = false;
  const start = performance.now();
  try {
    bounded.throwIfAborted();
    onText(text);
    const response = await audio.speak(text, bounded);
    const decoder = new TextDecoder(); let pending = '';
    const consume = line => {
      if (!line.trim()) return;
      bounded.throwIfAborted();
      const event = JSON.parse(line);
      if (event.code === 20000000) { success = true; return; }
      if (event.code !== 0) throw new Error('ACK_TTS_FAILED');
      if (!event.data) return;
      const pcm = Buffer.from(event.data, 'base64');
      bytes += pcm.length;
      if (pcm.length % 2 || bytes > 24000 * 2 * 20) throw new Error('ACK_AUDIO_INVALID');
      const floats = Buffer.alloc(pcm.length * 2);
      for (let i = 0; i < pcm.length / 2; i++) floats.writeFloatLE(pcm.readInt16LE(i * 2) / 32768, i * 4);
      firstAudioMs ??= Math.round(performance.now() - start);
      onAudio(floats);
    };
    for await (const chunk of response.body) {
      pending += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = pending.indexOf('\n')) >= 0) { consume(pending.slice(0, end)); pending = pending.slice(end + 1); }
      if (pending.length > 2_000_000) throw new Error('ACK_FRAME_TOO_LARGE');
    }
    consume(pending + decoder.decode());
    if (!success || !bytes) throw new Error('ACK_AUDIO_INCOMPLETE');
    return { status: 'audio', firstAudioMs };
  } catch (error) {
    return { status: signal?.aborted ? 'interrupted' : bounded.aborted ? 'timeout' : 'failed', firstAudioMs };
  } finally { onDone(); }
}
