import { SpeechStream } from './speech-stream.mjs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DoubaoAudio, loadVoiceConfig } from './doubao.mjs';
import { Dialogue } from './dialogue.mjs';
import { VoiceController, VoiceError, parseCommand } from './controller.mjs';

export const name = 'voice-extension';
export const inject = ['connection', 'sessionController', 'agents', 'llm'];

/** Mount only through a dsh profile. All routes inherit Harness authentication. */
export async function apply(ctx, config) {
  if (!config || typeof config.workspace !== 'string' || !config.workspace.startsWith('/')) throw new Error('voice-extension requires an absolute workspace');
  for (const key of ['maxSessions', 'maxRequests', 'maxTextChars'])
    if (!Number.isSafeInteger(config[key]) || config[key] < 1) throw new Error(`voice-extension requires positive ${key}`);
  const backend = {
    async attach(id) {
      if (typeof id !== 'string' || !/^session-[A-Za-z0-9-]+$/.test(id)) throw new VoiceError('INVALID_SESSION');
      const result = await ctx.sessionController.resolveAgent(id);
      if ('error' in result) throw new VoiceError('SESSION_UNAVAILABLE', 404);
      if (config.dialogueProvider && config.dialogueModel) {
        await ctx.sessionController.selectModel({
          sessionId: result.agent.session.id,
          provider: config.dialogueProvider,
          model: config.dialogueModel,
          reasoningEffort: 'low',
        });
      }
      return result.agent.session.id;
    },
    async create() {
      const sessionId = (await ctx.sessionController.create({ cwd: resolve(config.workspace), agentPreset: 'standard' })).sessionId;
      if (config.dialogueProvider && config.dialogueModel) {
        await ctx.sessionController.selectModel({
          sessionId,
          provider: config.dialogueProvider,
          model: config.dialogueModel,
          reasoningEffort: 'low',
        });
      }
      return sessionId;
    },
    status(id) {
      const agent = ctx.agents.get(id);
      if (!agent) throw new VoiceError('TASK_NOT_LIVE', 409);
      return { running: agent.status === 'running', queued: agent.inbox.nextTurn.length, steering: agent.inbox.nextStep.length };
    },
    async prompt(sessionId, requestId, mode, text) {
      await ctx.sessionController.prompt({ sessionId, requestId, mode, content: [{ type: 'text', text }] }, new AbortController().signal);
    },
    async cancel(id) {
      const agent = ctx.agents.get(id);
      if (!agent) throw new VoiceError('TASK_NOT_LIVE', 409);
      // This plugin controls the session explicitly bound by the authenticated UI. Explicit task cancellation
      // clears both queues in the same synchronous Agent operation.
      agent.cancel({ kind: 'user' }, { keepInbox: false });
    },
  };
  const controller = new VoiceController(backend, config);
  const voiceConfig = await loadVoiceConfig(config.providerConfig);
  const audio = voiceConfig ? new DoubaoAudio(voiceConfig) : null;
  const dialogue = new Dialogue(ctx, config);
  const operations = new Map();
  const interrupt = id => { const op = operations.get(id); op?.abort(); operations.delete(id); };
  const operation = (id, signal) => { interrupt(id); const abort = new AbortController(); operations.set(id, abort); return AbortSignal.any([signal, abort.signal, AbortSignal.timeout(45000)]); };
  const sweep = setInterval(() => audio?.sweep(), 5000); sweep.unref();
  ctx.on('dispose', () => { clearInterval(sweep); audio?.dispose(); for (const id of operations.keys()) interrupt(id); });
  const requireAudio = () => { if (!audio) throw new VoiceError('AUDIO_NOT_CONFIGURED', 503); return audio; };
  const sessionBody = async req => { const value = await req.json(); controller.get(value?.voiceSessionId); return value; };
  const closeVoiceSession = async id => {
    interrupt(id);
    audio?.close(id);
    dialogue.close(id);
    return controller.close(id);
  };
  ctx.on('feishu/session-changed', ({ previousSessionId }) => {
    for (const id of controller.idsForTask(previousSessionId)) {
      void closeVoiceSession(id).catch(() => {});
    }
  }, { global: true });
  ctx.on('dispose', () => controller.dispose());
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    for (const state of controller.sessions.values()) if (state.taskId === agent.session.id) {
      state.speechStream ??= new SpeechStream({ firstChars: 32 }); state.speechStream.frame(frame);
    }
  }, { global: true });
  ctx.on('session/event', (session, event) => {
    const observed = { type: event.type, seq: event.seq, time: event.time };
    if (event.type === 'turn/end') observed.outcome = event.data.reason.kind;
    if (event.type === 'tool/call') observed.tool = event.data.name;
    if (event.type === 'assistant/message') {
      const content = event.data.message?.content ?? event.data.content;
      if (Array.isArray(content)) { const state = [...controller.sessions.values()].find(x => x.taskId === session.id); if (state) { const text = content.filter(x => x.type === 'text').map(x => x.text).join(''); state.result = text.slice(-8000);  } }
    }
    // Progress intentionally excludes arguments, reasoning, and credentials.
    if (['turn/start', 'turn/end', 'step/start', 'tool/call', 'tool/result'].includes(event.type)) controller.observe(session.id, observed);
  }, { global: true });

  const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
  const routes = [
    ['/api/voice/capabilities', 'GET', async () => json({ version: 1, audio: { configured: !!audio, provider: 'doubao' }, dialogue: { configured: !!config.dialogueModel }, taskControl: true })],
    ['/api/voice/audio/open', 'POST', async req => { const v = await sessionBody(req); return json(await requireAudio().open(v.voiceSessionId)); }],
    ['/api/voice/audio/push', 'POST', async req => {
      const id = new URL(req.url).searchParams.get('id'); controller.get(id);
      const data = Buffer.from(await req.arrayBuffer());
      return json(requireAudio().push(id, data));
    }],
    ['/api/voice/interrupt', 'POST', async req => { const v = await sessionBody(req); interrupt(v.voiceSessionId); controller.get(v.voiceSessionId).speechStream?.interrupt(); return json({ stopped: true }); }],
    ['/api/voice/dialogue', 'POST', async req => {
      const v = await sessionBody(req);
      if (typeof v.text !== 'string' || !v.text.trim() || v.text.length > 16000) throw new VoiceError('INVALID_TEXT');
      const state = controller.get(v.voiceSessionId);
      return json(await dialogue.decide(v.voiceSessionId, v.text, { ...controller.status(v.voiceSessionId), result: state.result ?? '' }, operation(v.voiceSessionId, req.signal)));
    }],
    ['/api/voice/speak', 'POST', async req => {
      const v = await sessionBody(req);
      if (typeof v.text !== 'string' || !v.text.trim() || v.text.length > 1000) throw new VoiceError('INVALID_TEXT');
      const response = await requireAudio().speak(v.text, operation(v.voiceSessionId, req.signal));
      return new Response(response.body, { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' } });
    }],
    ['/api/voice/open', 'POST', async req => {
      const v = await req.json();
      if (!v || Object.keys(v).some(k => k !== 'taskSessionId') || (v.taskSessionId !== undefined && typeof v.taskSessionId !== 'string')) throw new VoiceError('INVALID_SESSION');
      if (v.taskSessionId) {
        for (const id of controller.idsForTask(v.taskSessionId)) {
          await closeVoiceSession(id);
        }
      }
      const opened = await controller.open(v.taskSessionId);
      return json(opened);
    }],
    ['/api/voice/replies', 'GET', async req => {
      const url = new URL(req.url);
      const state = controller.get(url.searchParams.get('id'));
      const after = Number(url.searchParams.get('after') ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) throw new VoiceError('INVALID_CURSOR');
      return json({ ...(state.speechStream?.read(after) ?? { replies: [] }), running: controller.status(state.id).running });
    }],
    ['/api/voice/status', 'GET', async req => json(controller.status(new URL(req.url).searchParams.get('id')))],
    ['/api/voice/command', 'POST', async req => json(await controller.command(parseCommand(await req.json(), config.maxTextChars)))],
    ['/api/voice/close', 'POST', async req => {
      const value = await req.json();
      if (!value || typeof value.voiceSessionId !== 'string' || Object.keys(value).length !== 1) throw new VoiceError('INVALID_CLOSE');
      return json(await closeVoiceSession(value.voiceSessionId));
    }],
  ];
  for (const [path, file, type] of [
    ['/api/voice', '../public/index.html', 'text/html; charset=utf-8'],
    ['/api/voice/native-session.mjs', '../public/native-session.mjs', 'text/javascript; charset=utf-8'],
    ['/api/voice/audio.mjs', '../public/audio.mjs', 'text/javascript; charset=utf-8'],
    ['/api/voice/capture.mjs', '../public/capture.mjs', 'text/javascript; charset=utf-8'],
    ['/api/voice/voice-ui.mjs', '../public/voice-ui.mjs', 'text/javascript; charset=utf-8'],
    ['/api/voice/app.mjs', '../public/app.mjs', 'text/javascript; charset=utf-8'],
    ['/api/voice/style.css', '../public/style.css', 'text/css; charset=utf-8'],
    ['/api/voice/conversation.mjs', './conversation.mjs', 'text/javascript; charset=utf-8'],
    ['/api/voice/client.mjs', './client.mjs', 'text/javascript; charset=utf-8'],
  ]) routes.push([path, 'GET', async () => new Response(await readFile(new URL(file, import.meta.url)), { headers: {
    'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  } })]);
  for (const [path, method, handler] of routes) ctx.effect(() => ctx.connection.fetch.register({
    path, methods: [method], requestBody: 'buffered',
    fetch: async request => {
      try { return await handler(request); }
      catch (error) {
        if (error instanceof VoiceError) return json({ error: error.code }, error.status);
        if (error instanceof SyntaxError) return json({ error: 'INVALID_JSON' }, 400);
        return json({ error: 'VOICE_OPERATION_FAILED' }, 500);
      }
    },
  }));
}
