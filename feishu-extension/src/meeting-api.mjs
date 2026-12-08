// Native meeting transport discovery. Audio framing lives in meeting-realtime.
// The audio guide's /vc/v1/realtime/endpoint path was verified live. The API
// reference and SDK currently omit /v1 and return HTTP 404 in this environment.
const origin = 'https://fsopen.bytedance.net';

export function meetingRequest(action, identifier) {
  if (action === 'join') {
    if (!/^\d{9}$/.test(identifier ?? '')) throw new Error('需要 9 位会议号');
    return {
      url: `${origin}/open-apis/vc/v1/bots/join`, method: 'POST',
      data: { join_type: 1, join_identify: { meeting_no: identifier } },
    };
  }
  if (!/^\d{10,30}$/.test(identifier ?? '')) throw new Error('需要长数字 meeting_id，不能使用 9 位会议号');
  if (action === 'endpoint') return {
    url: `${origin}/open-apis/vc/v1/realtime/endpoint`, method: 'GET',
    params: { meeting_id: identifier },
  };
  if (action === 'leave') return {
    url: `${origin}/open-apis/vc/v1/bots/leave`, method: 'POST',
    data: { meeting_id: identifier },
  };
  throw new Error('未知会议操作');
}

export function meetingFailure(action, code) {
  // Error codes are endpoint-specific: 121003 means something different on join.
  if (action === 'join' && code === 121016) {
    return '当前会议尚未允许智能体加入；请主持人开启“AI 总结”，并在当前会议“安全”中开启“允许智能体加入会议”。';
  }
  const hints = {
    99991672: '缺少接口权限；请在当前应用后台检查权限并发布。',
    99991663: '应用访问凭证无效，请检查当前应用身份。',
  };
  const endpointHints = {
    121002: '当前应用或场景不支持该灰度能力，请确认开通范围。',
    121003: 'meeting_id 参数不正确。',
    121004: '会议不存在或已失效。',
    121005: '检查“建立会中机器人的实时连接”权限及会议访问范围。',
    121009: '主持人需开启“AI 总结”和“允许智能体加入会议”。',
    121010: '当前用户不在目标会议中。',
    121011: '机器人尚未加入目标会议，请先入会。',
  };
  return (action === 'endpoint' && endpointHints[code]) || hints[code]
    || (action === 'join' && code === 121003
      ? '检查会议号、密码、会议是否已开始、等候室及机器人入会权限。'
      : '请依据接口错误码核对应用权限、灰度资格和会议状态。');
}

async function executeMeetingRequest(client, action, identifier, { password, callId } = {}) {
  const request = meetingRequest(action, identifier);
  if (action === 'join' && password) request.data.password = password;
  if (action === 'join' && callId) request.data.call_id = callId;
  let response;
  try {
    response = await client.request({ ...request, timeout: 15000 });
  } catch (error) {
    const code = error?.response?.data?.code ?? error?.code ?? 'NETWORK_ERROR';
    // Never serialize SDK exceptions: they may contain Authorization headers.
    throw Object.assign(new Error(meetingFailure(action, Number(code))), {
      code, rejected: Number(error?.response?.data?.code) > 0,
    });
  }
  if (response?.code !== 0) {
    const code = response?.code ?? 'INVALID_RESPONSE';
    throw Object.assign(new Error(meetingFailure(action, Number(code))), { code, rejected: Number(code) > 0 });
  }
  return response.data;
}

export async function getMeetingRealtimeEndpoint(client, meetingId) {
  const data = await executeMeetingRequest(client, 'endpoint', meetingId);
  const url = new URL(data?.websocket_url);
  if (url.protocol !== 'wss:') throw new Error('接口未返回安全的 WebSocket 地址');
  return { websocketUrl: url.href, expiresTime: data.expires_time };
}

export async function runMeetingRequest(client, action, identifier, options = {}) {
  const data = await executeMeetingRequest(client, action, identifier, options);
  if (action === 'endpoint') {
    const url = new URL(data?.websocket_url);
    if (url.protocol !== 'wss:') throw new Error('接口未返回安全的 WebSocket 地址');
    return {
      action, meetingId: identifier, endpointAvailable: true,
      // The URL query contains a short-lived ticket; never print or persist it.
      websocketOrigin: url.origin, expiresTime: data.expires_time,
      audioVerified: false,
    };
  }
  if (action === 'join') {
    const meetingId = data?.meeting?.id;
    if (!/^\d{10,30}$/.test(meetingId ?? '')) throw new Error('入会响应未包含有效 meeting_id，请先核对会议状态再重试');
    return {
      action, meetingId, meetingNumber: identifier, joinAccepted: true, audioVerified: false,
      joinUser: data?.join_user,
    };
  }
  return { action, meetingId: identifier, leaveAccepted: true };
}
