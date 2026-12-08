import { randomBytes } from 'node:crypto';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const configPath = resolve(root, 'work/voice-gateway.local.json');
const logPath = resolve(root, 'work/feishu-bot.log');
let config = {};
try {
  config = JSON.parse(await readFile(configPath, 'utf8'));
} catch {}
const log = await readFile(logPath, 'utf8');
const launchUrls = [...log.matchAll(/http:\/\/127\.0\.0\.1:3082\/\?token=\S+/g)].map(match => match[0]);
if (!launchUrls.length) throw new Error('FEISHU_BOT_LAUNCH_URL_NOT_FOUND');
const next = {
  signingSecret: typeof config.signingSecret === 'string' && config.signingSecret.length >= 32
    ? config.signingSecret
    : randomBytes(32).toString('base64url'),
  publicBaseUrl: config.publicBaseUrl || 'http://127.0.0.1:3083',
  nativeVoiceEnabled: true,
  upstreamLaunchUrl: launchUrls.at(-1),
  botStatePath: resolve(root, 'work/feishu-bot-state.local.json'),
};
await writeFile(configPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
await chmod(configPath, 0o600);
