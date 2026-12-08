import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signCallToken } from '../../feishu-extension/src/call-token.mjs';

test('gateway rejects stale invites/cookies and closes a voice opened during a switch', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'voice-switch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const statePath = join(directory, 'state.json');
  const save = id => writeFile(statePath, JSON.stringify({ chats: { oc_test: { sessionId: id } } }));
  await save('session-a');
  let opens = 0;
  let closes = 0;
  let switchDuringOpen = false;
  const upstream = createServer(async (req, res) => {
    if (req.url === '/login') {
      res.writeHead(200, { 'Set-Cookie': 'auth=test; HttpOnly' }); res.end(); return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/voice/open') {
      opens++;
      if (switchDuringOpen) await save('session-b');
      res.end(JSON.stringify({ voiceSessionId: 'voice-test' }));
    } else {
      if (req.url === '/api/voice/close') closes++;
      res.end('{}');
    }
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const reserve = createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const configPath = join(directory, 'config.json');
  const secret = 'test-only-signing-secret-over-thirty-two-characters';
  await writeFile(configPath, JSON.stringify({
    signingSecret: secret, botStatePath: statePath,
    upstreamLaunchUrl: `http://127.0.0.1:${upstream.address().port}/login`,
  }));
  const process = spawn(globalThis.process.execPath, ['voice-gateway/src/server.mjs'], {
    cwd: new URL('../..', import.meta.url),
    env: { ...globalThis.process.env, PORT: String(port), VOICE_GATEWAY_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (process.exitCode === null) { process.kill('SIGTERM'); await once(process, 'exit'); }
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('gateway startup timed out')), 5000);
    process.stdout.on('data', data => {
      if (data.toString().includes('voice gateway:')) { clearTimeout(timeout); resolve(); }
    });
    process.once('exit', () => { clearTimeout(timeout); reject(new Error('gateway exited early')); });
  });
  const base = `http://127.0.0.1:${port}`;
  const claims = { sessionId: 'session-a', chatId: 'oc_test', openId: 'ou_test', exp: Date.now() + 60000 };
  const invite = signCallToken(secret, { ...claims, type: 'invite' });
  const cookie = `voice_call=${signCallToken(secret, { ...claims, type: 'session', voiceSessionId: 'voice-test' })}`;
  const request = (path, body) => fetch(base + path, {
    method: body ? 'POST' : 'GET', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  assert.equal((await fetch(`${base}/call?token=${invite}`, { redirect: 'manual' })).status, 303);
  assert.equal((await request('/api/voice/open', {})).status, 200);
  await save('session-b');
  assert.equal((await fetch(`${base}/call?token=${invite}`, { redirect: 'manual' })).status, 409);
  const stale = await request('/api/voice/command', { voiceSessionId: 'voice-test' });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error, 'CHAT_SESSION_CHANGED');
  assert.equal((await request('/api/voice/open', {})).status, 409);
  assert.equal(opens, 1);
  assert.equal((await request('/api/voice/close', { voiceSessionId: 'voice-test' })).status, 200);
  await save('session-a');
  switchDuringOpen = true;
  assert.equal((await request('/api/voice/open', {})).status, 409);
  assert.equal(closes, 2);
});
