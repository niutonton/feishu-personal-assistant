import { chmod, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Extract only the local Harness launch URL; never print its credential. */
export async function prepareHarnessConfig({ logPath, configPath }) {
  const log = await readFile(logPath, 'utf8');
  const urls = [...log.matchAll(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/g)];
  if (!urls.length) throw new Error('FEISHU_BOT_LAUNCH_URL_NOT_FOUND');
  const upstreamLaunchUrl = new URL(urls.at(-1)[0]).href;
  const temporary = `${configPath}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ upstreamLaunchUrl }, null, 2)}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, configPath);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = new URL('../../', import.meta.url);
  await prepareHarnessConfig({
    logPath: fileURLToPath(new URL('work/feishu-bot.log', root)),
    configPath: fileURLToPath(new URL('work/harness-connection.local.json', root)),
  });
}
