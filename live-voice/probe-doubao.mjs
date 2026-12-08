// Verify permission and session creation without capturing or uploading microphone audio.
// Uses the same installed WebSocket library as voice-extension.
import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const require = createRequire(new URL('../runtime/package.json', import.meta.url));
const WebSocket = require('ws');
const configPath = new URL('../work/voice-provider.local.json', import.meta.url);
const outputPath = new URL('../work/live-voice-probe.json', import.meta.url);
const { apiKey } = JSON.parse(await readFile(configPath, 'utf8'));
if (typeof apiKey !== 'string' || !apiKey.trim()) throw new Error('豆包 API key 未配置');

const result = await new Promise(resolve => {
  let created = false;
  let settled = false;
  const socket = new WebSocket('wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue', {
    headers: { 'X-Api-Key': apiKey.trim() },
    handshakeTimeout: 10000,
    maxPayload: 1024 * 1024,
  });
  const finish = value => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    if (socket.readyState === WebSocket.OPEN) socket.close();
    else socket.terminate();
    resolve({ checkedAt: new Date().toISOString(), provider: 'doubao-duplex', model: '1.2.6.1', ...value });
  };
  const timeout = setTimeout(() => finish({ ready: false, code: 'TIMEOUT', created }), 15000);
  socket.on('error', () => finish({ ready: false, code: 'CONNECTION_FAILED' }));
  socket.on('unexpected-response', (_request, response) => {
    response.resume();
    finish({
      ready: false,
      code: response.statusCode === 403 ? 'RESOURCE_NOT_GRANTED' : `HTTP_${response.statusCode}`,
      httpStatus: response.statusCode,
    });
  });
  socket.on('open', () => socket.send(JSON.stringify({
    type: 'session.create',
    event_id: randomUUID(),
    session: {
      model: '1.2.6.1',
      instructions: '这是连接检查，请保持安静。',
      audio: {
        input: { format: { type: 'pcm', rate: 16000 } },
        output: { format: { type: 'pcm', rate: 24000 }, voice: 'zh_female_vv_uranus_bigtts' },
      },
    },
  })));
  socket.on('message', raw => {
    try {
      const event = JSON.parse(raw);
      if (event.type === 'session.created') {
        created = true;
        socket.send(JSON.stringify({ type: 'session.close', event_id: randomUUID() }));
      } else if (event.type === 'session.closed') {
        finish({ ready: created, code: created ? 'SESSION_VERIFIED' : 'UNEXPECTED_CLOSE' });
      } else if (event.type === 'error') {
        // Keep credentials, session IDs, and provider payloads out of the saved diagnostic.
        finish({ ready: false, code: String(event.error?.code ?? 'PROVIDER_ERROR').slice(0, 80) });
      }
    } catch {
      finish({ ready: false, code: 'INVALID_PROVIDER_EVENT' });
    }
  });
  socket.on('close', () => finish({ ready: false, code: 'CLOSED_BEFORE_FINALIZATION', created }));
});
await writeFile(outputPath, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
console.log(JSON.stringify(result, null, 2));
process.exitCode = result.ready ? 0 : 1;
