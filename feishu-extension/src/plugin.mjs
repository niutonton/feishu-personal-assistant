import { randomUUID, createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import * as lark from '@larksuiteoapi/node-sdk';
import { DoubaoAudio, loadVoiceConfig } from '../../voice-core/src/doubao-audio.mjs';
import { markdownToSpeech } from '../../voice-core/src/markdown-speech.mjs';
import {
  opusToPcm,
  pcmDurationMs,
  pcmToOpus,
  readBoundedStream,
  readTtsPcm,
  streamTtsPcm,
  transcribePcm,
} from './audio.mjs';
import {
  KeyedSerialQueue,
  ResponseTracker,
  VoiceTurnMirror,
  normalizeIncomingMessage,
  normalizeState,
  rememberMessage,
  splitText,
} from './core.mjs';
import { cardCommand, findSession, historyCard, listCard, parseSessionCommand, sessionLabel, touchSession, visibleMessages } from './sessions.mjs';
import { generateAcknowledgement, acknowledgeThenSubmit } from './acknowledgement.mjs';
import {
  authorizationRequestCard,
  authorizationReviewCard,
  parseAuthorizationCommand,
} from './authorization.mjs';
import { readGroupContext } from './group-context.mjs';
import { replyCards } from './reply-card.mjs';
import { installNative } from './native.mjs';
import { createMeetingLifecycle } from './meeting-lifecycle.mjs';
import { createMeetingRealtimeManager } from './meeting-realtime.mjs';
import { createMeetingVoiceBridge } from './meeting-voice-bridge.mjs';
import { sendMeetingMessage, splitMeetingText } from './meeting-message.mjs';
import { createPersonResolver } from './person-resolver.mjs';
import { createQuickMeetings, quickMeetingCard } from './quick-meeting.mjs';
import { quickMeetingFailure } from './meeting-reservation.mjs';

export const name = 'feishu-extension';
export const inject = ['approval', 'connection', 'sessionController', 'llm', 'credentials', 'webServer'];

const safeError = error => {
  const name = error instanceof Error ? error.name : 'Error';
  const code = typeof error?.code === 'string' || typeof error?.code === 'number' ? ` (${String(error.code)})` : '';
  return `${name}${code}`;
};

async function loadJson(path, label) {
  let value;
  try {
    value = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error(`feishu-extension could not read valid ${label} JSON`);
  }
  return value;
}

function validateConfig(config) {
  if (!config || typeof config.workspace !== 'string' || !config.workspace.startsWith('/')) {
    throw new Error('feishu-extension requires an absolute workspace');
  }
  for (const key of ['credentialsPath', 'statePath']) {
    if (typeof config[key] !== 'string' || !config[key].startsWith('/')) {
      throw new Error(`feishu-extension requires an absolute ${key}`);
    }
  }
  for (const key of [
    'maxTextChars',
    'maxReplyChars',
    'maxRecentMessages',
    'responseTimeoutMs',
    'maxAudioBytes',
    'maxAudioDurationMs',
    'maxVoiceReplyChars',
  ]) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 1) {
      throw new Error(`feishu-extension requires positive ${key}`);
    }
  }
  if (typeof config.voiceProviderConfig !== 'string' || !config.voiceProviderConfig.startsWith('/')) {
    throw new Error('feishu-extension requires an absolute voiceProviderConfig');
  }
  if (config.userCliConfigDir !== undefined
      && (typeof config.userCliConfigDir !== 'string' || !config.userCliConfigDir.startsWith('/'))) {
    throw new Error('feishu-extension userCliConfigDir must be absolute');
  }
  if (config.userCliProfile !== undefined
      && (typeof config.userCliProfile !== 'string' || !config.userCliProfile.trim())) {
    throw new Error('feishu-extension userCliProfile must be a non-empty string');
  }
  if (config.allowedOpenIds !== undefined && !Array.isArray(config.allowedOpenIds)) {
    throw new Error('feishu-extension allowedOpenIds must be an array');
  }
  if (config.meetingOwnerOpenId !== undefined && !/^ou_[A-Za-z0-9]+$/.test(config.meetingOwnerOpenId)) {
    throw new Error('feishu-extension meetingOwnerOpenId must be an Open ID');
  }
  if (config.meetingChatId !== undefined && !/^oc_[A-Za-z0-9]+$/.test(config.meetingChatId)) {
    throw new Error('feishu-extension meetingChatId must be a chat ID');
  }
  if ((config.meetingOwnerOpenId === undefined) !== (config.meetingChatId === undefined)) {
    throw new Error('feishu-extension meetingOwnerOpenId and meetingChatId must be configured together');
  }
  if (config.workbenchBaseUrl !== undefined) {
    let url;
    try { url = new URL(config.workbenchBaseUrl); } catch {}
    if (!url || !['http:', 'https:'].includes(url.protocol)) {
      throw new Error('feishu-extension workbenchBaseUrl must be an HTTP(S) URL');
    }
  }
  if ((config.agentProvider === undefined) !== (config.agentModel === undefined)) {
    throw new Error('feishu-extension agentProvider and agentModel must be configured together');
  }
  if (
    config.agentProvider !== undefined
    && (typeof config.agentProvider !== 'string' || !config.agentProvider || typeof config.agentModel !== 'string' || !config.agentModel)
  ) {
    throw new Error('feishu-extension agentProvider and agentModel must be non-empty strings');
  }
  if (config.agentReasoningEffort !== undefined && !['low', 'medium', 'high'].includes(config.agentReasoningEffort)) {
    throw new Error('feishu-extension agentReasoningEffort must be low, medium, or high');
  }
  for (const key of ['maxGroupContextMessages', 'maxGroupContextChars']) {
    if (config[key] !== undefined && (!Number.isSafeInteger(config[key]) || config[key] < 1)) {
      throw new Error(`feishu-extension ${key} must be a positive integer`);
    }
  }
}

export async function apply(ctx, config) {
  validateConfig(config);
  const credentials = await loadJson(config.credentialsPath, 'credentials');
  if (typeof credentials.appId !== 'string' || typeof credentials.appSecret !== 'string') {
    throw new Error('feishu-extension credentials require appId and appSecret');
  }
  const administratorOpenIds = new Set([
    ...(Array.isArray(credentials.allowedOpenIds) ? credentials.allowedOpenIds : []),
    ...(config.allowedOpenIds ?? []),
  ].filter(value => typeof value === 'string' && value.startsWith('ou_')));
  let state;
  try {
    state = normalizeState(await loadJson(config.statePath, 'state'), config.maxRecentMessages);
  } catch {
    state = normalizeState(undefined, config.maxRecentMessages);
  }
  const allowedOpenIds = new Set([...administratorOpenIds, ...state.approvedOpenIds]);
  await mkdir(dirname(config.statePath), { recursive: true });
  let saveTail = Promise.resolve();
  const saveState = () => {
    saveTail = saveTail.catch(() => undefined).then(async () => {
      const temporary = `${config.statePath}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      await chmod(temporary, 0o600);
      await rename(temporary, config.statePath);
    });
    return saveTail;
  };
  await saveState();

  const client = new lark.Client({
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    appType: lark.AppType.SelfBuild,
    domain: lark.Domain.Feishu,
    loggerLevel: lark.LoggerLevel.warn,
  });
  const resolvePeople = config.userCliConfigDir
    ? createPersonResolver({
      configDir: config.userCliConfigDir,
      profile: config.userCliProfile,
      logger: ctx.logger,
    })
    : async () => [];
  let botOpenId = typeof credentials.botOpenId === 'string' && credentials.botOpenId.startsWith('ou_')
    ? credentials.botOpenId
    : undefined;
  if (!botOpenId) {
    try {
      const botInfo = await client.request({ url: '/open-apis/bot/v3/info', method: 'GET' });
      if (botInfo?.code && botInfo.code !== 0) {
        throw Object.assign(new Error('FEISHU_BOT_INFO_FAILED'), { code: botInfo.code });
      }
      if (typeof botInfo?.bot?.open_id !== 'string' || !botInfo.bot.open_id.startsWith('ou_')) {
        throw new Error('FEISHU_BOT_OPEN_ID_MISSING');
      }
      botOpenId = botInfo.bot.open_id;
    } catch (error) {
      ctx.logger.error(`feishu-extension: bot identity unavailable; group messages will be ignored: ${safeError(error)}`);
    }
  }
  const voiceConfig = await loadVoiceConfig(config.voiceProviderConfig);
  const voiceAudio = new DoubaoAudio(voiceConfig);
  let ready = false;
  const ws = new lark.WSClient({
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    domain: lark.Domain.Feishu,
    loggerLevel: lark.LoggerLevel.warn,
    autoReconnect: true,
    handshakeTimeoutMs: 15000,
    wsConfig: { pingTimeout: 10 },
    onReady: () => {
      ready = true;
      ctx.logger.info('feishu-extension: long connection ready');
    },
    onReconnecting: () => ctx.logger.warn('feishu-extension: long connection reconnecting'),
    onReconnected: () => {
      ready = true;
      ctx.logger.info('feishu-extension: long connection restored');
    },
    onError: error => {
      ready = false;
      ctx.logger.error(`feishu-extension: long connection failed: ${safeError(error)}`);
    },
  });
  const queue = new KeyedSerialQueue();
  const execution = new KeyedSerialQueue();
  const deliveries = new KeyedSerialQueue();
  const tracker = new ResponseTracker(config.responseTimeoutMs);
  const acknowledgementContexts = new Map();
  const acknowledgementMetrics = [];
  const fastAck = config.fastAckEnabled === true;
  const groupContextLimits = {
    maxMessages: config.maxGroupContextMessages ?? 20,
    maxChars: config.maxGroupContextChars ?? 12000,
    ownAppId: credentials.appId,
  };
  const noteAck = metric => {
    acknowledgementMetrics.push(metric);
    if (acknowledgementMetrics.length > 20) acknowledgementMetrics.shift();
    ctx.logger.info(`feishu-extension: acknowledgement ${JSON.stringify(metric)}`);
  };

  const send = async (chatId, text, deliveryKey) => {
    const chunks = splitText(text, config.maxReplyChars);
    for (const [index, chunk] of chunks.entries()) {
      const result = await client.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'text',
          content: JSON.stringify({ text: chunk }),
          uuid: deliveryKey ? createHash('sha256').update(`${deliveryKey}:${index}`).digest('hex').slice(0, 32) : randomUUID(),
        },
      });
      if (result?.code && result.code !== 0) throw Object.assign(new Error('FEISHU_REPLY_FAILED'), { code: result.code });
    }
  };

  const sendReplyCards = async (chatId, text, deliveryKey) => {
    const cards = replyCards(text, config.maxReplyChars);
    for (const [index, card] of cards.entries()) {
      const result = await client.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content: JSON.stringify(card),
          uuid: deliveryKey
            ? createHash('sha256').update(`reply-card:${deliveryKey}:${index}`).digest('hex').slice(0, 32)
            : randomUUID(),
        },
      });
      if (result?.code && result.code !== 0) {
        throw Object.assign(new Error('FEISHU_REPLY_CARD_FAILED'), { code: result.code });
      }
    }
  };

  let quickMeetings = null;
  const sendQuickMeeting = async (incoming, fresh = false) => {
    if (incoming.chatType !== 'p2p') {
      await sendReplyCards(incoming.chatId, '请打开与我的私聊，点击“语音通话”，即可获取免日程会议入口。');
      return;
    }
    if (!quickMeetings) {
      await sendReplyCards(incoming.chatId, '会议语音尚未启用，请联系机器人维护者。');
      return;
    }
    try {
      if (meetingLifecycle.hasMeetingFor(incoming.openId)) {
        throw Object.assign(new Error('MEETING_ALREADY_ACTIVE'), { code: 'MEETING_ALREADY_ACTIVE' });
      }
      const sessionId = fresh ? await createSession(incoming.chatId) : await sessionFor(incoming.chatId);
      const call = await quickMeetings.prepare({
        openId: incoming.openId, chatId: incoming.chatId, sessionId,
      });
      await sendCard(incoming.chatId, quickMeetingCard(call), `quick-meeting:${incoming.messageId}`);
    } catch (error) {
      ctx.logger.warn(`feishu-quick-meeting: create failed (${error?.code ?? 'QUICK_MEETING_ERROR'})`);
      await sendReplyCards(incoming.chatId, quickMeetingFailure(error), `quick-meeting-error:${incoming.messageId}`);
    }
  };

  const sendAudio = async (chatId, text, { signal = AbortSignal.timeout(45000), uuid = randomUUID() } = {}) => {
    const response = await voiceAudio.speak(text, signal);
    const pcm = await readTtsPcm(response);
    signal.throwIfAborted();
    const duration = pcmDurationMs(pcm);
    const opus = await pcmToOpus(pcm);
    signal.throwIfAborted();
    const uploaded = await client.im.v1.file.create({
      data: {
        file_type: 'opus',
        file_name: `harness-${randomUUID()}.opus`,
        duration,
        file: opus,
      },
    });
    const fileKey = uploaded?.file_key ?? uploaded?.data?.file_key;
    if (!fileKey) throw new Error('FEISHU_AUDIO_UPLOAD_FAILED');
    signal.throwIfAborted();
    const result = await client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'audio',
        content: JSON.stringify({ file_key: fileKey }),
        uuid,
      },
    });
    if (result?.code && result.code !== 0) throw Object.assign(new Error('FEISHU_AUDIO_SEND_FAILED'), { code: result.code });
  };

  const transcribe = async incoming => {
    if (incoming.durationMs && incoming.durationMs > config.maxAudioDurationMs) throw new Error('AUDIO_DURATION_LIMIT');
    const resource = await client.im.v1.messageResource.get({
      params: { type: 'file' },
      path: { message_id: incoming.messageId, file_key: incoming.fileKey },
    });
    const opus = await readBoundedStream(resource.getReadableStream(), config.maxAudioBytes);
    const maxPcmBytes = Math.ceil(config.maxAudioDurationMs / 1000) * 16000 * 2;
    const pcm = await opusToPcm(opus, maxPcmBytes + 2);
    if (pcm.length > maxPcmBytes) throw new Error('AUDIO_DURATION_LIMIT');
    return transcribePcm(voiceAudio, `feishu-${incoming.messageId}`, pcm);
  };

  const enforceHeadlessApproval = async sessionId => {
    const resolved = await ctx.sessionController.resolveAgent(sessionId);
    if ('error' in resolved) return resolved;
    if (ctx.approval.overrideOf(resolved.agent.session) !== 'never') {
      ctx.approval.setPolicy(resolved.agent, 'never');
    }
    return resolved;
  };

  const activateSession = async (chatId, sessionId) => {
    const previousSessionId = state.chats[chatId]?.sessionId;
    state.chats[chatId] = { sessionId };
    touchSession(state, chatId, sessionId);
    await saveState();
    if (previousSessionId && previousSessionId !== sessionId) {
      ctx.emit('feishu/session-changed', { chatId, previousSessionId, sessionId });
    }
  };

  const createSession = async chatId => {
    const created = await ctx.sessionController.create({
      cwd: resolve(config.workspace),
      agentPreset: config.agentPreset ?? 'standard',
    });
    if (config.agentProvider) {
      await ctx.sessionController.selectModel({
        sessionId: created.sessionId,
        provider: config.agentProvider,
        model: config.agentModel,
        ...(config.agentReasoningEffort ? { reasoningEffort: config.agentReasoningEffort } : {}),
      });
    }
    await enforceHeadlessApproval(created.sessionId);
    await activateSession(chatId, created.sessionId);
    return created.sessionId;
  };

  const sessionFor = async chatId => {
    const existing = state.chats[chatId]?.sessionId;
    if (existing) {
      const resolved = await enforceHeadlessApproval(existing);
      if (!('error' in resolved)) {
        if (config.agentProvider) {
          await ctx.sessionController.selectModel({
            sessionId: existing,
            provider: config.agentProvider,
            model: config.agentModel,
            ...(config.agentReasoningEffort ? { reasoningEffort: config.agentReasoningEffort } : {}),
          });
        }
        return existing;
      }
    }
    return createSession(chatId);
  };

  const sendCardTo = async (receiveIdType, receiveId, card, deliveryKey) => {
    const result = await client.im.v1.message.create({
      params: { receive_id_type: receiveIdType },
      data: {
        receive_id: receiveId,
        msg_type: 'interactive',
        content: JSON.stringify(card),
        uuid: deliveryKey
          ? createHash('sha256').update(`card:${deliveryKey}`).digest('hex').slice(0, 32)
          : randomUUID(),
      },
    });
    if (result?.code) throw Object.assign(new Error('FEISHU_SESSION_CARD_FAILED'), { code: result.code });
  };

  const sendCard = (chatId, card, deliveryKey) => sendCardTo('chat_id', chatId, card, deliveryKey);

  const runAuthorizationCommand = async command => {
    const now = Date.now();
    const current = state.authorizationRequests[command.applicantOpenId];
    if (command.action === 'apply') {
      if (allowedOpenIds.has(command.applicantOpenId)) {
        await send(command.applicantChatId, '你的机器人使用权限已经生效，可以直接发送消息。');
        return;
      }
      if (current?.status === 'pending') {
        await send(command.applicantChatId, '授权申请已提交，请等待管理员审批。');
        return;
      }
      state.authorizationRequests[command.applicantOpenId] = {
        chatId: command.applicantChatId,
        status: 'pending',
        requestedAt: now,
        reviewedAt: 0,
      };
      const oldest = Object.entries(state.authorizationRequests)
        .sort(([, left], [, right]) => right.requestedAt - left.requestedAt)
        .slice(100);
      for (const [openId] of oldest) delete state.authorizationRequests[openId];
      await saveState();
      let delivered = 0;
      for (const administratorOpenId of administratorOpenIds) {
        try {
          await sendCardTo(
            'open_id',
            administratorOpenId,
            authorizationReviewCard(command.applicantOpenId, command.applicantChatId),
            `authorization-request:${command.applicantOpenId}:${now}:${administratorOpenId}`,
          );
          delivered += 1;
        } catch (error) {
          ctx.logger.error(`feishu-extension: authorization review delivery failed: ${safeError(error)}`);
        }
      }
      if (!delivered) {
        state.authorizationRequests[command.applicantOpenId].status = 'rejected';
        state.authorizationRequests[command.applicantOpenId].reviewedAt = Date.now();
        await saveState();
        await send(command.applicantChatId, '暂时无法联系管理员，请稍后重新申请。');
        return;
      }
      await send(command.applicantChatId, '授权申请已提交，请等待管理员审批。');
      return;
    }
    if (!current || current.chatId !== command.applicantChatId || current.status !== 'pending') return;
    current.status = command.action === 'approve' ? 'approved' : 'rejected';
    current.reviewedAt = now;
    if (command.action === 'approve') {
      if (!state.approvedOpenIds.includes(command.applicantOpenId)) {
        state.approvedOpenIds.push(command.applicantOpenId);
        state.approvedOpenIds = state.approvedOpenIds.slice(-1000);
      }
      allowedOpenIds.add(command.applicantOpenId);
    }
    await saveState();
    await send(
      command.applicantChatId,
      command.action === 'approve'
        ? '管理员已通过你的授权申请。现在可以直接使用机器人。'
        : '管理员未通过本次授权申请。',
    );
  };

  const runSessionCommand = async (incoming, command) => {
    const chatId = incoming.chatId;
    if (command.action === 'new') {
      const sessionId = await createSession(chatId);
      await send(chatId, `已新建 ${sessionLabel(state, chatId, sessionId)}。\n直接发送消息即可开始；发送“历史会话”可以找回旧对话。`);
      return;
    }
    if (command.action === 'list') {
      // Recover a useful title for the one migrated legacy session without activating it.
      for (const entry of state.history[chatId] ?? []) if (!entry.title && !entry.createdAt) {
        try {
          const snapshot = await ctx.sessionController.inspect(entry.sessionId);
          const first = visibleMessages(snapshot.events ?? []).find(item => item.role === '你');
          if (first) entry.title = first.text.replace(/\s+/g, ' ').slice(0, 60);
        } catch {}
      }
      await saveState();
      await sendCard(chatId, listCard(state, chatId, command.page));
      return;
    }
    const entry = findSession(state, chatId, command.reference);
    if (!entry) {
      await send(chatId, '未找到这个会话，请发送“历史会话”查看可用编号。');
      return;
    }
    if (command.action === 'view') {
      let snapshot;
      try { snapshot = await ctx.sessionController.inspect(entry.sessionId); } catch {}
      if (!snapshot?.events) {
        await send(chatId, '这个会话的本地记录已不可用，请选择其他会话。');
        return;
      }
      const nativeSession = native?.coordinator.state.sessions[entry.sessionId];
      if (nativeSession) {
        snapshot.events = [
          ...snapshot.events.filter(e => !(e.type === 'user/message' && e.data.source?.plugin === 'feishu-native')),
          ...nativeSession.records.filter(r => ['user', 'assistant'].includes(r.role) && r.purpose !== 'acknowledgement').map(r => ({
            type: `${r.role}/message`, time: r.at, data: { content: [{ type: 'text', text: r.text }] },
          })),
          ...nativeSession.tasks.filter(t => t.result).map(t => ({
            type: 'assistant/message', time: t.finishedAt, data: { content: [{ type: 'text', text: t.result }] },
          })),
        ].sort((a, b) => a.time - b.time);
      }
      await sendCard(chatId, historyCard(state, chatId, entry, snapshot.events, command.page));
      return;
    }
    const resolved = await enforceHeadlessApproval(entry.sessionId);
    if ('error' in resolved) {
      await send(chatId, '这个会话已不可用，请选择其他会话或新建对话。');
      return;
    }
    await activateSession(chatId, entry.sessionId);
    await send(chatId, `当前：${sessionLabel(state, chatId, entry.sessionId)}。\n接下来发送的文字和语音将继续此会话。`);
  };

  const replyPrefix = (chatId, sessionId) => state.chats[chatId]?.sessionId === sessionId
    ? '' : `【${sessionLabel(state, chatId, sessionId)} 的回复】\n`;

  const chatForSession = sessionId =>
    Object.keys(state.history).find(id => state.history[id].some(entry => entry.sessionId === sessionId));

  const publishMeetingText = async (meetingId, text, key) => {
    const chunks = splitMeetingText(text);
    for (const [index, chunk] of chunks.entries()) {
      await sendMeetingMessage(client, meetingId, chunk, `${key}:${index}`);
    }
  };

  const native = (config.nativeMeetingsEnabled || config.nativeVoiceEnabled) ? await installNative(ctx, {
    state, config, execution,
    send: async (sessionId, text, key) => {
      const chatId = chatForSession(sessionId);
      if (!chatId) throw new Error('CHAT_NOT_FOUND');
      return deliveries.run(chatId, () => send(chatId, replyPrefix(chatId, sessionId) + text, key));
    },
    upsertVoiceCard: async (sessionId, card, key, messageId) => {
      const chatId = chatForSession(sessionId);
      if (!chatId) throw new Error('CHAT_NOT_FOUND');
      return deliveries.run(chatId, async () => {
        if (messageId) {
          const result = await client.im.v1.message.patch({
            path: { message_id: messageId },
            data: { content: JSON.stringify(card) },
          });
          if (result?.code && result.code !== 0) {
            throw Object.assign(new Error('FEISHU_VOICE_CARD_UPDATE_FAILED'), { code: result.code });
          }
          return messageId;
        }
        const result = await client.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: chatId,
            msg_type: 'interactive',
            content: JSON.stringify(card),
            uuid: createHash('sha256').update(`voice-call-card:${key}`).digest('hex').slice(0, 32),
          },
        });
        if (result?.code && result.code !== 0) {
          throw Object.assign(new Error('FEISHU_VOICE_CARD_CREATE_FAILED'), { code: result.code });
        }
        const createdMessageId = result?.data?.message_id;
        if (!createdMessageId) throw new Error('FEISHU_VOICE_CARD_MESSAGE_ID_MISSING');
        return createdMessageId;
      });
    },
    publishMeeting: publishMeetingText,
  }) : null;

  const sendWorkbench = async (chatId, sessionId, deliveryKey) => {
    const url = await native?.workbenchUrl(chatId, sessionId);
    if (!url) {
      await sendReplyCards(chatId, 'Agent 工作台尚未配置可访问地址。', deliveryKey);
      return;
    }
    await sendCard(chatId, {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: 'Agent 工作台' }, template: 'green' },
      body: { elements: [
        { tag: 'markdown', content: '实时查看当前会话、工具调用与后台任务结果。' },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '打开工作台' },
          type: 'primary',
          behaviors: [{ type: 'open_url', default_url: url }],
        },
      ] },
    }, deliveryKey);
  };

  const runMessage = async incoming => {
    const text = incoming.kind === 'audio' ? await transcribe(incoming) : incoming.text;
    const command = parseSessionCommand(text);
    if (command) return runSessionCommand(incoming, command);
    if (text === '/cancel' || text === '停止任务') {
      const sessionId = await sessionFor(incoming.chatId);
      ctx.sessionController.cancel({ sessionId });
      await send(incoming.chatId, '已停止当前任务。后续消息可以继续处理。');
      return;
    }
    if (text === '/voice' || text === '语音通话' || text === '会议语音') {
      await sendQuickMeeting(incoming);
      return;
    }
    if (text === '/voice-new' || text === '新语音通话') {
      await sendQuickMeeting(incoming, true);
      return;
    }
    if (text === '/workbench' || text === '工作台' || text === 'Agent 工作台') {
      const sessionId = await sessionFor(incoming.chatId);
      await sendWorkbench(incoming.chatId, sessionId, `workbench:${incoming.messageId}`);
      return;
    }
    const sessionId = await sessionFor(incoming.chatId);
    const resolvedPeople = await resolvePeople(incoming.mentionedNames);
    const groupContext = readGroupContext(client, incoming, groupContextLimits).catch(error => {
      ctx.logger.warn(`feishu-extension: group context unavailable: ${safeError(error)}`);
      return '系统未能读取当前群聊历史。不得声称已经看过上文；请仅根据当前用户消息回答，并在缺少上下文时明确说明。';
    });
    const ackStarted = performance.now();
    const ackSignal = AbortSignal.timeout(8000);
    // A tiny tool-free intent call, separate from the background agent.
    // Fast spoken acknowledgement belongs to voice input only. Text messages
    // keep the lightweight reaction and receive their result as text.
    const acknowledgement = fastAck && incoming.kind === 'audio'
      ? generateAcknowledgement(ctx, text, {
        provider: config.ackProvider ?? config.agentProvider ?? 'deepseek-official',
        model: config.ackModel ?? config.agentModel ?? 'deepseek-flash',
        context: acknowledgementContexts.get(sessionId) ?? '',
        signal: ackSignal,
      }).then(reply => ({ reply, modelMs: Math.round(performance.now() - ackStarted) }), error => ({ error }))
      : null;
    touchSession(state, incoming.chatId, sessionId, text);
    await saveState();
    const requestId = `feishu-${randomUUID()}`;
    // Respond now even while another task holds the execution queue.
    const confirmation = acknowledgeThenSubmit({
          acknowledge: async () => {
            if (!acknowledgement) return;
            const generated = await acknowledgement;
            if (generated.error) throw generated.error;
            await incoming.reaction;
            ackSignal.throwIfAborted();
            await Promise.race([
              sendAudio(incoming.chatId, generated.reply, { signal: ackSignal, uuid: randomUUID() }),
              new Promise((_, reject) => {
                if (ackSignal.aborted) reject(ackSignal.reason);
                else ackSignal.addEventListener('abort', () => reject(ackSignal.reason), { once: true });
              }),
            ]);
            noteAck({ status: 'sent', modelMs: generated.modelMs, totalMs: Math.round(performance.now() - incoming.receivedAt) });
          },
          onFailure: error => {
            noteAck({ status: 'failed', error: safeError(error), totalMs: Math.round(performance.now() - incoming.receivedAt) });
          },
          submit: () => undefined,
    });
    const response = execution.run(sessionId, () => tracker.wait(sessionId, requestId, async () => {
          await confirmation;
          const recentGroupMessages = await groupContext;
          const personContext = resolvedPeople.length
            ? `当前消息中 @成员已通过发送者的飞书用户身份和 IAM 校验：\n${resolvedPeople.map(person =>
              `- @${person.name}: 企业邮箱 ${person.email}，username ${person.username}，peopleId ${person.peopleId}`
            ).join('\n')}\n请直接使用这些已校验身份，不要再根据姓名猜测账号。`
            : '';
          const prompt = [
            recentGroupMessages,
            personContext,
            recentGroupMessages || personContext ? `当前用户消息：${text}` : text,
          ].filter(Boolean).join('\n\n');
          return ctx.sessionController.prompt({
            sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: prompt }],
          }, new AbortController().signal);
    }));
    void response.then(result => deliveries.run(incoming.chatId, async () => {
      const reply = result || '任务已完成，但没有可发送的文本结果。';
      acknowledgementContexts.set(sessionId, `用户：${text.slice(-700)}\n回复：${reply.slice(0, 900)}`);
      if (acknowledgementContexts.size > 100) acknowledgementContexts.delete(acknowledgementContexts.keys().next().value);
      await sendReplyCards(
        incoming.chatId,
        replyPrefix(incoming.chatId, sessionId) + (incoming.kind === 'audio' ? `**语音识别**\n${text}\n\n---\n\n${reply}` : reply),
        incoming.messageId,
      );
      if (incoming.kind === 'audio' && state.chats[incoming.chatId]?.sessionId === sessionId) {
        try {
          for (const chunk of splitText(markdownToSpeech(reply).slice(0, config.maxVoiceReplyChars), Math.min(500, config.maxVoiceReplyChars))) {
            await sendAudio(incoming.chatId, chunk);
          }
        } catch (error) {
          ctx.logger.error(`feishu-extension: voice reply failed: ${safeError(error)}`);
          await send(incoming.chatId, '文字回复已发送，但语音回复生成失败。');
        }
      }
    })).catch(async error => {
      ctx.logger.error(`feishu-extension: response failed: ${safeError(error)}`);
      try { await send(incoming.chatId, `${replyPrefix(incoming.chatId, sessionId)}任务未完成或回复失败，请重试。`); } catch {}
    });
  };

  const handleEvent = async data => {
    const incoming = normalizeIncomingMessage(data, config.maxTextChars, botOpenId);
    if (incoming.kind === 'ignore') return;
    if (!rememberMessage(state, incoming.messageId, config.maxRecentMessages)) return;
    if (incoming.chatType === 'p2p') {
      state.p2pChatByOpenId[incoming.openId] = incoming.chatId;
    }
    incoming.receivedAt = performance.now();
    // React immediately, even when this chat's previous admission is still busy.
    if (fastAck && allowedOpenIds.has(incoming.openId) && ['text', 'audio'].includes(incoming.kind)) {
      incoming.reaction = Promise.race([
        client.im.v1.messageReaction.create({
          path: { message_id: incoming.messageId },
          data: { reaction_type: { emoji_type: 'OK' } },
        }).then(result => {
          if (result?.code) throw Object.assign(new Error('REACTION_FAILED'), { code: result.code });
          noteAck({ status: 'reaction', elapsedMs: Math.round(performance.now() - incoming.receivedAt) });
        }),
        new Promise(resolve => { const timer = setTimeout(resolve, 1200); timer.unref?.(); }),
      ]).catch(error => ctx.logger.warn(`feishu-extension: acknowledgement reaction failed: ${safeError(error)}`));
    }
    return queue.run(incoming.chatId, async () => {
      await saveState();
      if (!allowedOpenIds.has(incoming.openId)) {
        if (!state.seenUnauthorizedOpenIds.includes(incoming.openId)) {
          state.seenUnauthorizedOpenIds.push(incoming.openId);
          state.seenUnauthorizedOpenIds = state.seenUnauthorizedOpenIds.slice(-100);
          await saveState();
        }
        await sendCard(
          incoming.chatId,
          authorizationRequestCard(incoming.chatId),
          `authorization-entry:${incoming.messageId}`,
        );
        return;
      }
      if (incoming.kind === 'unsupported') {
        await send(incoming.chatId, '目前支持文本和语音消息。');
        return;
      }
      if (incoming.kind === 'invalid') {
        await send(incoming.chatId, `消息为空、格式无效或超过 ${config.maxTextChars} 字。`);
        return;
      }
      await runMessage(incoming);
    });
  };

  let meetingVoice = null;
  const meetingRealtime = config.nativeMeetingsEnabled && botOpenId
    ? await createMeetingRealtimeManager({
      client,
      logger: ctx.logger,
      onAudio: event => meetingVoice?.audio(event),
      onUpstreamState: event => meetingVoice?.upstreamState(event),
    }) : null;
  meetingVoice = meetingRealtime
    ? createMeetingVoiceBridge({
      apiKey: voiceConfig.apiKey,
      speaker: voiceConfig.speaker,
      model: voiceConfig.realtimeModel,
      realtime: meetingRealtime,
      logger: ctx.logger,
      greeting: async () => readTtsPcm(await voiceAudio.speak('你好，我已经接入会议了。')),
      speak: async (text, signal, onAudio) =>
        streamTtsPcm(await voiceAudio.speak(text, signal), onAudio),
      delegate: native
        ? event => native.delegate({
          chatId: event.chatId,
          sessionId: event.sessionId,
          text: event.text,
          key: event.key,
        })
        : null,
      record: native
        ? event => native.record({
          chatId: event.chatId,
          sessionId: event.sessionId,
          role: event.role,
          text: event.text,
          key: event.key,
          purpose: event.purpose,
        })
        : null,
      publish: native
        ? event => publishMeetingText(event.meetingId, event.text, event.key)
        : null,
      getContext: native
        ? event => native.voiceContext({
          chatId: event.chatId,
          sessionId: event.sessionId,
        })
        : null,
    })
    : null;
  const meetingBinding = async inviterOpenId => {
    const configuredOwner = config.meetingOwnerOpenId;
    const useConfigured = inviterOpenId === configuredOwner
      || (!inviterOpenId && allowedOpenIds.size === 1 && allowedOpenIds.has(configuredOwner));
    const configured = useConfigured ? config.meetingChatId : undefined;
    const chatId = state.p2pChatByOpenId[inviterOpenId] ?? configured;
    if (!chatId) {
      ctx.logger.warn('feishu-meeting: no private chat is bound to the inviter; delegation disabled');
      return {};
    }
    return {
      chatId,
      sessionId: await sessionFor(chatId),
      ownerOpenId: inviterOpenId ?? configuredOwner,
    };
  };
  const meetingLifecycle = config.nativeMeetingsEnabled && botOpenId
    ? await createMeetingLifecycle({
      client, appId: credentials.appId, botOpenId, allowedOpenIds,
      statePath: config.meetingStatePath ?? `${config.statePath}.meetings`,
      logger: ctx.logger,
      onJoined: async event => {
        const binding = event.binding ?? await meetingBinding(event.inviterOpenId);
        if (event.binding && (!allowedOpenIds.has(binding.ownerOpenId)
            || state.p2pChatByOpenId[binding.ownerOpenId] !== binding.chatId
            || !findSession(state, binding.chatId, binding.sessionId))) {
          throw new Error('INVALID_MEETING_BINDING');
        }
        meetingVoice.start({ ...event, ...binding });
        meetingRealtime.start(event);
        const workbenchUrl = binding.chatId && binding.sessionId
          ? await native?.workbenchUrl(binding.chatId, binding.sessionId)
          : undefined;
        if (workbenchUrl) {
          await publishMeetingText(
            event.meetingId,
            `Agent 工作台：${workbenchUrl}\n打开后可实时查看对话、工具调用和后台结果。共享到会议主区域需要参会人手动发起一次屏幕共享。`,
            `meeting-workbench:${event.meetingId}`,
          );
        }
      },
      onActivity: event => meetingVoice.activity(event),
      onStopped: event => {
        meetingVoice.stop(event.meetingId);
        meetingRealtime.stop(event.meetingId, event.reason);
        ctx.emit('feishu/meeting-stopped', event);
      },
      audioStatus: () => ({ ...meetingRealtime.status(), ...meetingVoice.status() }),
    }) : null;
  quickMeetings = meetingLifecycle ? await createQuickMeetings({
    client, lifecycle: meetingLifecycle, allowedOpenIds,
    statePath: `${config.meetingStatePath ?? `${config.statePath}.meetings`}.quick-calls`,
    logger: ctx.logger,
    workbenchUrl: (chatId, sessionId) => native?.workbenchUrl(chatId, sessionId),
    isCurrent: call => state.p2pChatByOpenId[call.openId] === call.chatId
      && state.chats[call.chatId]?.sessionId === call.sessionId,
    notify: (call, card) => sendCard(call.chatId, card),
  }) : null;
  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.warn }).register({
    ...meetingLifecycle?.handlers,
    'card.action.trigger': data => {
      if (data?.action?.value?.feature === 'quick-meeting') {
        const command = quickMeetings?.command(data);
        if (!command) return { toast: { type: 'error', content: '请使用自己私聊中的通话卡片。' } };
        const token = data?.token;
        if (typeof token === 'string' && !rememberMessage(state, `card-${token}`, config.maxRecentMessages)) {
          return { toast: { type: 'info', content: '此操作已接收。' } };
        }
        void queue.run(command.chatId, async () => {
          await saveState();
          await quickMeetings.execute(command);
        }).catch(error => ctx.logger.warn(`feishu-quick-meeting: action failed (${error?.code ?? 'ACTION_ERROR'})`));
        return { toast: { type: 'info', content: '已接收，通话状态将在聊天中显示。' } };
      }
      const authorizationCommand = parseAuthorizationCommand(data, administratorOpenIds);
      if (authorizationCommand) {
        const token = data?.token;
        if (typeof token === 'string' && !rememberMessage(state, `card-${token}`, config.maxRecentMessages)) {
          return { toast: { type: 'info', content: '此操作已接收。' } };
        }
        void queue.run(`authorization:${authorizationCommand.applicantOpenId}`, async () => {
          await saveState();
          await runAuthorizationCommand(authorizationCommand);
        }).catch(error => ctx.logger.error(`feishu-extension: authorization action failed: ${safeError(error)}`));
        return {
          toast: {
            type: 'success',
            content: authorizationCommand.action === 'apply' ? '申请已提交。' : '审批结果已保存。',
          },
        };
      }
      const command = cardCommand(data, state, allowedOpenIds);
      if (!command) return { toast: { type: 'error', content: '卡片不属于当前聊天或账号未授权。' } };
      const token = data?.token;
      if (typeof token === 'string' && !rememberMessage(state, `card-${token}`, config.maxRecentMessages)) {
        return { toast: { type: 'info', content: '此操作已接收。' } };
      }
      void queue.run(command.chatId, async () => {
        await saveState();
        await runSessionCommand(command, command);
      }).catch(async error => {
        ctx.logger.error(`feishu-extension: session action failed: ${safeError(error)}`);
        try { await send(command.chatId, '会话操作失败，请发送“历史会话”重试。'); } catch {}
      });
      return { toast: { type: 'success', content: '已接收，结果将在聊天中显示。' } };
    },
    'im.message.receive_v1': data => {
      void handleEvent(data).catch(async error => {
        ctx.logger.error(`feishu-extension: message handling failed: ${safeError(error)}`);
        const messageId = data?.message?.message_id;
        const chatId = data?.message?.chat_id;
        if (typeof messageId === 'string' && typeof chatId === 'string') {
          try {
            const text = error?.message === 'AUDIO_DURATION_LIMIT'
              ? `语音不能超过 ${Math.floor(config.maxAudioDurationMs / 60000)} 分钟。`
              : error?.message === 'ASR_EMPTY_RESULT'
                ? '没有识别到清晰语音，请重新录制。'
                : '处理失败，请稍后重试。';
            await send(chatId, text);
          } catch (replyError) {
            ctx.logger.error(`feishu-extension: error reply failed: ${safeError(replyError)}`);
          }
        }
      });
    },
  });

  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/feishu/status',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => Response.json({
      ready,
      connection: ws.getConnectionStatus(),
      allowedUsers: allowedOpenIds.size,
      chats: Object.keys(state.chats).length,
      groupReplies: { requireBotMention: true, botIdentityReady: Boolean(botOpenId) },
      nativeMeetings: meetingLifecycle?.status() ?? { enabled: false },
      quickMeetings: quickMeetings?.status() ?? { enabled: false },
      sessionManagement: { enabled: true, sessions: Object.values(state.history).reduce((sum, entries) => sum + entries.length, 0) },
      unauthorizedUsersSeen: state.seenUnauthorizedOpenIds.length,
      voice: {
        enabled: true,
        maxAudioBytes: config.maxAudioBytes,
        maxAudioDurationMs: config.maxAudioDurationMs,
      },
      acknowledgement: { enabled: fastAck, model: config.ackModel ?? config.agentModel, metrics: acknowledgementMetrics },
    }, { headers: { 'Cache-Control': 'no-store' } }),
  }));
  const voiceMirror = new VoiceTurnMirror();
  ctx.on('session/event', (session, event) => {
    tracker.observe(session.id, event);
    const mirrored = voiceMirror.observe(session.id, event);
    if (!mirrored.length) return;
    const chatId = Object.entries(state.history).find(([, entries]) => entries.some(entry => entry.sessionId === session.id))?.[0];
    if (!chatId) return;
    for (const item of mirrored) {
      const label = item.role === 'user' ? '语音转写' : '语音回复';
      touchSession(state, chatId, session.id, item.role === 'user' ? item.text : undefined);
      void saveState().catch(error => ctx.logger.error(`feishu-extension: history save failed: ${safeError(error)}`));
      void deliveries.run(chatId, () => send(chatId, `${replyPrefix(chatId, session.id)}${label}：\n${item.text}`)).catch(error => {
        ctx.logger.error(`feishu-extension: voice transcript sync failed: ${safeError(error)}`);
      });
    }
  }, { global: true });
  ctx.on('dispose', () => {
    void quickMeetings?.dispose();
    void meetingLifecycle?.dispose();
    meetingVoice?.dispose();
    meetingRealtime?.dispose();
    tracker.dispose();
    voiceMirror.dispose();
    voiceAudio.dispose();
    ws.close({ force: true });
  });
  for (const sessionId of new Set(Object.values(state.chats).map(entry => entry.sessionId))) {
    await enforceHeadlessApproval(sessionId);
  }
  await ws.start({ eventDispatcher: dispatcher });
  ctx.logger.info(`feishu-extension: started; allowlist entries=${allowedOpenIds.size}, connected=${String(ready)}`);
}
