import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

export function signCallToken(secret, claims) {
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('CALL_SECRET_INVALID');
  const payload = encode({ version: 1, nonce: randomUUID(), ...claims });
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

export function verifyCallToken(secret, token, now = Date.now()) {
  if (typeof secret !== 'string' || secret.length < 32 || typeof token !== 'string') {
    throw new Error('CALL_TOKEN_INVALID');
  }
  const parts = token.split('.');
  if (parts.length !== 2) throw new Error('CALL_TOKEN_INVALID');
  const expected = createHmac('sha256', secret).update(parts[0]).digest();
  let actual;
  try {
    actual = Buffer.from(parts[1], 'base64url');
  } catch {
    throw new Error('CALL_TOKEN_INVALID');
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error('CALL_TOKEN_INVALID');
  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    throw new Error('CALL_TOKEN_INVALID');
  }
  if (
    claims?.version !== 1
    || typeof claims.type !== 'string'
    || typeof claims.sessionId !== 'string'
    || !/^session-[A-Za-z0-9-]+$/.test(claims.sessionId)
    || !Number.isSafeInteger(claims.exp)
    || claims.exp <= now
  ) {
    throw new Error('CALL_TOKEN_INVALID');
  }
  return claims;
}
