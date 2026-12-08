import assert from 'node:assert/strict';
import test from 'node:test';
import {
  meetingMessageRequest,
  sendMeetingMessage,
  splitMeetingText,
} from '../src/meeting-message.mjs';

test('builds idempotent in-meeting text requests without embedding credentials', () => {
  const request = meetingMessageRequest(
    '7689584819257609154',
    '后台任务已完成',
    'meeting-task:task-1:result:0',
  );
  assert.equal(request.method, 'POST');
  assert.equal(request.data.meeting_id, '7689584819257609154');
  assert.equal(request.data.msg_type, 'text');
  assert.equal(request.data.content, '后台任务已完成');
  assert.match(request.data.uuid, /^[a-f0-9]{32}$/);
  assert.equal(JSON.stringify(request).includes('Authorization'), false);
});

test('splits long meeting results at readable boundaries', () => {
  const chunks = splitMeetingText(`${'甲'.repeat(1700)}\n${'乙'.repeat(1700)}`, 2000);
  assert.deepEqual(chunks.map(chunk => chunk.length), [1700, 1700]);
  assert.equal(chunks.join(''), `${'甲'.repeat(1700)}${'乙'.repeat(1700)}`);
});

test('surfaces only safe meeting API error codes', async () => {
  await assert.rejects(sendMeetingMessage({
    request: async () => ({ code: 99991672, msg: 'Authorization: Bearer SECRET' }),
  }, '7689584819257609154', '进度', 'task:progress'), error => {
    assert.equal(error.code, 99991672);
    assert.equal(error.message.includes('SECRET'), false);
    return true;
  });
  await assert.rejects(sendMeetingMessage({
    request: async () => {
      throw Object.assign(new Error('Authorization: Bearer SECRET'), {
        response: { data: { code: 99991672 } },
      });
    },
  }, '7689584819257609154', '进度', 'task:progress:thrown'), error => {
    assert.equal(error.code, 99991672);
    assert.equal(error.message.includes('SECRET'), false);
    return true;
  });
});
