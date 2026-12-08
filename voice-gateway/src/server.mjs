import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { signCallToken, verifyCallToken } from '../../feishu-extension/src/call-token.mjs';
import { nativeGateway } from './native-bridge.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const configPath = process.env.VOICE_GATEWAY_CONFIG || resolve(root, '../work/voice-gateway.local.json');
const config = JSON.parse(await readFile(configPath, 'utf8'));
const voiceProvider = JSON.parse(
  await readFile(resolve(root, '../work/voice-provider.local.json'), 'utf8'),
);
if (
  typeof config.signingSecret !== 'string'
  || config.signingSecret.length < 32
  || typeof config.upstreamLaunchUrl !== 'string'
  || !config.upstreamLaunchUrl.startsWith('http://127.0.0.1:')
) {
  throw new Error('VOICE_GATEWAY_CONFIG_INVALID');
}

const login = await fetch(config.upstreamLaunchUrl, { redirect: 'manual' });
const upstreamCookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
await login.body?.cancel();
if (!upstreamCookie) throw new Error('VOICE_GATEWAY_UPSTREAM_AUTH_FAILED');

const assets = new Map([
  ['/call', [config.nativeVoiceEnabled ? 'public/native.html' : 'public/index.html', 'text/html; charset=utf-8']],
  ['/app.mjs', ['../live-voice/public/app.mjs', 'text/javascript; charset=utf-8']],
  ['/style.css', ['../live-voice/public/style.css', 'text/css; charset=utf-8']],
  ['/audio-worklet.js', ['../live-voice/public/audio-worklet.js', 'text/javascript; charset=utf-8']],
  ['/playback-queue.mjs', ['../live-voice/public/playback-queue.mjs', 'text/javascript; charset=utf-8']],
  ['/assets/call.css', ['public/call.css', 'text/css; charset=utf-8']],
  ['/assets/call.mjs', ['public/call.mjs', 'text/javascript; charset=utf-8']],
  ['/assets/reply-text.mjs', ['public/reply-text.mjs', 'text/javascript; charset=utf-8']],
  ['/assets/audio.mjs', ['../voice-extension/public/audio.mjs', 'text/javascript; charset=utf-8']],
  ['/assets/native-session.mjs', ['../voice-extension/public/native-session.mjs', 'text/javascript; charset=utf-8']],
  ['/api/voice/capture.mjs', ['../voice-extension/public/capture.mjs', 'text/javascript; charset=utf-8']],
]);
const allowedApi = new Map([
  ['/api/voice/capabilities', 'GET'],
  ['/api/voice/open', 'POST'],
  ['/api/voice/audio/open', 'POST'],
  ['/api/voice/audio/push', 'POST'],
  ['/api/voice/interrupt', 'POST'],
  ['/api/voice/replies', 'GET'],
  ['/api/voice/status', 'GET'],
  ['/api/voice/command', 'POST'],
  ['/api/voice/close', 'POST'],
  ['/api/voice/speak', 'POST'],
]);
const activeCalls = new Map();
const rateLimits = new Map();

// #region debug-point C:gateway-lifecycle
const reportDebug = (hypothesisId, msg, data = {}) => fetch('http://127.0.0.1:7777/event', {
  method: 'POST',
  body: JSON.stringify({ sessionId: 'voice-gateway-drop', runId: 'post-fix', hypothesisId, location: 'voice-gateway/src/server.mjs', msg: `[DEBUG] ${msg}`, data, ts: Date.now() }),
}).catch(() => {});
process.on('uncaughtExceptionMonitor', error => { void reportDebug('C', 'gateway uncaught exception', { name: error?.name, message: error?.message }); });
// #endregion

function cookieValue(request, name) {
  for (const part of String(request.headers.cookie ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
}

function secureHeaders(contentType) {
  return {
    'Cache-Control': 'no-store',
    'Content-Type': contentType,
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; media-src 'self'; frame-ancestors 'self' https://*.feishu.cn https://*.larkoffice.com https://*.larksuite.com; base-uri 'none'",
    'Permissions-Policy': 'microphone=(self)',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  };
}

function json(response, status, value, headers = {}) {
  response.writeHead(status, { ...secureHeaders('application/json; charset=utf-8'), ...headers });
  response.end(`${JSON.stringify(value)}\n`);
}

function sessionCookie(token, maxAge = 7200) {
  return `voice_call=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}

function authenticate(request) {
  return verifyCallToken(config.signingSecret, cookieValue(request, 'voice_call'));
}

async function nativeRpc(claims, action, value = {}) {
  const response = await fetch(new URL(`/api/feishu/native/${action}`, config.upstreamLaunchUrl), {
    method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { Cookie: upstreamCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...value, chatId: claims.chatId, sessionId: claims.sessionId }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'NATIVE_UNAVAILABLE');
  return result;
}

async function requireCurrentSession(claims) {
  const state = JSON.parse(await readFile(config.botStatePath ?? resolve(root, '../work/feishu-bot-state.local.json'), 'utf8'));
  if (!claims.chatId || state.chats?.[claims.chatId]?.sessionId !== claims.sessionId) {
    throw new Error('CHAT_SESSION_CHANGED');
  }
}

function checkRateLimit(claims) {
  const now = Date.now();
  const previous = rateLimits.get(claims.nonce);
  const current = !previous || now - previous.startedAt >= 60000
    ? { startedAt: now, count: 1 }
    : { ...previous, count: previous.count + 1 };
  rateLimits.set(claims.nonce, current);
  if (current.count > 600) throw new Error('RATE_LIMITED');
}

async function readBody(request, maxBytes = 100000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('REQUEST_TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function voiceSessionId(url, body) {
  const fromQuery = url.searchParams.get('id');
  if (fromQuery) return fromQuery;
  if (!body.length || !String(requestContentType(body))) return undefined;
  try {
    return JSON.parse(body.toString('utf8'))?.voiceSessionId;
  } catch {
    return undefined;
  }
}

function requestContentType(body) {
  const first = body.subarray(0, 1).toString();
  return first === '{' || first === '[' ? 'json' : '';
}

async function proxyVoice(request, response, url, claims) {
  const abort = new AbortController();
  response.once('close', () => abort.abort());
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(60000)]);
  const method = allowedApi.get(url.pathname);
  if (!method || request.method !== method) {
    json(response, 404, { error: 'NOT_FOUND' });
    return;
  }
  if (url.pathname !== '/api/voice/close') await requireCurrentSession(claims);
  checkRateLimit(claims);
  const maxBytes = url.pathname === '/api/voice/audio/push' ? 70000 : 100000;
  let body = request.method === 'POST' ? await readBody(request, maxBytes) : Buffer.alloc(0);
  const call = activeCalls.get(claims.nonce) ?? { voiceSessions: new Set(), expiresAt: claims.exp };
  activeCalls.set(claims.nonce, call);

  if (url.pathname === '/api/voice/open') {
    body = Buffer.from(JSON.stringify({ taskSessionId: claims.sessionId }));
  } else if (url.pathname !== '/api/voice/capabilities') {
    const id = voiceSessionId(url, body);
    if (typeof id !== 'string' || (id !== claims.voiceSessionId && !call.voiceSessions.has(id))) {
      // #region debug-point B:session-map-miss
      void reportDebug('B', 'voice session authorization missing', { hasId: typeof id === 'string', mappedSessions: call.voiceSessions.size, processUptime: process.uptime() });
      // #endregion
      json(response, 403, { error: 'VOICE_SESSION_FORBIDDEN' });
      return;
    }
  }

  const upstreamUrl = new URL(`${url.pathname}${url.search}`, config.upstreamLaunchUrl);
  if (url.pathname === '/api/voice/audio/push') {
    const combined = { events: [], interim: '' };
    for (let offset = 0; offset < body.length; offset += 12800) {
      const part = body.subarray(offset, offset + 12800);
      const upstream = await fetch(upstreamUrl, {
        method: 'POST', signal,
        headers: { Cookie: upstreamCookie, 'Content-Type': 'application/octet-stream' },
        body: part,
      });
      const value = await upstream.json();
      if (!upstream.ok) {
        json(response, upstream.status, value);
        return;
      }
      combined.events.push(...(value.events ?? []));
      if (value.interim) combined.interim = value.interim;
    }
    json(response, 200, combined);
    return;
  }
  const upstream = await fetch(upstreamUrl, {
    method: request.method, signal,
    headers: {
      Cookie: upstreamCookie,
      ...(request.headers['content-type'] ? { 'Content-Type': request.headers['content-type'] } : {}),
    },
    ...(request.method === 'POST' ? { body } : {}),
  });
  const contentType = upstream.headers.get('content-type') ?? 'application/octet-stream';
  if (url.pathname === '/api/voice/open') {
    const value = await upstream.json();
    if (upstream.ok && typeof value.voiceSessionId === 'string') {
      try { await requireCurrentSession(claims); }
      catch (error) {
        await fetch(new URL('/api/voice/close', config.upstreamLaunchUrl), {
          method: 'POST', signal,
          headers: { Cookie: upstreamCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ voiceSessionId: value.voiceSessionId }),
        }).then(result => result.body?.cancel()).catch(() => {});
        throw error;
      }
    }
    if (upstream.ok && typeof value.voiceSessionId === 'string') call.voiceSessions.add(value.voiceSessionId);
    const headers = {};
    if (upstream.ok && typeof value.voiceSessionId === 'string') {
      const continued = signCallToken(config.signingSecret, {
        type: 'session',
        sessionId: claims.sessionId,
        chatId: claims.chatId,
        openId: claims.openId,
        voiceSessionId: value.voiceSessionId,
        exp: claims.exp,
      });
      headers['Set-Cookie'] = sessionCookie(continued, Math.max(1, Math.floor((claims.exp - Date.now()) / 1000)));
    }
    json(response, upstream.status, value, headers);
    return;
  }
  if (url.pathname === '/api/voice/close' && upstream.ok) {
    const id = voiceSessionId(url, body);
    if (id) call.voiceSessions.delete(id);
  }
  response.writeHead(upstream.status, secureHeaders(contentType));
  if (!upstream.body) {
    response.end();
    return;
  }
  response.flushHeaders();
  await pipeline(Readable.fromWeb(upstream.body), response, { signal });
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', 'http://voice-gateway.local');
    if (url.pathname === '/health') {
      json(response, 200, { ready: true });
      return;
    }
    if (url.pathname === '/call' && url.searchParams.has('token')) {
      const invite = verifyCallToken(config.signingSecret, url.searchParams.get('token'));
      if (invite.type !== 'invite') throw new Error('CALL_TOKEN_INVALID');
      await requireCurrentSession(invite);
      const sessionToken = signCallToken(config.signingSecret, {
        type: 'session',
        sessionId: invite.sessionId,
        chatId: invite.chatId,
        openId: invite.openId,
        exp: Date.now() + 2 * 60 * 60 * 1000,
      });
      response.writeHead(303, {
        'Cache-Control': 'no-store',
        Location: '/call',
        'Referrer-Policy': 'no-referrer',
        'Set-Cookie': sessionCookie(sessionToken),
      });
      response.end();
      return;
    }
    const claims = authenticate(request);
    if (claims.type !== 'session') throw new Error('CALL_TOKEN_INVALID');
    if (url.pathname === '/api/state' && request.method === 'GET') {
      await requireCurrentSession(claims);
      json(response, 200, await nativeRpc(claims, 'state'));
      return;
    }
    if (url.pathname === '/api/text' && request.method === 'POST') {
      if (request.headers.origin !== new URL(config.publicBaseUrl).origin) throw new Error('INVALID_ORIGIN');
      await requireCurrentSession(claims);
      checkRateLimit(claims);
      const value = JSON.parse((await readBody(request, 32000)).toString());
      if (value.sessionId !== claims.sessionId || typeof value.text !== 'string' ||
          !value.text.trim() || value.text.length > 8000 ||
          typeof value.requestId !== 'string' || value.requestId.length > 100) throw new Error('INVALID_INPUT');
      await nativeRpc(claims, 'record', { role: 'user', text: value.text, key: `text:${value.requestId}` });
      json(response, 202, await nativeRpc(claims, 'enqueue', { text: value.text, key: `text:${value.requestId}` }));
      return;
    }
    const asset = assets.get(url.pathname);
    if (asset && request.method === 'GET') {
      response.writeHead(200, secureHeaders(asset[1]));
      response.end(await readFile(resolve(root, asset[0])));
      return;
    }
    if (url.pathname.startsWith('/api/voice/')) {
      await proxyVoice(request, response, url, claims);
      return;
    }
    if (!asset) {
      json(response, 404, { error: 'NOT_FOUND' });
      return;
    }
    response.writeHead(200, secureHeaders(asset[1]));
    response.end(await readFile(resolve(root, asset[0])));
  } catch (error) {
    if (response.destroyed) return;
    if (response.headersSent) { response.destroy(); return; }
    const status = error?.message === 'CHAT_SESSION_CHANGED' ? 409
      : error?.message === 'RATE_LIMITED' ? 429
      : error?.message === 'REQUEST_TOO_LARGE' ? 413
        : 401;
    json(response, status, { error: status === 401 ? 'CALL_LINK_INVALID_OR_EXPIRED' : error.message });
  }
});

const port = Number.parseInt(process.env.PORT ?? '3083', 10);
const native = config.nativeVoiceEnabled ? nativeGateway({
  server,
  apiKey: voiceProvider.apiKey,
  voice: voiceProvider.speaker,
  model: voiceProvider.realtimeModel,
  ttsResourceId: voiceProvider.ttsResourceId,
  authenticate, requireCurrentSession, rpc: nativeRpc, origin: new URL(config.publicBaseUrl).origin,
}) : null;
server.listen(port, '127.0.0.1', () => {
  console.log(`voice gateway: http://127.0.0.1:${port}`);
  // #region debug-point A:gateway-start
  void reportDebug('A', 'gateway started', { pid: process.pid, processUptime: process.uptime() });
  // #endregion
});

const sweep = setInterval(() => {
  const now = Date.now();
  for (const [key, value] of activeCalls) if (value.expiresAt <= now) activeCalls.delete(key);
  for (const [key, value] of rateLimits) if (now - value.startedAt > 120000) rateLimits.delete(key);
}, 60000);
sweep.unref();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    // #region debug-point A:gateway-signal
    void reportDebug('A', 'gateway received signal', { signal, pid: process.pid, processUptime: process.uptime() });
    // #endregion
    clearInterval(sweep);
    native?.close();
    server.close(() => process.exit(0));
  });
}
