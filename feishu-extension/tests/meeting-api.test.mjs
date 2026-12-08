import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getMeetingRealtimeEndpoint,
  meetingFailure,
  meetingRequest,
  runMeetingRequest,
} from '../src/meeting-api.mjs';

test('meeting discovery separates the nine-digit number from meeting ID', () => {
  assert.throws(() => meetingRequest('endpoint', '123456789'), /meeting_id/);
  assert.throws(() => meetingRequest('join', '7637153505870482380'), /9 位/);
  assert.deepEqual(meetingRequest('join', '123456789').data, {
    join_type: 1, join_identify: { meeting_no: '123456789' },
  });
});

test('endpoint check never exposes the ticket or claims that audio was verified', async () => {
  const client = { request: async () => ({
    code: 0, data: {
      websocket_url: 'wss://open.feishu.cn/open-apis/vc/v1/bots/realtime?ticket=SECRET',
      expires_time: '1790250000',
    },
  }) };
  const result = await runMeetingRequest(client, 'endpoint', '7637153505870482380');
  assert.equal(result.endpointAvailable, true);
  assert.equal(result.audioVerified, false);
  assert.equal(JSON.stringify(result).includes('SECRET'), false);
  assert.equal((await getMeetingRealtimeEndpoint(client, '7637153505870482380')).websocketUrl.includes('SECRET'), true);
});

test('meeting errors retain only safe codes and use endpoint-specific explanations', async () => {
  const client = { request: async () => {
    throw Object.assign(new Error('Authorization: Bearer SECRET'), {
      response: { data: { code: 121011 } },
    });
  } };
  await assert.rejects(runMeetingRequest(client, 'endpoint', '7637153505870482380'), error => {
    assert.equal(error.code, 121011);
    assert.match(error.message, /尚未加入/);
    assert.equal(error.message.includes('SECRET'), false);
    return true;
  });
  assert.match(meetingFailure('join', 121003), /等候室/);
  assert.match(meetingFailure('endpoint', 121003), /参数/);
});

test('failed join never proceeds to endpoint discovery or retries the write', async () => {
  let calls = 0;
  await assert.rejects(runMeetingRequest({ request: async () => {
    calls += 1;
    return { code: 121003 };
  } }, 'join', '123456789'), /会议号/);
  assert.equal(calls, 1);
});
