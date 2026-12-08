import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareHarnessConfig } from '../scripts/prepare-harness-config.mjs';
import { instructions, providerFailureMessage } from '../src/doubao-realtime.mjs';
import { Harness } from '../src/harness.mjs';

test('voice instructions never invent a topic for ambiguous progress questions', () => {
  const prompt = instructions('', 'meeting', true);
  assert.match(prompt, /现在什么进度/);
  assert.match(prompt, /唯一仍在执行的后台任务/);
  assert.match(prompt, /不得自行联想到当前日期、农历、节气/);
  assert.match(prompt, /只问一个简短澄清问题/);
  assert.match(prompt, /不得重复同一句话、循环改写/);
});

test('provider failures retain safe code, type, and message details', () => {
  assert.equal(providerFailureMessage({
    type: 'error',
    error: {
      code: 45000000,
      type: 'session_error',
      message: 'payload rejected at wss://provider.example/private',
    },
  }), '语音服务错误：45000000 / session_error / payload rejected at [url hidden]');
});

test('connection preparation and RPC use the latest local launch origin without gateway config', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'voice-core-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logPath = join(directory, 'service.log'), configPath = join(directory, 'connection.json');
  await writeFile(logPath, 'http://127.0.0.1:3082/?token=old\nhttp://127.0.0.1:4082/?token=new\n');
  await prepareHarnessConfig({ logPath, configPath });
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  assert.deepEqual(config, { upstreamLaunchUrl: 'http://127.0.0.1:4082/?token=new' });
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url: String(url), options });
    if (requests.length === 1) return new Response(null, { status: 302, headers: { 'set-cookie': 'session=test; HttpOnly' } });
    return Response.json({ result: { ok: true, value: { items: [] } } });
  });
  const harness = new Harness(pathToFileURL(`${directory}/`), { configUrl: pathToFileURL(configPath) });
  assert.deepEqual(await harness.rpc('list', { _request: {} }), { items: [] });
  assert.equal(requests[0].url, config.upstreamLaunchUrl);
  assert.equal(requests[0].options.redirect, 'manual');
  assert.equal(requests[1].url, 'http://127.0.0.1:4082/api/session/list');
  assert.equal(requests[1].options.headers.Cookie, 'session=test');
  assert.equal(await new Harness(pathToFileURL(`${directory}/`), { sessionBound: true }).create('existing'), 'existing');
  await assert.rejects(harness.create(), /新建后台会话配置/);
  await writeFile(configPath, JSON.stringify({ upstreamLaunchUrl: 'https://example.com/?token=test' }));
  await assert.rejects(harness.login(), /回环地址/);
  assert.equal(requests.length, 2);
  await writeFile(logPath, 'not ready');
  await assert.rejects(prepareHarnessConfig({ logPath, configPath }), /LAUNCH_URL_NOT_FOUND/);
});

test('legacy lab keeps its own new-session settings and shared constructor accepts explicit settings', async () => {
  const { Harness: LabHarness } = await import('../../live-voice/src/harness.mjs');
  const root = new URL('file:///tmp/voice-core-test/');
  const lab = new LabHarness(root);
  let request;
  lab.rpc = async (method, args) => { request = { method, ...args }; return { sessionId: 'new' }; };
  assert.equal(await lab.create(), 'new');
  assert.deepEqual(request, { method: 'create', request: { agentPreset: 'live-query', cwd: '/tmp/voice-core-test/live-voice/' } });
  assert.equal(lab.configUrl.href, new URL('work/voice-gateway.local.json', root).href);
  const shared = new Harness(root, { createRequest: { agentPreset: 'headless', cwd: '/tmp' } });
  shared.rpc = lab.rpc;
  await shared.create();
  assert.deepEqual(request.request, { agentPreset: 'headless', cwd: '/tmp' });
});
