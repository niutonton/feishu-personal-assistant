import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { runMeetingRequest } from './meeting-api.mjs';

const validId = id => typeof id === 'string' && /^\d{10,30}$/.test(id);
// Real v2 event deliveries wrap identity in {open_id, union_id, user_id};
// the SDK declaration and bots/events HTTP responses may use plain strings.
// Never compare union_id/user_id to the Open ID allowlist.
const participantOpenId = participant => {
  const id = participant?.id;
  const value = typeof id === 'string' ? id : id?.open_id;
  return typeof value === 'string' && value.startsWith('ou_') ? value : undefined;
};
const eventTime = value => {
  if (typeof value !== 'string') return NaN;
  if (/^\d{10}$/.test(value)) return Number(value) * 1000;
  if (/^\d{13}$/.test(value)) return Number(value);
  return Date.parse(value);
};
const origin = 'https://fsopen.bytedance.net';

// Invitations and user-created quick calls can join. A removed bot never
// rejoins automatically; starting audio does not cancel background work.
export async function createMeetingLifecycle({
  client, appId, botOpenId, allowedOpenIds, statePath, logger,
  onJoined = async () => {}, onStopped = async () => {}, onActivity = async () => {}, audioStatus = () => ({}),
  now = Date.now, pollMs = 1000,
}) {
  let state = { meetings: {}, invitations: {}, stopped: {} };
  try {
    const stored = JSON.parse(await readFile(statePath, 'utf8'));
    if (!stored.meetings || !stored.invitations || !stored.stopped) throw new Error('INVALID_MEETING_STATE');
    state = stored;
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Cannot load meeting lifecycle state');
  }
  await mkdir(dirname(statePath), { recursive: true });
  let disposed = false;
  let tail = Promise.resolve();
  let pollPending = false;
  const cursors = new Map();
  const metrics = {
    receivedInvites: 0, invitations: 0, joined: 0, stopped: 0, failed: 0,
    lastError: null, lastIgnored: null,
  };
  const save = async () => {
    const path = `${statePath}.${randomUUID()}.tmp`;
    await writeFile(path, JSON.stringify(state), { mode: 0o600 });
    await rename(path, statePath);
  };
  const report = error => {
    metrics.failed++;
    // SDK errors may contain Authorization headers; log only an error code.
    metrics.lastError = String(error?.response?.data?.code ?? error?.code ?? 'MEETING_ERROR');
    logger.warn(`feishu-meeting: failed (${metrics.lastError})`);
  };
  const enqueue = (work, propagate = false) => {
    const result = tail.then(() => disposed ? undefined : work());
    tail = result.catch(report);
    return propagate ? result : tail;
  };
  const request = async options => {
    const response = await client.request({ ...options, timeout: 15000 });
    if (response?.code !== 0) throw Object.assign(new Error('MEETING_API_FAILED'), { code: response?.code });
    return response.data;
  };
  const stop = async (meetingId, reason, time = now()) => {
    const existed = Boolean(state.meetings[meetingId]);
    delete state.meetings[meetingId];
    cursors.delete(meetingId);
    state.stopped[meetingId] = Math.max(state.stopped[meetingId] ?? 0, time);
    await save();
    if (existed) {
      metrics.stopped++;
      logger.info(`feishu-meeting: stopped ${meetingId} (${reason})`);
      // Closing meeting transport must not cancel a Harness background task.
      await onStopped({ meetingId, reason });
    }
  };
  const activity = async item => {
    const meetingId = item?.meeting?.id;
    const meeting = state.meetings[meetingId];
    if (!meeting) return;
    await onActivity({
      meetingId,
      eventType: item.activity_event_type,
      payload: item,
    });
    if (item.activity_event_type === 'participant_left') {
      for (const left of item.participant_left_items ?? []) {
        const time = eventTime(left.leave_time);
        if (participantOpenId(left.participant) !== meeting.selfId || !Number.isFinite(time)) continue;
        if (time < meeting.joinedAt || time <= (state.stopped[meetingId] ?? 0)) continue;
        await stop(meetingId, 'bot-left', time);
        break;
      }
    }
  };
  const invite = data => enqueue(async () => {
    metrics.receivedInvites++;
    const ignore = reason => {
      metrics.lastIgnored = reason;
      logger.info(`feishu-meeting: invitation ignored (${reason})`);
    };
    const meetingId = data?.meeting?.id;
    const number = data?.meeting?.meeting_no;
    const invitedAt = eventTime(data?.invite_time);
    if (data?.app_id && data.app_id !== appId) return ignore('wrong-app');
    if (!allowedOpenIds.has(participantOpenId(data?.inviter))) return ignore('inviter-not-authorized');
    if (!validId(meetingId) || !/^\d{9}$/.test(number ?? '')) return ignore('invalid-meeting');
    if (!Number.isFinite(invitedAt) || now() - invitedAt > 300000 || invitedAt > now() + 60000) return ignore('expired-invitation');
    if (invitedAt <= (state.stopped[meetingId] ?? 0)) return ignore('invited-before-departure');
    if (data?.bot?.id && participantOpenId(data.bot) !== botOpenId) return ignore('wrong-bot');
    if (!data?.call_id || typeof data.call_id !== 'string') return ignore('missing-call-id');
    const key = createHash('sha256').update(data.call_id).digest('hex');
    if (state.invitations[key]) return;
    for (const [id, time] of Object.entries(state.invitations)) {
      if (now() - time > 86400000) delete state.invitations[id];
    }
    for (const [id, time] of Object.entries(state.stopped)) {
      if (now() - time > 86400000) delete state.stopped[id];
    }
    state.invitations[key] = now();
    metrics.invitations++;
    // Persist receipt before any external write. A timeout/restart must never
    // cause an old invitation to pull a removed bot back into the meeting.
    await save();
    if (state.meetings[meetingId] || disposed) return;
    const joinedAt = Math.floor(now() / 1000) * 1000;
    const inviterOpenId = participantOpenId(data.inviter);
    state.meetings[meetingId] = {
      meetingId, meetingNumber: number, inviterOpenId,
      selfId: botOpenId, joinedAt, status: 'joining',
    };
    await save();
    let result;
    try {
      result = await runMeetingRequest(client, 'join', number, { callId: data.call_id });
    } catch (error) {
      // The write may have reached the server. Keep it as uncertain and use
      // read-only reconciliation; never retry the join automatically.
      state.meetings[meetingId].status = 'uncertain';
      await save();
      throw error;
    }
    if (result.meetingId !== meetingId) {
      await stop(meetingId, 'meeting-id-mismatch');
      throw Object.assign(new Error('MEETING_ID_MISMATCH'), { code: 'MEETING_ID_MISMATCH' });
    }
    state.meetings[meetingId].selfId = participantOpenId(result.joinUser) || botOpenId;
    state.meetings[meetingId].status = 'joined';
    await save();
    metrics.joined++;
    logger.info(`feishu-meeting: joined ${meetingId}`);
    await onJoined({ meetingId, meetingNumber: number, inviterOpenId });
  });
  const activities = data => enqueue(async () => {
    if (data?.app_id && data.app_id !== appId) return;
    for (const item of data?.meeting_activity_items ?? []) await activity(item);
  });
  const ended = data => enqueue(async () => {
    if (data?.app_id && data.app_id !== appId) return;
    const id = data?.meeting?.id;
    if (validId(id)) await stop(id, 'meeting-ended');
  });
  const joinRequested = input => enqueue(async () => {
    const { meetingId, meetingNumber, openId, chatId, sessionId, password } = input;
    if (!allowedOpenIds.has(openId) || !validId(meetingId) || !/^\d{9}$/.test(meetingNumber)
        || !/^oc_[A-Za-z0-9_]+$/.test(chatId) || !/^session-[A-Za-z0-9-]+$/.test(sessionId)) {
      throw Object.assign(new Error('INVALID_QUICK_MEETING'), { code: 'INVALID_QUICK_MEETING' });
    }
    if (state.stopped[meetingId]) throw Object.assign(new Error('MEETING_STOPPED'), { code: 'MEETING_STOPPED' });
    const existing = state.meetings[meetingId];
    if (existing) {
      if (existing.inviterOpenId !== openId || existing.binding?.sessionId !== sessionId) {
        throw Object.assign(new Error('MEETING_BINDING_CONFLICT'), { code: 'MEETING_BINDING_CONFLICT' });
      }
      if (existing.status === 'joined') return { meetingId };
      throw Object.assign(new Error('JOIN_UNCERTAIN'), { code: 'JOIN_UNCERTAIN' });
    }
    const meeting = {
      meetingId, meetingNumber, inviterOpenId: openId,
      selfId: botOpenId, joinedAt: Math.floor(now() / 1000) * 1000, status: 'joining',
      binding: { chatId, sessionId, ownerOpenId: openId },
    };
    state.meetings[meetingId] = meeting;
    await save();
    let result;
    try {
      result = await runMeetingRequest(client, 'join', meetingNumber, { password });
      if (result.meetingId !== meetingId) throw Object.assign(new Error('MEETING_ID_MISMATCH'), { code: 'MEETING_ID_MISMATCH' });
    } catch (error) {
      // Only a definite permission rejection permits the quick-call poller to
      // try again after the host enables agents. Timeouts remain uncertain.
      if (error.rejected && Number(error.code) === 121016) delete state.meetings[meetingId];
      else meeting.status = 'uncertain';
      await save();
      throw error;
    }
    meeting.selfId = participantOpenId(result.joinUser) || botOpenId;
    meeting.status = 'joined';
    await save();
    metrics.joined++;
    await onJoined({ meetingId, meetingNumber, inviterOpenId: openId, binding: meeting.binding });
    return { meetingId };
  }, true);
  const reconcile = () => enqueue(async () => {
    for (const [meetingId, meeting] of Object.entries(state.meetings)) {
      if (disposed) return;
      try {
        // Only own membership changes are consumed. No transcript or roster is
        // stored, and a meeting with nobody else in it is left untouched.
        for (let page = 0; page < 5 && state.meetings[meetingId]; page++) {
          const data = await request({
            url: `${origin}/open-apis/vc/v1/bots/events`, method: 'GET',
            params: {
              meeting_id: meetingId, page_size: 100, user_id_type: 'open_id',
              ...(cursors.has(meetingId) ? { page_token: cursors.get(meetingId) } : {}),
            },
          });
          if (!Array.isArray(data?.events)) throw new Error('INVALID_MEETING_EVENTS');
          for (const event of data.events) {
            await activity({
              ...event.payload,
              meeting: event.payload?.meeting ?? { id: meetingId },
              activity_event_type: event.event_type ?? event.payload?.activity_event_type,
            });
            if (!state.meetings[meetingId]) break;
          }
          if (!state.meetings[meetingId]) break;
          if (data.page_token) {
            const previous = cursors.get(meetingId);
            cursors.set(meetingId, data.page_token);
            if (data.has_more && previous === data.page_token) throw new Error('REPEATED_MEETING_CURSOR');
          } else if (data.has_more) throw new Error('MISSING_MEETING_CURSOR');
          if (!data.has_more) break;
        }
        if (state.meetings[meetingId] && meeting.status !== 'joined') {
          meeting.status = 'joined';
          await save();
          await onJoined({
            meetingId, meetingNumber: meeting.meetingNumber,
            inviterOpenId: meeting.inviterOpenId, binding: meeting.binding, restored: true,
          });
        }
      } catch (error) {
        const code = Number(error?.response?.data?.code ?? error?.code);
        // These codes belong to bots/events, not to join or endpoint.
        if ([120004, 10005, 20001].includes(code)) await stop(meetingId, 'membership-ended');
        else report(error);
      }
    }
  });
  const timer = setInterval(() => {
    if (pollPending) return;
    pollPending = true;
    void reconcile().finally(() => { pollPending = false; });
  }, pollMs);
  timer.unref?.();
  for (const meeting of Object.values(state.meetings)) {
    if (meeting.status === 'joined') await onJoined({
      meetingId: meeting.meetingId,
      meetingNumber: meeting.meetingNumber,
      inviterOpenId: meeting.inviterOpenId,
      binding: meeting.binding,
      restored: true,
    });
  }
  return {
    handlers: {
      'vc.bot.meeting_invited_v1': invite,
      'vc.bot.meeting_activity_v1': activities,
      'vc.bot.meeting_ended_v1': ended,
    },
    reconcile,
    joinRequested,
    meetingState: meetingId => state.stopped[meetingId] ? 'stopped' : state.meetings[meetingId]?.status,
    hasMeetingFor: openId => Object.values(state.meetings).some(meeting => meeting.inviterOpenId === openId),
    status: () => ({
      enabled: true, autoLeaveWhenAlone: false,
      trackedMeetings: Object.keys(state.meetings).length, ...metrics, ...audioStatus(),
    }),
    dispose: () => { disposed = true; clearInterval(timer); return tail; },
  };
}
