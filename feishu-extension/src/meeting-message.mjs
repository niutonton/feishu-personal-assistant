import { createHash } from 'node:crypto';

const origin = 'https://fsopen.bytedance.net';
const MAX_MESSAGE_CHARS = 2800;

export function splitMeetingText(text, maxChars = MAX_MESSAGE_CHARS) {
  const value = String(text ?? '').trim();
  if (!value) return [];
  const chunks = [];
  let remaining = value;
  while (remaining.length > maxChars) {
    let end = remaining.lastIndexOf('\n', maxChars);
    if (end < Math.floor(maxChars / 2)) end = maxChars;
    chunks.push(remaining.slice(0, end).trim());
    remaining = remaining.slice(end).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export function meetingMessageRequest(meetingId, text, key) {
  if (!/^\d{10,30}$/.test(meetingId ?? '')) throw new Error('INVALID_MEETING_ID');
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_MESSAGE_CHARS) {
    throw new Error('INVALID_MEETING_MESSAGE');
  }
  if (typeof key !== 'string' || !key) throw new Error('INVALID_MEETING_MESSAGE_KEY');
  return {
    url: `${origin}/open-apis/vc/v1/bots/message`,
    method: 'POST',
    data: {
      meeting_id: meetingId,
      msg_type: 'text',
      content: text,
      uuid: createHash('sha256').update(key).digest('hex').slice(0, 32),
    },
  };
}

export async function sendMeetingMessage(client, meetingId, text, key) {
  let response;
  try {
    response = await client.request({
      ...meetingMessageRequest(meetingId, text, key),
      timeout: 15000,
    });
  } catch (error) {
    const code = error?.response?.data?.code ?? error?.code ?? 'NETWORK_ERROR';
    throw Object.assign(new Error('MEETING_MESSAGE_FAILED'), { code });
  }
  if (response?.code !== 0) {
    throw Object.assign(new Error('MEETING_MESSAGE_FAILED'), {
      code: response?.code ?? 'INVALID_RESPONSE',
    });
  }
}
