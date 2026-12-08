import { VoiceConversation } from './conversation.mjs';

/** Connects replaceable audio/dialogue adapters to the authenticated plugin API. */
export async function createVoiceSession({ audio, dialogue, onState, onError, maxUtterances, taskSessionId, fetcher = fetch }) {
  async function request(path, body) {
    const response = await fetcher(`/api/voice/${path}`, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? 'VOICE_REQUEST_FAILED');
    return result;
  }
  let state = await request('open', taskSessionId ? { taskSessionId } : {});
  const id = state.voiceSessionId;
  audio.bindSession?.(id);
  const tasks = {
    async status() { state = await request(`status?id=${encodeURIComponent(id)}`); return state; },
    async command(command) {
      state = await request('command', { voiceSessionId: id, ...command,
        ...(command.action === 'cancel' ? { text: undefined } : {}) });
      return state;
    },
  };
  const conversation = new VoiceConversation({ audio, dialogue, tasks, onState, onError, maxUtterances });
  try { await conversation.connect(); }
  catch (error) { await request('close', { voiceSessionId: id }); throw error; }
  let closing;
  return {
    conversation,
    status: tasks.status,
    command: tasks.command,
    close() {
      closing ??= (async () => { try { await conversation.close(); } finally { await request('close', { voiceSessionId: id }); } })();
      return closing;
    },
  };
}
