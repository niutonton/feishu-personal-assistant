import { Doubao } from '../../voice-core/src/doubao-realtime.mjs';

const INPUT_GROUP_BYTES = 6;
const OUTPUT_GROUP_BYTES = 4;
const PROVIDER_INPUT_FRAME_BYTES = 16_000 * 2 * 20 / 1000;
const openIdOf = value => {
  const id = value?.id;
  const openId = typeof id === 'string' ? id : id?.open_id;
  return typeof openId === 'string' && openId.startsWith('ou_') ? openId : undefined;
};
const transcriptTime = value => {
  if (typeof value !== 'string') return NaN;
  if (/^\d{13}$/.test(value)) return Number(value);
  return Date.parse(value);
};

function sharedDocument(value) {
  if (!value || typeof value !== 'object') return;
  const url = typeof value.url === 'string' ? value.url.trim() : '';
  if (!/^https:\/\/[^/]+\/(?:docx|wiki)\//.test(url)) return;
  return {
    url,
    title: typeof value.title === 'string' ? value.title.trim().slice(0, 200) : '',
  };
}

export function applyMeetingActivity(activeDocuments, event) {
  const payload = event?.payload;
  if (!payload || typeof payload !== 'object') return false;
  let changed = false;
  for (const item of payload.magic_share_started_items ?? []) {
    if (typeof item?.share_id !== 'string' || !item.share_id) continue;
    const document = sharedDocument(item.share_doc);
    if (!document) continue;
    const existing = activeDocuments.get(item.share_id);
    if (existing && (existing.url !== document.url || existing.title !== document.title)) continue;
    if (!existing) {
      activeDocuments.set(item.share_id, document);
      changed = true;
    }
  }
  for (const item of payload.magic_share_ended_items ?? []) {
    if (typeof item?.share_id === 'string' && activeDocuments.delete(item.share_id)) changed = true;
  }
  return changed;
}

export function createPcm24To16Resampler() {
  let pending = Buffer.alloc(0);
  return {
    push(chunk) {
      if (!Buffer.isBuffer(chunk) || chunk.length % 2) throw new Error('INVALID_PCM_24K');
      const input = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      const usable = input.length - (input.length % INPUT_GROUP_BYTES);
      pending = usable === input.length ? Buffer.alloc(0) : Buffer.from(input.subarray(usable));
      const output = Buffer.allocUnsafe((usable / INPUT_GROUP_BYTES) * OUTPUT_GROUP_BYTES);
      for (let source = 0, target = 0; source < usable; source += INPUT_GROUP_BYTES, target += OUTPUT_GROUP_BYTES) {
        output.writeInt16LE(input.readInt16LE(source), target);
        const middle = input.readInt16LE(source + 2);
        const next = input.readInt16LE(source + 4);
        output.writeInt16LE(Math.round((middle + next) / 2), target + 2);
      }
      return output;
    },
    reset() { pending = Buffer.alloc(0); },
  };
}

export function float32LeToPcm16Le(input) {
  if (!Buffer.isBuffer(input) || input.length % 4) throw new Error('INVALID_FLOAT32_PCM_24K');
  const output = Buffer.allocUnsafe(input.length / 2);
  for (let source = 0, target = 0; source < input.length; source += 4, target += 2) {
    const value = input.readFloatLE(source);
    const clamped = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
    output.writeInt16LE(Math.round(clamped < 0 ? clamped * 32768 : clamped * 32767), target);
  }
  return output;
}

export function hasRepeatedSpeech(text, minimumLength = 12) {
  const normalized = String(text ?? '').replace(/[^\p{L}\p{N}]/gu, '');
  for (let size = Math.min(32, Math.floor(normalized.length / 2)); size >= minimumLength; size--) {
    const phrase = normalized.slice(-size);
    const earlier = normalized.slice(Math.max(0, normalized.length - size * 4), -size);
    if (earlier.includes(phrase)) return true;
  }
  return false;
}

export function createMeetingVoiceBridge({
  apiKey,
  realtime,
  logger,
  DoubaoImpl = Doubao,
  outputFrameMs = 50,
  keepOutputAlive = false,
  maxQueuedOutputBytes = 24_000 * 2 * 120,
  reconnectDelayMs = 1000,
  greeting = null,
  speak = null,
  delegate = null,
  record = null,
  publish = null,
  getContext = null,
  localVadEnabled = true,
  vadSilenceMs = 500,
  vadMinimumRms = 120,
  vadPreRollMs = 200,
  bargeInSpeechMs = 200,
  now = Date.now,
  speaker,
  model,
}) {
  const sessions = new Map();
  const outputFrameBytes = Math.round(24_000 * 2 * outputFrameMs / 1000);
  const metrics = {
    voiceSessions: 0,
    voiceReady: 0,
    voiceReconnects: 0,
    voiceFailures: 0,
    meetingInputFrames: 0,
    meetingInputBytes: 0,
    providerInputFrames: 0,
    providerInputBytes: 0,
    providerSilenceFrames: 0,
    providerOutputFrames: 0,
    providerOutputBytes: 0,
    meetingOutputFrames: 0,
    meetingOutputBytes: 0,
    meetingSilenceFrames: 0,
    interruptedOutputs: 0,
    greetingFailures: 0,
    droppedInputFrames: 0,
    delegationCallsReceived: 0,
    delegationCallsBlocked: 0,
    delegationFailures: 0,
    lastDelegationFailureAt: null,
    lastDelegationFailureStage: null,
    delegatedTasks: 0,
    completedTasks: 0,
    activeSharedDocuments: 0,
    transcriptEvents: 0,
    transcriptCommits: 0,
    transcriptDuplicates: 0,
    transcriptIgnored: 0,
    transcriptRecoveriesQueued: 0,
    transcriptRecoveriesSent: 0,
    transcriptRecoveriesDropped: 0,
    lastTranscriptCommitDelayMs: null,
    vadStarts: 0,
    vadCommits: 0,
    lastVadCommitDelayMs: null,
    suppressedResponses: 0,
    repeatedResponses: 0,
    lastInputRms: 0,
    lastVoiceError: null,
    lastVoiceErrorAt: null,
  };
  const safeError = value => String(value ?? 'VOICE_ERROR').slice(0, 160);
  const meetingContext = entry => {
    const documents = [...entry.activeDocuments.values()];
    const shared = documents.length
      ? `当前正在妙享共享的文档：${documents.map(document =>
        `${document.title ? `《${document.title}》` : '未命名文档'} ${document.url}`).join('；')}。需要读取、总结或分析时立即委派后台，并在任务中保留准确 URL。`
      : '当前没有检测到正在妙享共享的文档。屏幕共享画面不可读取，不得声称看到了投屏。';
    const activeTasks = [...entry.activeDelegations.values()];
    const pending = activeTasks.length
      ? `后台仍在执行 ${activeTasks.length} 个任务：${activeTasks.map(task => `“${task.slice(0, 240)}”`).join('；')}。这些任务尚无最终结果。用户询问相关进度、结论、缺失信息或下一步时，不得自行猜测或代替后台回答，只能说明仍在处理中；用户提供新补充时简短确认已听到，不得声称已写入正在运行的任务。`
      : '当前没有等待返回的后台任务。';
    let persisted = '';
    if (getContext && entry.chatId && entry.sessionId) {
      try {
        const value = getContext({
          meetingId: entry.meetingId,
          chatId: entry.chatId,
          sessionId: entry.sessionId,
        });
        if (typeof value === 'string' && value.trim()) persisted = `当前会话持久化上下文：${value}`;
      } catch (error) {
        logger.warn(`feishu-meeting-voice: context unavailable (${safeError(error)})`);
      }
    }
    return `当前在飞书会议中。请直接听取参会者语音并用简短中文回答。${shared}${pending}${persisted}`;
  };
  const updateContext = entry => entry.voice?.update(meetingContext(entry));

  const startInputClock = entry => {
    if (entry.inputTimer) return;
    entry.nextInputAt = now() + 20;
    entry.inputTimer = setInterval(() => {
      if (entry.stopped || !entry.ready || !entry.voice) return;
      // #region debug-point A:input-queue
      if (process.env.DEBUG_SESSION_ID === 'meeting-response-delay' && (!entry.debugInputAt || now() - entry.debugInputAt >= 1000)) { entry.debugInputAt = now(); void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: 'A', location: 'meeting-voice-bridge:input-clock', msg: '[DEBUG] input queue', data: { meetingId: entry.meetingId, queuedMs: entry.input.length / 32, commitPending: entry.commitPending, silenceMs: entry.silenceMs }, ts: now() }) }).catch(() => {}); }
      // #endregion
      // Follow elapsed time, not callback count: small timer delays must not
      // accumulate minutes of input lag during a long meeting.
      let sent = 0;
      while (now() >= entry.nextInputAt && sent < 10
          && (entry.input.length >= PROVIDER_INPUT_FRAME_BYTES || (entry.commitPending && entry.input.length))) {
        const size = Math.min(entry.input.length, PROVIDER_INPUT_FRAME_BYTES);
        const frame = Buffer.alloc(PROVIDER_INPUT_FRAME_BYTES);
        entry.input.copy(frame, 0, 0, size);
        entry.input = Buffer.from(entry.input.subarray(size));
        metrics.providerInputFrames++;
        metrics.providerInputBytes += frame.length;
        entry.voice.audio(frame);
        entry.nextInputAt += 20;
        sent++;
      }
      if (entry.input.length === 0) {
        if (entry.commitPending && entry.input.length === 0) {
          entry.commitPending = false;
          entry.vadSpeech = false;
          entry.silenceMs = 0;
          entry.voice.send({ type: 'input_audio_mute.commit' });
          metrics.vadCommits++;
          metrics.lastVadCommitDelayMs = Math.max(0, now() - entry.lastSpeechAt);
          // #region debug-point A:input-commit
          if (process.env.DEBUG_SESSION_ID === 'meeting-response-delay') void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: 'A', location: 'meeting-voice-bridge:input-commit', msg: '[DEBUG] input committed', data: { meetingId: entry.meetingId }, ts: now() }) }).catch(() => {});
          // #endregion
          clearInterval(entry.inputTimer);
          entry.inputTimer = null;
        }
        // An empty input queue cannot build up permission to burst future audio.
        entry.nextInputAt = Math.max(entry.nextInputAt, now() + 20);
      }
    }, 20);
    entry.inputTimer.unref?.();
  };

  const scheduleOutput = entry => {
    if (
      entry.stopped
      || entry.outputTimer
      || !entry.upstreamAvailable
      || (!keepOutputAlive && entry.output.length < 2)
    ) return;
    const size = Math.min(outputFrameBytes, entry.output.length) & ~1;
    const content = Buffer.from(entry.output.subarray(0, size));
    const frame = keepOutputAlive ? Buffer.alloc(outputFrameBytes) : content;
    if (keepOutputAlive) content.copy(frame);
    entry.output = Buffer.from(entry.output.subarray(size));
    if (!realtime.append(entry.meetingId, frame)) {
      entry.output = Buffer.concat([content, entry.output]);
      return;
    }
    if (!size) metrics.meetingSilenceFrames++;
    else entry.outputAudibleUntil = now() + frame.length / 48;
    metrics.meetingOutputFrames++;
    metrics.meetingOutputBytes += frame.length;
    // #region debug-point B:meeting-audio-send
    if (process.env.DEBUG_SESSION_ID === 'voice-repeat-loop') { entry.debugMeetingFrameCount = (entry.debugMeetingFrameCount ?? 0) + 1; if (entry.debugMeetingFrameCount <= 5 || entry.debugMeetingFrameCount % 20 === 0) void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: 'B', location: 'meeting-voice-bridge:scheduleOutput', msg: '[DEBUG] meeting PCM frame sent', data: { meetingId: entry.meetingId, responseId: entry.currentResponse, frameIndex: entry.debugMeetingFrameCount, bytes: frame.length, firstSamples: [...frame.subarray(0, 16)], queuedBytes: entry.output.length }, ts: now() }) }).catch(() => {}); }
    // #endregion
    const delay = Math.max(1, Math.round(frame.length / 48));
    // One shared clock carries both silence and speech, so speech does not
    // start an overlapping sender and idle periods do not stop the media track.
    entry.nextOutputAt = Math.max(entry.nextOutputAt ?? now(), now() - outputFrameMs) + delay;
    entry.outputTimer = setTimeout(() => {
      entry.outputTimer = null;
      scheduleOutput(entry);
    }, keepOutputAlive ? Math.max(1, entry.nextOutputAt - now()) : delay);
    entry.outputTimer.unref?.();
  };

  const clearOutput = entry => {
    const hadOutput = entry.output.length > 0 || entry.outputAudibleUntil > now() || entry.speaking;
    if (!keepOutputAlive || entry.stopped) {
      clearTimeout(entry.outputTimer);
      entry.outputTimer = null;
      entry.nextOutputAt = null;
    }
    entry.output = Buffer.alloc(0);
    entry.outputAudibleUntil = 0;
    entry.speaking = false;
    if (hadOutput) {
      metrics.interruptedOutputs++;
      realtime.clear(entry.meetingId);
    }
    if (keepOutputAlive) scheduleOutput(entry);
  };

  const openResponsePermit = (entry, turn = null) => {
    entry.responsePermit = true;
    entry.responseTurn = turn;
    entry.permittedResponseId = null;
    entry.currentResponse = null;
    entry.blockingUnknownResponse = false;
  };

  const beginInputTurn = entry => {
    if (entry.inputTurn) entry.inputTurn.closed = true;
    entry.inputTurn = { id: ++entry.turnSequence, consumed: false, closed: false };
    openResponsePermit(entry, entry.inputTurn);
    return entry.inputTurn;
  };

  const flushRecoveredTranscript = entry => {
    if (entry.stopped || !entry.ready || !entry.voice || entry.recoveredTranscriptActive) return;
    while (entry.pendingTranscripts.length) {
      const item = entry.pendingTranscripts.shift();
      if (now() - item.endedAt > 120_000) {
        metrics.transcriptRecoveriesDropped++;
        continue;
      }
      clearOutput(entry);
      entry.voice.interrupt();
      entry.ackController.abort();
      entry.ackController = new AbortController();
      const turn = beginInputTurn(entry);
      entry.inputKey = `meeting-transcript:${item.sentenceId}`;
      entry.transcript = item.text;
      entry.recoveredTranscriptActive = { sentenceId: item.sentenceId, turn };
      metrics.transcriptRecoveriesSent++;
      if (record && entry.chatId && entry.sessionId) {
        void record({
          meetingId: entry.meetingId,
          chatId: entry.chatId,
          sessionId: entry.sessionId,
          role: 'user',
          text: item.text,
          key: `meeting:${entry.meetingId}:input:${item.sentenceId}`,
        }).catch(error => logger.warn(`feishu-meeting-voice: recovered transcript sync failed (${safeError(error)})`));
      }
      entry.voice.send({ type: 'speech_text_buffer.commit', text: item.text });
      return;
    }
  };

  const deliverToolResults = (entry, results, turn) => {
    if (!results.length || entry.stopped) return;
    const newerTurnActive = entry.inputTurn && entry.inputTurn !== turn && !entry.inputTurn.closed;
    if (newerTurnActive) {
      entry.pendingToolResults.push(...results);
      return;
    }
    if (entry.inputTurn === turn) turn.closed = true;
    const deliverable = entry.pendingToolResults.length
      ? [...entry.pendingToolResults.splice(0), ...results]
      : results;
    openResponsePermit(entry);
    // #region debug-point C:result-trigger
    if (process.env.DEBUG_SESSION_ID === 'voice-repeat-loop') void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: 'C', location: 'meeting-voice-bridge:deliverToolResults', msg: '[DEBUG] tool result injected', data: { meetingId: entry.meetingId, itemCount: deliverable.length, turnId: turn?.id, pendingCount: entry.pendingToolResults.length }, ts: now() }) }).catch(() => {});
    // #endregion
    entry.voice?.send({ type: 'conversation.item.create', items: deliverable });
  };

  const flushToolResults = entry => {
    if (!entry.pendingToolResults.length || entry.stopped ||
        (entry.inputTurn && !entry.inputTurn.closed)) return;
    const results = entry.pendingToolResults.splice(0);
    openResponsePermit(entry);
    entry.voice?.send({ type: 'conversation.item.create', items: results });
  };

  const responseAllowed = (entry, event) => {
    const responseId = event.response_id ?? entry.currentResponse;
    if (responseId && entry.blockedResponseIds.has(responseId)) return false;
    if (entry.responsePermit) {
      if (!entry.permittedResponseId && responseId) {
        // A late event from an earlier response cannot take a new input's permit.
        if (entry.responseTurns.has(responseId) &&
            entry.responseTurns.get(responseId) !== entry.responseTurn) return false;
        entry.permittedResponseId = responseId;
        entry.responseTurns.set(responseId, entry.responseTurn);
        if (entry.responseTurns.size > 100) entry.responseTurns.delete(entry.responseTurns.keys().next().value);
      }
      return !entry.permittedResponseId || !responseId || entry.permittedResponseId === responseId;
    }
    return Boolean(responseId && responseId === entry.permittedResponseId);
  };

  const suppressResponse = (entry, event) => {
    const responseId = event.response_id ?? entry.currentResponse;
    const firstEvent = responseId
      ? !entry.blockedResponseIds.has(responseId)
      : !entry.blockingUnknownResponse;
    if (responseId) {
      entry.blockedResponseIds.add(responseId);
      if (entry.blockedResponseIds.size > 100) {
        entry.blockedResponseIds.delete(entry.blockedResponseIds.values().next().value);
      }
    } else {
      entry.blockingUnknownResponse = true;
    }
    if (firstEvent) {
      metrics.suppressedResponses++;
      logger.info(`feishu-meeting-voice: suppressed unsolicited response ${responseId ?? 'unknown'}`);
    }
  };

  const enqueueOutput = (entry, chunk) => {
    if (!Buffer.isBuffer(chunk) || !chunk.length || chunk.length % 2) return;
    metrics.providerOutputFrames++;
    metrics.providerOutputBytes += chunk.length;
    if (entry.output.length + chunk.length > maxQueuedOutputBytes) {
      metrics.voiceFailures++;
      metrics.lastVoiceError = 'OUTPUT_QUEUE_LIMIT';
      clearOutput(entry);
      entry.voice?.interrupt();
      return;
    }
    entry.output = entry.output.length ? Buffer.concat([entry.output, chunk]) : chunk;
    scheduleOutput(entry);
  };

  const connectVoice = entry => {
    const generation = ++entry.generation;
    // Reconnects must never replay buffered audio or reuse an old input permit.
    if (entry.inputTurn) entry.inputTurn.closed = true;
    entry.inputTurn = null;
    entry.responseTurn = null;
    entry.responsePermit = false;
    entry.permittedResponseId = null;
    entry.currentResponse = null;
    entry.input = Buffer.alloc(0);
    entry.preRoll = Buffer.alloc(0);
    entry.resampler.reset();
    entry.vadSpeech = false;
    entry.commitPending = false;
    entry.candidateSpeechMs = 0;
    entry.silenceMs = 0;
    const voice = new DoubaoImpl({
      apiKey,
      product: 'meeting',
      toolsEnabled: Boolean(delegate && entry.chatId && entry.sessionId),
      proactiveSpeak: true,
      voice: speaker,
      model,
      context: meetingContext(entry),
    });
    entry.voice = voice;
    voice.on('failure', message => {
      metrics.voiceFailures++;
      metrics.lastVoiceError = safeError(message);
      metrics.lastVoiceErrorAt = now();
      entry.providerUnavailableAt ??= now();
      entry.ready = false;
      logger.warn(`feishu-meeting-voice: provider failed (${metrics.lastVoiceError})`);
      voice.close();
    });
    voice.on('closed', () => {
      if (entry.stopped || generation !== entry.generation) return;
      entry.voice = null;
      entry.ready = false;
      entry.providerUnavailableAt ??= now();
      clearInterval(entry.inputTimer);
      entry.inputTimer = null;
      clearOutput(entry);
      entry.reconnectTimer = setTimeout(() => {
        entry.reconnectTimer = null;
        if (!entry.stopped && sessions.get(entry.meetingId) === entry) {
          metrics.voiceReconnects++;
          connectVoice(entry);
        }
      }, reconnectDelayMs);
      entry.reconnectTimer.unref?.();
    });
    voice.on('event', event => {
      if (entry.stopped || generation !== entry.generation) return;
      // #region debug-point A-C-D:provider-response
      if (process.env.DEBUG_SESSION_ID === 'voice-repeat-loop' && ['response.output_audio.started', 'response.output_audio.delta', 'response.output_audio.done', 'response.output_text.delta', 'response.output_text.done', 'response.done'].includes(event.type)) { const responseId = event.response_id ?? entry.currentResponse ?? 'unknown'; entry.debugProviderEvents ??= new Map(); const counts = entry.debugProviderEvents.get(responseId) ?? { audio: 0, text: 0 }; if (event.type === 'response.output_audio.delta') counts.audio++; if (event.type === 'response.output_text.delta') counts.text++; entry.debugProviderEvents.set(responseId, counts); if (event.type !== 'response.output_audio.delta' || counts.audio <= 5 || counts.audio % 20 === 0) void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: event.type.includes('audio') ? 'A,B,C,D' : 'A,C,D', location: 'meeting-voice-bridge:provider-event', msg: '[DEBUG] provider response event', data: { meetingId: entry.meetingId, generation, type: event.type, responseId, permittedResponseId: entry.permittedResponseId, responsePermit: entry.responsePermit, audioIndex: counts.audio, textIndex: counts.text, audioChars: typeof (event.audio ?? event.delta) === 'string' && event.type.includes('audio') ? (event.audio ?? event.delta).length : 0, audioPrefix: event.type === 'response.output_audio.delta' ? (event.audio ?? event.delta ?? '').slice(0, 24) : '', text: event.type.includes('text') ? String(event.delta ?? event.text ?? '').slice(0, 500) : '' }, ts: now() }) }).catch(() => {}); }
      // #endregion
      // #region debug-point C:provider-event
      if (process.env.DEBUG_SESSION_ID === 'meeting-response-delay' && ['conversation.item.input_audio_transcription.started', 'conversation.item.input_audio_transcription.completed', 'response.function_call_arguments.done', 'response.output_audio.started', 'response.done'].includes(event.type)) void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: 'C', location: 'meeting-voice-bridge:provider-event', msg: '[DEBUG] provider event', data: { meetingId: entry.meetingId, type: event.type, questionId: event.question_id, responseId: event.response_id }, ts: now() }) }).catch(() => {});
      // #endregion
      if (event.type === 'session.created') {
        entry.ready = true;
        const readyAt = now();
        if (entry.providerUnavailableAt != null) {
          entry.recoveryWindow = { from: entry.providerUnavailableAt, to: readyAt };
          entry.providerUnavailableAt = null;
        }
        metrics.voiceReady++;
        if (localVadEnabled) voice.send({ type: 'input_audio_mute.commit' });
        else startInputClock(entry);
        logger.info(`feishu-meeting-voice: ready ${entry.meetingId}`);
        flushRecoveredTranscript(entry);
        if (!entry.greeted && greeting) {
          entry.greeted = true;
          void Promise.resolve(greeting()).then(
            chunk => enqueueOutput(entry, chunk),
            error => {
              metrics.greetingFailures++;
              logger.warn(`feishu-meeting-voice: greeting failed (${safeError(error)})`);
            },
          );
        }
        return;
      }
      if (event.type === 'conversation.item.input_audio_transcription.started') {
        // Local VAD already interrupted this turn. A delayed ASR notification
        // must not cancel a response or task acknowledgement a second time.
        if (!localVadEnabled) {
          if (event.question_id && entry.inputQuestionIds.has(event.question_id)) return;
          if (event.question_id) {
            entry.inputQuestionIds.add(event.question_id);
            if (entry.inputQuestionIds.size > 500) entry.inputQuestionIds.delete(entry.inputQuestionIds.values().next().value);
          }
          clearOutput(entry);
          voice.interrupt();
          entry.ackController.abort();
          entry.ackController = new AbortController();
          beginInputTurn(entry);
        }
        // With local VAD the physical audio onset already owns the turn.
        // Asynchronous ASR must not reopen it after a tool or a completed reply.
        entry.inputKey = event.question_id;
        entry.transcript = '';
        return;
      }
      if (event.type === 'conversation.item.input_audio_transcription.delta') {
        entry.transcript = event.text ?? event.delta ?? event.transcript ?? entry.transcript;
        return;
      }
      if (event.type === 'conversation.item.input_audio_transcription.completed') {
        entry.transcript = event.text ?? event.transcript ?? entry.transcript;
        if (entry.transcript?.trim() && record && entry.chatId && entry.sessionId) {
          void record({
            meetingId: entry.meetingId,
            chatId: entry.chatId,
            sessionId: entry.sessionId,
            role: 'user',
            text: entry.transcript,
            key: `meeting:${entry.meetingId}:input:${event.question_id ?? entry.inputKey ?? Date.now()}`,
          }).catch(error => logger.warn(`feishu-meeting-voice: transcript sync failed (${safeError(error)})`));
        }
        return;
      }
      if (event.type === 'response.output_audio.started') {
        // Audio deltas may omit response_id. Always bind them to the most
        // recently started response, including one that must be suppressed.
        entry.currentResponse = event.response_id ?? entry.currentResponse;
        if (!responseAllowed(entry, event)) {
          suppressResponse(entry, event);
          return;
        }
        entry.speaking = true;
        return;
      }
      if (event.type === 'response.output_audio.delta') {
        if (!responseAllowed(entry, event)) return;
        const encoded = event.audio ?? event.delta;
        if (typeof encoded !== 'string') return;
        const chunk = Buffer.from(encoded, 'base64');
        enqueueOutput(entry, float32LeToPcm16Le(chunk));
        return;
      }
      if (['response.output_audio.done', 'response.done'].includes(event.type)) {
        if (!responseAllowed(entry, event)) {
          suppressResponse(entry, event);
          return;
        }
        entry.speaking = false;
        // Some provider sessions omit or substantially delay response.done.
        // Audio completion is sufficient to release backend results that were
        // deferred behind this user-facing reply.
        entry.responsePermit = false;
        const turn = entry.responseTurns.get(event.response_id ?? entry.currentResponse) ?? entry.responseTurn;
        if (turn) turn.closed = true;
        if (entry.recoveredTranscriptActive) {
          entry.recoveredTranscriptActive = null;
          queueMicrotask(() => flushRecoveredTranscript(entry));
        }
        flushToolResults(entry);
      }
      if (['response.output_text.delta', 'response.output_text.done'].includes(event.type)) {
        if (!responseAllowed(entry, event)) return;
        const responseId = event.response_id ?? entry.currentResponse ?? 'response';
        const text = event.type.endsWith('.delta')
          ? event.delta ?? event.text ?? ''
          : event.text ?? event.delta ?? '';
        const prior = entry.replies.get(responseId) ?? '';
        const reply = event.type.endsWith('.delta')
          ? prior + text
          : (text && (!prior || text.startsWith(prior)) ? text : prior);
        if (event.type.endsWith('.delta') && hasRepeatedSpeech(reply)) {
          // #region debug-point D:repeat-detected
          if (process.env.DEBUG_SESSION_ID === 'voice-repeat-loop') void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: 'D', location: 'meeting-voice-bridge:repeat-detector', msg: '[DEBUG] repeated text detected', data: { meetingId: entry.meetingId, responseId, reply: reply.slice(-500), queuedBytes: entry.output.length, providerCounts: entry.debugProviderEvents?.get(responseId) }, ts: now() }) }).catch(() => {});
          // #endregion
          metrics.repeatedResponses++;
          entry.blockedResponseIds.add(responseId);
          entry.responsePermit = false;
          const turn = entry.responseTurns.get(responseId) ?? entry.responseTurn;
          if (turn) turn.closed = true;
          clearOutput(entry);
          voice.interrupt();
          logger.warn(`feishu-meeting-voice: stopped repeated speech ${responseId}`);
          return;
        }
        entry.replies.set(responseId, reply);
        if (event.type.endsWith('.done')) {
          if (reply?.trim() && record && entry.chatId && entry.sessionId) {
            void record({
              meetingId: entry.meetingId,
              chatId: entry.chatId,
              sessionId: entry.sessionId,
              role: 'assistant',
              text: reply,
              key: `meeting:${entry.meetingId}:reply:${responseId}`,
            }).catch(error => logger.warn(`feishu-meeting-voice: reply sync failed (${safeError(error)})`));
          }
          if (reply?.trim() && publish) {
            void publish({
              meetingId: entry.meetingId,
              text: reply,
              key: `meeting-reply:${entry.meetingId}:${responseId}`,
            }).catch(error => logger.warn(`feishu-meeting-voice: meeting reply publish failed (${safeError(error)})`));
          }
        }
      }
      if (event.type === 'response.function_call_arguments.done' && delegate) {
        void handleDelegation(entry, event, generation);
      }
    });
  };

  const handleDelegation = async (entry, event, generation) => {
    const items = (Array.isArray(event.items) ? event.items : [event.items]).filter(Boolean);
    const results = [];
    const turn = entry.inputTurn;
    let accepted = false;
    for (const item of items) {
      if (entry.stopped || generation !== entry.generation) break;
      if (item?.name !== 'delegate_harness' || typeof item.call_id !== 'string' || entry.returned.has(item.call_id)) continue;
      entry.returned.add(item.call_id);
      metrics.delegationCallsReceived++;
      // #region debug-point A:delegation-input
      if (process.env.DEBUG_SESSION_ID === 'spontaneous-delegation') void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: 'A', msg: '[DEBUG] delegation received', data: { inputKey: entry.inputKey ?? null, priorDelegations: metrics.delegatedTasks, responsePermit: entry.responsePermit }, ts: now() }) }).catch(() => {});
      // #endregion
      const allowed = turn && !turn.consumed && !turn.closed &&
        turn === entry.inputTurn && responseAllowed(entry, event) && entry.responseTurn === turn;
      // #region debug-point B:delegation-admission
      if (process.env.DEBUG_SESSION_ID === 'spontaneous-delegation') void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'post-fix', hypothesisId: 'B', msg: '[DEBUG] delegation admission', data: { turn: turn?.id ?? null, allowed: Boolean(allowed), consumed: turn?.consumed ?? false, closed: turn?.closed ?? false }, ts: now() }) }).catch(() => {});
      // #endregion
      if (!allowed) {
        metrics.delegationCallsBlocked++;
        results.push({
          call_id: item.call_id, role: 'tool',
          content: [{ type: 'input_text', text: JSON.stringify({
            status: 'not_submitted', reason: 'NO_NEW_USER_INPUT',
            instruction: '没有尚未处理的新用户输入。不要再次调用工具，不要把后台建议视作用户确认；等待用户提出新要求。',
          }) }],
        });
        continue;
      }
      // Consume synchronously, before TTS/record/delegate awaits: different call
      // IDs, batches and reentrant callbacks still represent the same request.
      turn.consumed = true;
      accepted = true;
      let stage = 'arguments';
      let result;
      let taskDescription = '';
      try {
        const args = typeof item.arguments === 'string' ? JSON.parse(item.arguments) : item.arguments;
        if (typeof args?.task !== 'string' || !args.task.trim()) throw new Error('INVALID_DELEGATED_TASK');
        taskDescription = args.task.trim();
        entry.activeDelegations.set(item.call_id, taskDescription);
        updateContext(entry);
        // The provider's function-call response is not the final answer. Only
        // the dedicated acknowledgement may speak before the backend settles.
        const responseId = event.response_id ?? entry.currentResponse;
        if (responseId) {
          entry.blockedResponseIds.add(responseId);
          entry.currentResponse = responseId;
        }
        entry.responsePermit = false;
        clearOutput(entry);
        if (speak && typeof args.acknowledgement === 'string') {
          // #region debug-point D:ack-start
          if (process.env.DEBUG_SESSION_ID === 'meeting-response-delay') void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: 'D', location: 'meeting-voice-bridge:ack-start', msg: '[DEBUG] acknowledgement TTS start', data: { meetingId: entry.meetingId, callId: item.call_id }, ts: now() }) }).catch(() => {});
          // #endregion
          const signal = entry.ackController.signal;
          // #region debug-point D:ack-first-audio
          let debugAckAudioReported = false;
          // #endregion
          try {
            const acknowledgement = await speak(args.acknowledgement, signal, chunk => {
              if (!signal.aborted && !entry.stopped && generation === entry.generation) {
                // #region debug-point D:ack-first-audio
                if (process.env.DEBUG_SESSION_ID === 'meeting-response-delay' && !debugAckAudioReported) { debugAckAudioReported = true; void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'post-fix', hypothesisId: 'D', location: 'meeting-voice-bridge:ack-first-audio', msg: '[DEBUG] first acknowledgement audio', data: { meetingId: entry.meetingId, callId: item.call_id, upstreamAvailable: entry.upstreamAvailable, queuedOutputMs: entry.output.length / 48 }, ts: now() }) }).catch(() => {}); }
                // #endregion
                enqueueOutput(entry, chunk);
              }
            });
            if (Buffer.isBuffer(acknowledgement) &&
                !signal.aborted && !entry.stopped && generation === entry.generation) {
              enqueueOutput(entry, acknowledgement);
            }
          } catch (error) {
            if (!signal.aborted) logger.warn(`feishu-meeting-voice: acknowledgement failed (${safeError(error)})`);
          }
          // #region debug-point D:ack-finish
          if (process.env.DEBUG_SESSION_ID === 'meeting-response-delay') void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: 'D', location: 'meeting-voice-bridge:ack-finish', msg: '[DEBUG] acknowledgement TTS finished', data: { meetingId: entry.meetingId, callId: item.call_id }, ts: now() }) }).catch(() => {});
          // #endregion
          stage = 'acknowledgement_record';
          if (record && entry.chatId && entry.sessionId) await record({
            meetingId: entry.meetingId,
            chatId: entry.chatId,
            sessionId: entry.sessionId,
            role: 'assistant',
            text: args.acknowledgement,
            key: `meeting:${entry.meetingId}:ack:${item.call_id}`,
            purpose: 'acknowledgement',
          });
        }
        const documents = [...entry.activeDocuments.values()];
        const taskText = documents.length
          ? `会议当前正在共享以下飞书 PRD/文档，请先按 URL 读取正文，再处理用户请求。不要只根据标题推断。\n${documents.map(document =>
            `- ${document.title || '未命名文档'}：${document.url}`).join('\n')}\n\n语音助手委派任务：${args.task}`
          : args.task;
        metrics.delegatedTasks++;
        stage = 'delegate';
        const task = await delegate({
          meetingId: entry.meetingId,
          chatId: entry.chatId,
          sessionId: entry.sessionId,
          text: taskText,
          key: `meeting:${entry.meetingId}:${item.call_id}`,
          inputTurnId: `${entry.generation}:${turn.id}`,
        });
        if (['queued', 'running'].includes(task.status)) throw new Error('DELEGATE_RETURNED_BEFORE_TERMINAL');
        metrics.completedTasks++;
        result = {
          status: task.status,
          taskId: task.id,
          result: task.result?.slice(0, 12000),
          instruction: '后台任务已进入终态。立即基于 result 简短总结；不得再说仍在处理、等待结果或尚未完成。',
        };
      } catch (error) {
        metrics.delegationFailures++;
        metrics.lastDelegationFailureAt = now();
        metrics.lastDelegationFailureStage = stage;
        // Record the stage without logging task contents or upstream credentials.
        logger.warn(`feishu-meeting-voice: delegation failed at ${stage}`);
        result = {
          status: 'failed',
          error: safeError(error),
          instruction: '后台任务已进入失败终态。只说明实际错误；不得说仍在处理或等待结果。',
        };
      } finally {
        entry.activeDelegations.delete(item.call_id);
        updateContext(entry);
      }
      results.push({
        call_id: item.call_id,
        role: 'tool',
        content: [{ type: 'input_text', text: JSON.stringify(result) }],
      });
    }
    if (!entry.stopped && generation === entry.generation && results.length) {
      // Results grant permission to summarize, never permission to delegate.
      // A late result waits for a newer user turn to finish instead of being
      // lost or taking over that turn's response permit.
      if (accepted) deliverToolResults(entry, results, turn);
      else entry.voice?.send({ type: 'conversation.item.create', items: results });
    }
  };

  const start = ({ meetingId, chatId, sessionId, ownerOpenId }) => {
    if (sessions.has(meetingId)) return;
    const entry = {
      meetingId,
      chatId,
      sessionId,
      ownerOpenId,
      startedAt: now(),
      voice: null,
      ready: false,
      stopped: false,
      generation: 0,
      reconnectTimer: null,
      inputTimer: null,
      input: Buffer.alloc(0),
      outputTimer: null,
      output: Buffer.alloc(0),
      speaking: false,
      greeted: false,
      upstreamAvailable: false,
      resampler: createPcm24To16Resampler(),
      activeDocuments: new Map(),
      activeDelegations: new Map(),
      pendingToolResults: [],
      returned: new Set(),
      replies: new Map(),
      transcript: '',
      inputKey: null,
      inputTurn: null,
      turnSequence: 0,
      inputQuestionIds: new Set(),
      responseTurns: new Map(),
      responseTurn: null,
      currentResponse: null,
      responsePermit: false,
      permittedResponseId: null,
      blockedResponseIds: new Set(),
      blockingUnknownResponse: false,
      ackController: new AbortController(),
      transcriptIds: new Set(),
      pendingTranscripts: [],
      recoveredTranscriptActive: null,
      providerUnavailableAt: now(),
      recoveryWindow: null,
      vadSpeech: false,
      candidateSpeechMs: 0,
      silenceMs: 0,
      noiseRms: 40,
      preRoll: Buffer.alloc(0),
      commitPending: false,
    };
    sessions.set(meetingId, entry);
    metrics.voiceSessions = sessions.size;
    connectVoice(entry);
  };

  const audio = event => {
    const entry = sessions.get(event.meetingId);
    if (!entry) return;
    metrics.meetingInputFrames++;
    metrics.meetingInputBytes += event.delta?.length ?? 0;
    if (
      event.format?.encoding !== 's16le'
      || event.format?.sampleRate !== 24000
      || !Buffer.isBuffer(event.delta)
    ) {
      metrics.droppedInputFrames++;
      return;
    }
    if (!entry.ready || !entry.voice) {
      metrics.droppedInputFrames++;
      return;
    }
    const converted = entry.resampler.push(event.delta);
    if (!converted.length) return;
    if (localVadEnabled) {
      let squareSum = 0;
      for (let offset = 0; offset < event.delta.length; offset += 2) {
        const sample = event.delta.readInt16LE(offset);
        squareSum += sample * sample;
      }
      const rms = Math.sqrt(squareSum / (event.delta.length / 2));
      const threshold = Math.max(vadMinimumRms, entry.noiseRms * 3);
      metrics.lastInputRms = Math.round(rms);
      if (rms >= threshold) {
        entry.lastSpeechAt = now();
        // Speech resumed before the final buffered frame was sent.
        entry.commitPending = false;
      } else if (entry.commitPending) {
        // The turn already contains the required trailing silence. Keep its
        // end fixed so continuous meeting silence cannot prevent a commit.
        return;
      }
      if (!entry.vadSpeech) {
        const maxPreRollBytes = Math.round(16_000 * 2 * Math.max(vadPreRollMs, bargeInSpeechMs) / 1000);
        entry.preRoll = Buffer.concat([entry.preRoll, converted]).subarray(-maxPreRollBytes);
        if (rms < threshold) {
          entry.candidateSpeechMs = 0;
          entry.noiseRms = entry.noiseRms * 0.95 + rms * 0.05;
          return;
        }
        entry.candidateSpeechMs += event.delta.length / 48;
        // While replying, require sustained speech before clearing playback.
        // Keep the candidate PCM so accepting a barge-in preserves its onset.
        if ((entry.speaking || entry.output.length || entry.outputAudibleUntil > now())
            && entry.candidateSpeechMs < bargeInSpeechMs) return;
        entry.candidateSpeechMs = 0;
        entry.vadSpeech = true;
        entry.silenceMs = 0;
        entry.commitPending = false;
        clearOutput(entry);
        entry.voice.interrupt();
        entry.ackController.abort();
        entry.ackController = new AbortController();
        beginInputTurn(entry);
        entry.voice.send({ type: 'input_audio_unmute.commit' });
        metrics.vadStarts++;
        // #region debug-point A:vad-start
        if (process.env.DEBUG_SESSION_ID === 'meeting-response-delay') void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: 'A', location: 'meeting-voice-bridge:vad-start', msg: '[DEBUG] voice activity started', data: { meetingId: entry.meetingId }, ts: now() }) }).catch(() => {});
        // #endregion
        entry.input = entry.preRoll;
        entry.preRoll = Buffer.alloc(0);
        startInputClock(entry);
      } else {
        entry.input = entry.input.length ? Buffer.concat([entry.input, converted]) : converted;
      }
      if (rms < threshold) entry.silenceMs += event.delta.length / 48;
      else entry.silenceMs = 0;
      // #region debug-point A:silence-ready
      if (process.env.DEBUG_SESSION_ID === 'meeting-response-delay' && entry.silenceMs >= vadSilenceMs && !entry.commitPending) void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: 'A', location: 'meeting-voice-bridge:silence-ready', msg: '[DEBUG] silence threshold reached', data: { meetingId: entry.meetingId, queuedMs: entry.input.length / 32, silenceMs: entry.silenceMs }, ts: now() }) }).catch(() => {});
      // #endregion
      if (entry.silenceMs >= vadSilenceMs) entry.commitPending = true;
      return;
    }
    entry.input = entry.input.length ? Buffer.concat([entry.input, converted]) : converted;
  };

  const upstreamState = event => {
    const entry = sessions.get(event.meetingId);
    if (!entry) return;
    entry.upstreamAvailable = event.available;
    if (entry.upstreamAvailable) scheduleOutput(entry);
    else {
      clearTimeout(entry.outputTimer);
      entry.outputTimer = null;
      entry.nextOutputAt = null;
    }
  };

  const activity = event => {
    const entry = sessions.get(event.meetingId);
    if (!entry) return;
    if (applyMeetingActivity(entry.activeDocuments, event)) {
      metrics.activeSharedDocuments = [...sessions.values()]
        .reduce((sum, session) => sum + session.activeDocuments.size, 0);
      updateContext(entry);
    }
    for (const item of event.payload?.transcript_received_items ?? []) {
      metrics.transcriptEvents++;
      const sentenceId = typeof item?.sentence_id === 'string' ? item.sentence_id : '';
      const text = typeof item?.text === 'string' ? item.text.trim() : '';
      const endedAt = transcriptTime(item?.end_time_ms);
      if (!sentenceId || !text ||
          openIdOf(item.speaker) !== entry.ownerOpenId ||
          !Number.isFinite(endedAt) || endedAt < entry.startedAt - 2000) {
        metrics.transcriptIgnored++;
        continue;
      }
      if (entry.transcriptIds.has(sentenceId)) {
        metrics.transcriptDuplicates++;
        continue;
      }
      entry.transcriptIds.add(sentenceId);
      if (entry.transcriptIds.size > 500) entry.transcriptIds.delete(entry.transcriptIds.values().next().value);
      metrics.transcriptCommits++;
      metrics.lastTranscriptCommitDelayMs = Math.max(0, now() - endedAt);
      const recoveryWindow = entry.recoveryWindow;
      const providerUnavailable = !entry.ready || !entry.voice;
      const missedByProvider = providerUnavailable
        ? entry.providerUnavailableAt != null && endedAt >= entry.providerUnavailableAt
        : recoveryWindow && endedAt >= recoveryWindow.from && endedAt <= recoveryWindow.to;
      if (missedByProvider) {
        if (entry.pendingTranscripts.length >= 20) {
          entry.pendingTranscripts.shift();
          metrics.transcriptRecoveriesDropped++;
        }
        entry.pendingTranscripts.push({ sentenceId, text, endedAt });
        metrics.transcriptRecoveriesQueued++;
        flushRecoveredTranscript(entry);
      }
    }
  };

  const stop = (meetingId) => {
    const entry = sessions.get(meetingId);
    if (!entry) return;
    sessions.delete(meetingId);
    entry.stopped = true;
    entry.generation++;
    clearTimeout(entry.reconnectTimer);
    clearInterval(entry.inputTimer);
    clearOutput(entry);
    entry.input = Buffer.alloc(0);
    entry.pendingTranscripts.length = 0;
    entry.recoveredTranscriptActive = null;
    entry.resampler.reset();
    entry.ackController.abort();
    entry.voice?.close();
    metrics.voiceSessions = sessions.size;
    metrics.activeSharedDocuments = [...sessions.values()]
      .reduce((sum, session) => sum + session.activeDocuments.size, 0);
    logger.info(`feishu-meeting-voice: stopped ${meetingId}`);
  };

  const status = () => ({
    ...metrics,
    voiceSessions: sessions.size,
    voiceReadySessions: [...sessions.values()].filter(entry => entry.ready).length,
    delegationEnabledSessions: [...sessions.values()]
      .filter(entry => Boolean(delegate && entry.chatId && entry.sessionId)).length,
    queuedOutputBytes: [...sessions.values()].reduce((sum, entry) => sum + entry.output.length, 0),
    queuedInputMs: Math.round([...sessions.values()].reduce((sum, entry) => sum + entry.input.length / 32, 0)),
  });
  const dispose = () => {
    for (const meetingId of [...sessions.keys()]) stop(meetingId);
  };
  return { start, stop, audio, upstreamState, activity, status, dispose };
}
