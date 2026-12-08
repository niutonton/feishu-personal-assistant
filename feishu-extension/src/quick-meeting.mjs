import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { activeReservedMeeting, quickMeetingFailure, reserveQuickMeeting } from './meeting-reservation.mjs';

const waiting = status => ['waiting', 'permissions'].includes(status);
const openIdOf = id => typeof id === 'string' ? id : id?.open_id;
const plain = content => ({ tag: 'plain_text', content });
const statuses = {
  waiting: '进入会议后，我会自动连接。', permissions: '请开启会议开关，我正在等待加入。',
  joined: '已加入会议，正在连接语音。',
  expired: '自动连接等待已到期。', cancelled: '已取消自动连接。',
  stopped: '本次通话已结束。', failed: '暂时无法连接会议。',
  uncertain: '入会结果暂未确认，正在核对；不会重复发起入会。',
  creating: '会议正在创建。', create_uncertain: '会议创建结果暂未确认。',
};

export function quickMeetingCard(call) {
  const elements = [{ tag: 'markdown', content: [
    `**${statuses[call.status] ?? '会议状态待确认'}**`,
    '文字和语音共用发起通话时选中的会话。',
    call.url ? `会议号：${call.meetingNumber}${call.password ? ` · 密码：${call.password}` : ''}` : '',
    waiting(call.status) ? '请进入会议，开启 **AI 总结**，在 **安全** 中开启 **允许智能体加入会议**。我会在 5 分钟内等待你完成设置。' : '',
    call.error ? quickMeetingFailure({ code: call.error }) : '',
  ].filter(Boolean).join('\n\n') }];
  if (call.url && ['waiting', 'permissions', 'joined', 'expired', 'failed'].includes(call.status)) {
    elements.push({
      tag: 'button', text: plain('进入语音会议'), type: 'primary',
      behaviors: [{ type: 'open_url', default_url: call.url }],
    });
  }
  if (call.workbenchUrl) {
    elements.push({
      tag: 'button', text: plain('打开 Agent 工作台'), type: 'default',
      behaviors: [{ type: 'open_url', default_url: call.workbenchUrl }],
    });
  }
  if (call.url && ['waiting', 'permissions', 'expired', 'failed'].includes(call.status)) {
    elements.push({
      tag: 'button', text: plain('检查并继续连接'), type: 'default',
      behaviors: [{ type: 'callback', value: { feature: 'quick-meeting', callId: call.id, action: 'retry' } }],
    });
  }
  if (waiting(call.status)) elements.push({
    tag: 'button', text: plain('取消自动连接'), type: 'default',
    behaviors: [{ type: 'callback', value: { feature: 'quick-meeting', callId: call.id, action: 'cancel' } }],
  });
  return { schema: '2.0', header: { title: plain('免日程语音通话'), template: 'blue' }, body: { elements } };
}

export async function createQuickMeetings({
  client, lifecycle, allowedOpenIds, statePath, notify, logger, isCurrent,
  workbenchUrl,
  now = Date.now, pollMs = 5000, waitMs = 300000, reserveMs = 1800000,
}) {
  let calls = {};
  try {
    const stored = JSON.parse(await readFile(statePath, 'utf8'));
    if (!stored.calls || Array.isArray(stored.calls) || typeof stored.calls !== 'object') throw new Error('INVALID_QUICK_MEETING_STATE');
    calls = stored.calls;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await mkdir(dirname(statePath), { recursive: true });
  let tail = Promise.resolve();
  let disposed = false;
  let polling = false;
  const save = async () => {
    const temp = `${statePath}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify({ calls }), { mode: 0o600 });
    await rename(temp, statePath);
  };
  const enqueue = work => {
    const result = tail.then(() => { if (disposed) throw new Error('QUICK_MEETING_DISPOSED'); return work(); });
    tail = result.catch(() => {});
    return result;
  };
  const send = async call => {
    try { await notify({ ...call }, quickMeetingCard(call)); }
    catch { logger.warn('feishu-quick-meeting: status card delivery failed'); }
  };
  const transition = async (call, status, error) => {
    const changed = call.status !== status || call.error !== error;
    call.status = status;
    call.error = error;
    await save();
    if (changed) await send(call);
  };
  // A process crash cannot replay a possibly successful external create/join.
  for (const call of Object.values(calls)) {
    if (call.status === 'creating') call.status = 'create_uncertain';
    if (call.status === 'joining') call.status = 'uncertain';
  }
  await save();

  const check = async call => {
    if (!allowedOpenIds.has(call.openId)) return transition(call, 'cancelled');
    const membership = call.meetingId && lifecycle.meetingState(call.meetingId);
    if (membership === 'stopped') return transition(call, 'stopped');
    if (membership === 'joined') {
      if (call.status !== 'joined') await transition(call, 'joined');
      return;
    }
    if (call.status === 'uncertain' || call.status === 'joined') return;
    if (!waiting(call.status)) return;
    if (!isCurrent(call)) return transition(call, 'cancelled');
    if (now() >= call.waitUntil || now() >= call.expiresAt) return transition(call, 'expired');
    try {
      const meeting = await activeReservedMeeting(client, call.reserveId);
      if (!meeting || meeting.status !== 2) return;
      if (meeting.meeting_no !== call.meetingNumber) throw Object.assign(new Error('MEETING_MISMATCH'), { code: 'MEETING_MISMATCH' });
      // Do not bring a private assistant into a room opened by somebody else.
      const ownerPresent = meeting.participants?.some(person =>
        openIdOf(person.id) === call.openId && person.user_type === 1 && person.status === 2);
      if (!ownerPresent) return;
      if (disposed || !isCurrent(call)) return transition(call, 'cancelled');
      if (lifecycle.hasMeetingFor(call.openId)) return transition(call, 'cancelled');
      call.meetingId = meeting.id;
      const previousStatus = call.status;
      call.status = 'joining';
      await save();
      try {
        await lifecycle.joinRequested(call);
      } catch (error) {
        if (error.rejected && Number(error.code) === 121016) {
          call.status = previousStatus;
          return transition(call, 'permissions', 121016);
        }
        if (error.code === 'MEETING_STOPPED') return transition(call, 'stopped');
        // Even an explicit retry button must not repeat an uncertain join.
        return transition(call, 'uncertain', error.code ?? 'JOIN_UNCERTAIN');
      }
      await transition(call, 'joined');
    } catch (error) {
      // Read errors cause no duplicate write; let the user explicitly retry.
      await transition(call, 'failed', error.code ?? 'MEETING_QUERY_FAILED');
    }
  };
  const poll = () => enqueue(async () => {
    for (const call of Object.values(calls)) {
      if (disposed) break;
      if (waiting(call.status) || ['joined', 'uncertain'].includes(call.status)) await check(call);
    }
  });
  const timer = setInterval(() => {
    if (polling) return;
    polling = true;
    void poll().catch(() => logger.warn('feishu-quick-meeting: polling failed')).finally(() => { polling = false; });
  }, pollMs);
  timer.unref?.();

  return {
    prepare: input => enqueue(async () => {
      const { openId, chatId, sessionId } = input;
      if (!allowedOpenIds.has(openId) || !isCurrent(input)) throw new Error('QUICK_MEETING_FORBIDDEN');
      if (lifecycle.hasMeetingFor(openId)) throw Object.assign(new Error('MEETING_ALREADY_ACTIVE'), { code: 'MEETING_ALREADY_ACTIVE' });
      for (const call of Object.values(calls)) {
        if (call.openId !== openId) continue;
        if (['create_uncertain', 'creating'].includes(call.status) && now() < call.expiresAt) {
          throw Object.assign(new Error('UNCERTAIN_CREATE'), { code: 'UNCERTAIN_CREATE' });
        }
        if (call.chatId === chatId && call.sessionId === sessionId && waiting(call.status) && now() < call.waitUntil) return { ...call };
        if (waiting(call.status) || ['failed', 'expired'].includes(call.status)) call.status = 'cancelled';
      }
      // Expired historical records are unnecessary after a day.
      for (const [id, call] of Object.entries(calls)) {
        if (now() > call.expiresAt + 86400000 && !['joined', 'uncertain'].includes(call.status)) delete calls[id];
      }
      const call = {
        id: randomUUID(), openId, chatId, sessionId, status: 'creating',
        createdAt: now(), expiresAt: now() + reserveMs, waitUntil: now() + waitMs,
      };
      calls[call.id] = call;
      await save();
      try {
        Object.assign(call, await reserveQuickMeeting(client, call), { status: 'waiting' });
      } catch (error) {
        call.status = error.rejected ? 'failed' : 'create_uncertain';
        call.error = error.code ?? 'RESERVATION_UNCERTAIN';
        await save();
        throw error;
      }
      if (workbenchUrl) {
        try { call.workbenchUrl = await workbenchUrl(chatId, sessionId); }
        catch { logger.warn('feishu-quick-meeting: workbench link unavailable'); }
      }
      await save();
      return { ...call };
    }),
    command: data => {
      const value = data?.action?.value;
      const call = calls[value?.callId];
      if (value?.feature !== 'quick-meeting' || !['cancel', 'retry'].includes(value.action)
          || !call || call.openId !== data?.operator?.open_id || call.chatId !== data?.context?.open_chat_id
          || !allowedOpenIds.has(call.openId)) return;
      return { callId: call.id, action: value.action, openId: call.openId, chatId: call.chatId };
    },
    execute: command => enqueue(async () => {
      const call = calls[command.callId];
      if (!call || call.openId !== command.openId || call.chatId !== command.chatId || !allowedOpenIds.has(call.openId)) return;
      if (command.action === 'cancel') {
        if (waiting(call.status)) await transition(call, 'cancelled');
        else await send(call);
        return;
      }
      if (now() >= call.expiresAt || !isCurrent(call) || ['cancelled', 'stopped'].includes(call.status)) {
        await transition(call, now() >= call.expiresAt ? 'expired' : 'cancelled');
        return;
      }
      if (['expired', 'failed'].includes(call.status) && call.reserveId) {
        call.status = 'waiting';
        call.error = undefined;
        call.waitUntil = Math.min(now() + waitMs, call.expiresAt);
        await save();
      }
      const before = call.status;
      await check(call);
      if (before === call.status) await send(call);
    }),
    poll,
    status: () => ({
      enabled: true,
      waiting: Object.values(calls).filter(call => waiting(call.status)).length,
      uncertain: Object.values(calls).filter(call => ['uncertain', 'create_uncertain'].includes(call.status)).length,
    }),
    dispose: () => { disposed = true; clearInterval(timer); return tail; },
  };
}
