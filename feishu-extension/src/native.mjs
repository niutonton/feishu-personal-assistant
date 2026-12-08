import { Coordinator } from '../../voice-core/src/coordinator.mjs';
import { Harness } from '../../voice-core/src/harness.mjs';
import { createUserMessage } from '../../runtime/node_modules/@deepseek-ai/dsh-llm/lib/index.js';
import { voiceCallCard, voiceCallId, voiceTaskCallId } from './voice-call-card.mjs';
import { splitMeetingText } from './meeting-message.mjs';
import { createWorkbench } from './workbench.mjs';
import { listTaskFiles, readTaskFile } from './task-files.mjs';

const pending = task => ['queued', 'running', 'unknown'].includes(task.status);
const deliveryKey = task => `task:${task.id}${task.deliveryRevision ? `:v${task.deliveryRevision}` : ''}`;
const taskStatus = task => {
  if (task.status === 'queued') return '后台任务已排队';
  if (task.status === 'unknown' || task.tracking === 'reconnecting') return '正在重新核对后台任务状态，不会重复执行';
  if (task.status === 'running') {
    if (task.slow) return '后台任务耗时较长，仍在跟踪，完成后自动同步';
    return task.tools?.length
      ? `后台任务进行中\n正在调用：${task.tools.join('、')}`
      : '后台任务已开始';
  }
  if (task.status === 'completed') return '后台任务已完成';
  if (task.status === 'needs_attention') return '后台任务已完成，需要关注';
  if (task.status === 'failed') return '后台任务执行失败';
  return `后台任务状态：${task.status}`;
};

// The Feishu session owns the conversation; each conversation has a restricted
// query worker. Text turns and worker turns share this execution queue.
export async function installNative(ctx, {
  state, config, execution, send, upsertVoiceCard, publishMeeting,
}) {
  const root = new URL('../../', import.meta.url);
  const harness = new Harness(root, { sessionBound: true,
    configUrl: new URL(config.harnessConnectionUrl ?? 'work/harness-connection.local.json', root),
  });
  const coordinator = new Coordinator({
    file: new URL(config.nativeStateUrl ?? 'work/feishu-native/state.json', root), harness,
  });
  await coordinator.load();
  const requireOwner = (chatId, sessionId, current = true) => {
    const owned = state.history[chatId]?.some(x => x.sessionId === sessionId);
    if (!owned || (current && state.chats[chatId]?.sessionId !== sessionId)) throw new Error('CHAT_SESSION_CHANGED');
  };
  const ensure = async sessionId => {
    if (!coordinator.state.sessions[sessionId]) {
      coordinator.state.sessions[sessionId] = { id: sessionId, records: [], tasks: [], harnessId: null };
      await coordinator.save();
    }
    return coordinator.state.sessions[sessionId];
  };
  const harnessText = event => (event.data.message?.content ?? event.data.content ?? [])
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('');
  const snapshot = async session => {
    const inspected = await ctx.sessionController.inspect(session.id);
    const delegatedRequestIds = new Set(session.tasks.map(task => task.id));
    const records = (inspected.events ?? []).filter(event => {
      if (event.type === 'assistant/message') return true;
      if (event.type !== 'user/message' || event.data.source?.kind !== 'user') return false;
      // Harness RPC uses a user message as its transport. The Coordinator's
      // task ID identifies an internal delegation, not another human utterance.
      if (delegatedRequestIds.has(event.data.source.rpcId)) return false;
      return !harnessText(event).trimStart().startsWith('<system-reminder>');
    }).map(e => ({
      key: `harness:${e.seq}`, role: e.type === 'user/message' ? 'user' : 'assistant',
      text: harnessText(e),
      at: e.time, source: 'text',
    })).filter(r => r.text);
    const tasks = await Promise.all(session.tasks.map(async task => ({
      ...task,
      files: await listTaskFiles(config.workspace, task.result),
    })));
    return { id: session.id, records: [...records, ...session.records].sort((a, b) => a.at - b.at).slice(-60), tasks };
  };
  const workbench = await createWorkbench(ctx, {
    coordinator,
    snapshot,
    readArtifact: async (session, taskId, path) => {
      const task = session.tasks.find(item => String(item.id) === String(taskId));
      if (!task) throw new Error('TASK_NOT_FOUND');
      return readTaskFile(config.workspace, task.result, path);
    },
    state,
    baseUrl: config.workbenchBaseUrl,
  });
  const serialize = run => (workerId, requestId, ...args) => {
    const session = Object.values(coordinator.state.sessions).find(s => s.harnessId === workerId);
    return execution.run(session.id, async () => {
      const result = await run(workerId, requestId, ...args);
      // Publish the result before releasing the queue to a text follow-up.
      const task = session.tasks.find(t => t.id === requestId);
      Object.assign(task, { result: result.text, evidence: result.evidence });
      await coordinator.save();
      return result;
    });
  };
  harness.run = serialize(harness.run.bind(harness));
  harness.track = serialize(harness.track.bind(harness));
  // Durable delivery markers avoid normal polling/reconnect duplicates; SDK UUID
  // is derived by the caller for safe retries after a lost send response.
  const sending = new Set();
  async function deliver(session, text, key) {
    session.delivered ??= [];
    if (session.delivered.includes(key) || sending.has(key)) return;
    sending.add(key);
    try {
      await send(session.id, text, key);
      session.delivered.push(key);
      await coordinator.save();
    } finally { sending.delete(key); }
  }
  const cardSyncs = new Map();
  const meetingSyncs = new Map();
  async function syncMeetingTask(session, task) {
    if (!session.tasks.includes(task)) return;
    if (!publishMeeting || !/^\d{10,30}$/.test(task.meetingId ?? '')) return;
    task.meetingDelivery ??= {};
    const progress = JSON.stringify([task.status, task.tracking, task.slow, task.tools ?? []]);
    if (pending(task) && task.meetingDelivery.progress !== progress) {
      await publishMeeting(
        task.meetingId,
        `${taskStatus(task)}\n\n${task.text.slice(0, 1200)}`,
        `meeting-task:${task.id}:progress:${progress}`,
      );
      task.meetingDelivery.progress = progress;
      await coordinator.save();
    }
    if (pending(task) || task.meetingDelivery.completed) return;
    const result = task.result?.trim() || '任务已结束，但没有文字结果。';
    const chunks = splitMeetingText(`${taskStatus(task)}\n\n${result}`);
    for (let index = task.meetingDelivery.resultChunks ?? 0; index < chunks.length; index++) {
      const marker = chunks.length > 1 ? `（${index + 1}/${chunks.length}）\n` : '';
      await publishMeeting(
        task.meetingId,
        marker + chunks[index],
        `meeting-${deliveryKey(task)}:result:${index}`,
      );
      task.meetingDelivery.resultChunks = index + 1;
      await coordinator.save();
    }
    task.meetingDelivery.completed = true;
    await coordinator.save();
  }
  function scheduleMeetingTask(session, task) {
    const key = `${session.id}:${task.id}`;
    const prior = meetingSyncs.get(key) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(() => syncMeetingTask(session, task));
    meetingSyncs.set(key, next);
    void next.finally(() => {
      if (meetingSyncs.get(key) === next) meetingSyncs.delete(key);
    }).catch(() => {});
    return next;
  }
  async function syncVoiceCard(session, callId) {
    session.delivered ??= [];
    const records = session.records.filter(record =>
      voiceCallId(record.key) === callId &&
      ['user', 'assistant'].includes(record.role) &&
      record.purpose !== 'acknowledgement'
    );
    const tasks = session.tasks.filter(task =>
      voiceTaskCallId(task.key) === callId &&
      !pending(task)
    );
    session.voiceCards ??= {};
    const current = session.voiceCards[callId];
    const pendingRecords = records.filter(record => !session.delivered.includes(record.key));
    const pendingTasks = tasks.filter(task => !session.delivered.includes(deliveryKey(task)));
    if (!pendingRecords.length && !pendingTasks.length && (current?.version ?? 0) >= 3) return;
    const messageId = await upsertVoiceCard(
      session.id,
      voiceCallCard(records, tasks),
      `voice-call:${callId}`,
      current?.messageId,
    );
    session.voiceCards[callId] = { messageId, updatedAt: Date.now(), version: 3 };
    for (const record of records) {
      if (!session.delivered.includes(record.key)) session.delivered.push(record.key);
    }
    for (const task of tasks) {
      const key = deliveryKey(task);
      if (!session.delivered.includes(key)) session.delivered.push(key);
    }
    await coordinator.save();
  }
  function scheduleVoiceCard(session, callId) {
    const key = `${session.id}:${callId}`;
    const prior = cardSyncs.get(key) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(() => syncVoiceCard(session, callId));
    cardSyncs.set(key, next);
    void next.finally(() => {
      if (cardSyncs.get(key) === next) cardSyncs.delete(key);
    }).catch(() => {});
    return next;
  }
  const flush = async session => {
    session.delivered ??= [];
    const callIds = new Set();
    for (const record of session.records) {
      const callId = voiceCallId(record.key);
      if (callId && !session.delivered.includes(record.key) &&
          ['user', 'assistant'].includes(record.role) && record.purpose !== 'acknowledgement') {
        callIds.add(callId);
      }
    }
    for (const task of session.tasks) {
      const callId = voiceTaskCallId(task.key);
      if (!callId || pending(task)) continue;
      const current = session.voiceCards?.[callId];
      if (!session.delivered.includes(deliveryKey(task)) || (current?.messageId && (current.version ?? 0) < 3)) {
        callIds.add(callId);
      }
    }
    await Promise.all([...callIds].map(callId => scheduleVoiceCard(session, callId)));
    await Promise.all(session.tasks.filter(task => task.meetingId).map(task =>
      scheduleMeetingTask(session, task)));
    for (const task of session.tasks) {
      if (pending(task)) continue;
      if (voiceTaskCallId(task.key)) continue;
      await deliver(session, `后台结果：\n${task.result}`, deliveryKey(task));
    }
  };
  coordinator.on('change', id => {
    void flush(coordinator.state.sessions[id]).catch(() => ctx.logger.warn('native: Feishu delivery pending'));
  });
  const retry = setInterval(() => {
    coordinator.resumePending();
    for (const s of Object.values(coordinator.state.sessions)) void flush(s).catch(() => {});
  }, 5000);
  retry.unref();
  ctx.on('dispose', () => { clearInterval(retry); harness.close(); });
  coordinator.resumePending();
  // Inject at a supported admission seam: the loop logs the snapshot before the
  // next model call. A transcript never starts a second agent task on its own.
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next();
    const s = coordinator.state.sessions[agent.session.id];
    if (!s || decision.kind === 'reject' || (!s.records.length && !s.tasks.length)) return decision;
    const text = `以下为本会话原生语音记录及已执行后台结果，仅供后续追问参考，不要重复执行旧任务。生成字幕不代表用户已听完：\n${coordinator.context(s)}`;
    return { ...decision, messages: [...decision.messages, createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'plugin', plugin: 'feishu-native', form: 'snapshot', sections: [{ name: 'native-history', text }] },
    })] };
  }, { global: true });
  for (const action of ['state', 'record', 'enqueue', 'task']) ctx.effect(() => ctx.connection.fetch.register({
    path: `/api/feishu/native/${action}`, methods: ['POST'], requestBody: 'buffered',
    fetch: async req => {
      try {
        const v = await req.json();
        requireOwner(v.chatId, v.sessionId, action !== 'record' && action !== 'task');
        const session = await ensure(v.sessionId);
        if (action === 'record') {
          if (!['user', 'assistant', 'system', 'playback'].includes(v.role) ||
              typeof v.text !== 'string' || v.text.length > 16000 ||
              typeof v.key !== 'string' || v.key.length > 200) throw new Error('INVALID_RECORD');
          await coordinator.record(session, v.role, v.text, v.key, { source: 'voice',
            ...(v.purpose === 'acknowledgement' ? { purpose: v.purpose } : {}) });
          return Response.json({ ok: true });
        }
        if (action === 'enqueue') return Response.json(await coordinator.enqueue(session, v.text, v.key));
        if (action === 'task') {
          const task = session.tasks.find(t => t.id === v.taskId);
          if (!task) throw new Error('TASK_NOT_FOUND');
          return Response.json(task);
        }
        return Response.json(await snapshot(session));
      } catch (e) { return Response.json({ error: e.message }, { status: 409 }); }
    },
  }));
  const record = async ({ chatId, sessionId, role, text, key, purpose }) => {
    if (!['user', 'assistant', 'system', 'playback'].includes(role) ||
        typeof text !== 'string' || text.length > 16000 ||
        typeof key !== 'string' || key.length > 200) throw new Error('INVALID_RECORD');
    requireOwner(chatId, sessionId);
    const session = await ensure(sessionId);
    await coordinator.record(session, role, text, key, {
      source: 'voice',
      ...(purpose === 'acknowledgement' ? { purpose } : {}),
    });
  };
  const delegate = async ({ chatId, sessionId, meetingId, text, key, inputTurnId }) => {
    requireOwner(chatId, sessionId);
    const session = await ensure(sessionId);
    const task = await coordinator.enqueue(session, text, key, { meetingId, inputTurnId });
    return coordinator.wait(session, task);
  };
  const voiceContext = ({ chatId, sessionId }) => {
    requireOwner(chatId, sessionId);
    const session = coordinator.state.sessions[sessionId];
    if (!session) return '';
    return JSON.stringify({
      note: '以下是当前会话最近记录与后台任务状态，只用于解析追问和指代，不得重做历史任务。只有 queued、running、unknown 状态表示仍在执行；completed、failed、needs_attention 均为已结束的历史任务。',
      records: session.records
        .filter(item => item.role !== 'playback' && item.purpose !== 'acknowledgement')
        .slice(-6)
        .map(item => ({
          role: item.role,
          text: item.text?.slice(0, 500),
          at: item.at,
          ...(item.purpose ? { purpose: item.purpose } : {}),
        })),
      tasks: session.tasks.slice(-3).map(item => ({
        id: item.id,
        text: item.text?.slice(0, 700),
        status: item.status,
        result: item.result?.slice(0, 1200),
      })),
    });
  };
  const workbenchUrl = async (chatId, sessionId) => {
    requireOwner(chatId, sessionId, false);
    await ensure(sessionId);
    return workbench.issue(chatId, sessionId);
  };
  return { coordinator, snapshot, record, delegate, voiceContext, workbenchUrl };
}
