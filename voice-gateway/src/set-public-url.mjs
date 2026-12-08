import { chmod, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const publicBaseUrl = process.argv[2];
if (
  !/^https:\/\/[A-Za-z0-9.-]+$/.test(publicBaseUrl ?? '')
  && !/^http:\/\/127\.0\.0\.1:\d+$/.test(publicBaseUrl ?? '')
) throw new Error('PUBLIC_URL_INVALID');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const configPath = resolve(root, 'work/voice-gateway.local.json');
const config = JSON.parse(await readFile(configPath, 'utf8'));
const temporary = `${configPath}.${process.pid}.tmp`;
await writeFile(temporary, `${JSON.stringify({ ...config, publicBaseUrl }, null, 2)}\n`, { mode: 0o600 });
await chmod(temporary, 0o600);
await rename(temporary, configPath);
