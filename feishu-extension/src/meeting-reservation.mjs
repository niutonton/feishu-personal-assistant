const origin = 'https://fsopen.bytedance.net';
const validId = id => typeof id === 'string' && /^\d{10,30}$/.test(id);

export function quickMeetingFailure(error) {
  const code = Number(error?.code);
  if (code === 99991672) return '应用缺少会议预约权限，请维护者开通“更新会议预约信息”和“获取会议预约信息”并发布应用。';
  if (code === 121005) return '应用无权访问该会议预约，请维护者检查会议归属人和应用的数据权限范围。';
  if (code === 121016) return '请进入会议，开启“AI 总结”，并在“安全”中开启“允许智能体加入会议”；开启后我会自动加入。';
  if (error?.code === 'MEETING_ALREADY_ACTIVE') return '你已有语音会议，请先结束原会议或将我移出，再发起新通话。';
  if (error?.code === 'MEETING_STOPPED') return '这场通话已结束，请重新点击“语音通话”。';
  if (error?.code === 'UNCERTAIN_CREATE') return '上一次会议创建结果暂未确认，为避免重复创建，请稍后重试。';
  return `会议操作未完成（${error?.code ?? 'MEETING_ERROR'}）。可先在飞书会议中手动邀请我加入。`;
}

async function request(client, options) {
  let response;
  try {
    response = await client.request({ ...options, timeout: 15000 });
  } catch (error) {
    throw Object.assign(new Error('MEETING_RESERVATION_FAILED'), {
      code: error?.response?.data?.code ?? 'NETWORK_ERROR',
      rejected: Number(error?.response?.data?.code) > 0,
    });
  }
  if (response?.code !== 0) throw Object.assign(new Error('MEETING_RESERVATION_FAILED'), {
    code: response?.code ?? 'INVALID_RESPONSE', rejected: Number(response?.code) > 0,
  });
  return response.data;
}

export async function reserveQuickMeeting(client, { openId, expiresAt }) {
  if (!/^ou_[A-Za-z0-9_]+$/.test(openId) || !Number.isSafeInteger(expiresAt)) throw new Error('INVALID_MEETING_OWNER');
  const data = await request(client, {
    url: `${origin}/open-apis/vc/v1/reserves/apply`, method: 'POST',
    params: { user_id_type: 'open_id' },
    data: {
      owner_id: openId, end_time: String(Math.floor(expiresAt / 1000)),
      meeting_settings: {
        topic: '与分分身语音通话', meeting_initial_type: 1, auto_record: false,
        assign_host_list: [{ id: openId, user_type: 1 }],
      },
    },
  });
  const reserve = data?.reserve;
  if (!validId(reserve?.id) || !/^\d{9}$/.test(reserve?.meeting_no ?? '')) throw new Error('INVALID_RESERVATION_RESPONSE');
  // Use the returned meeting URL, not the app_link template containing {?}.
  const url = new URL(reserve.url);
  if (url.protocol !== 'https:' || url.username || url.password
      || !['vc.feishu.cn', 'vc.larkoffice.com', 'vc.larksuite.com', 'meetings.feishu.cn'].includes(url.hostname)) {
    throw new Error('INVALID_MEETING_URL');
  }
  return {
    reserveId: reserve.id, meetingNumber: reserve.meeting_no, url: url.href,
    password: reserve.password,
  };
}

export async function activeReservedMeeting(client, reserveId) {
  if (!validId(reserveId)) throw new Error('INVALID_RESERVATION_ID');
  try {
    const data = await request(client, {
      url: `${origin}/open-apis/vc/v1/reserves/${reserveId}/get_active_meeting`, method: 'GET',
      params: { user_id_type: 'open_id', with_participants: true },
    });
    const meeting = data?.meeting;
    if (!meeting) return null;
    if (!validId(meeting.id)) throw new Error('INVALID_ACTIVE_MEETING');
    return meeting;
  } catch (error) {
    if (Number(error.code) === 121004) return null; // No active meeting yet.
    throw error;
  }
}
