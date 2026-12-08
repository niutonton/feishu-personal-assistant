import assert from 'node:assert/strict';
import test from 'node:test';
import { signCallToken, verifyCallToken } from '../../feishu-extension/src/call-token.mjs';

const secret = 'test-secret-that-is-at-least-thirty-two-characters';

test('signs and verifies scoped call claims', () => {
  const token = signCallToken(secret, {
    type: 'invite',
    sessionId: 'session-abc-123',
    chatId: 'oc_test',
    openId: 'ou_test',
    exp: 2000,
  });
  const claims = verifyCallToken(secret, token, 1000);
  assert.equal(claims.type, 'invite');
  assert.equal(claims.sessionId, 'session-abc-123');
  assert.equal(claims.chatId, 'oc_test');
});

test('rejects expired and modified call tokens', () => {
  const token = signCallToken(secret, {
    type: 'invite',
    sessionId: 'session-abc',
    exp: 2000,
  });
  assert.throws(() => verifyCallToken(secret, token, 2000), /CALL_TOKEN_INVALID/);
  assert.throws(() => verifyCallToken(secret, `${token}x`, 1000), /CALL_TOKEN_INVALID/);
});
