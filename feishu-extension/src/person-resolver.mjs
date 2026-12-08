import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const parseJson = value => {
  const parsed = JSON.parse(value);
  return parsed?.data ?? parsed;
};

async function runJson(command, args, options = {}) {
  const { stdout } = await execFileAsync(command, args, {
    encoding: 'utf8',
    maxBuffer: 2 * 1024 * 1024,
    timeout: 15000,
    ...options,
  });
  return parseJson(stdout);
}

const displayNameOf = user =>
  user?.name ?? user?.localized_name ?? user?.display_name;

const enterpriseEmailOf = user =>
  user?.enterprise_email ?? user?.email;

export function createPersonResolver({
  configDir,
  profile = 'niuxiaoteng-avatar',
  logger,
  run = runJson,
}) {
  const cache = new Map();
  const larkEnv = { ...process.env, LARKSUITE_CLI_CONFIG_DIR: configDir };
  delete larkEnv.LARKSUITE_CLI_USER_ACCESS_TOKEN;
  delete larkEnv.LARKSUITE_CLI_APP_ID;
  delete larkEnv.LARKSUITE_CLI_APP_SECRET;
  delete larkEnv.LARKSUITE_CLI_BRAND;

  const resolveOne = async name => {
    if (cache.has(name)) return cache.get(name);
    const pending = (async () => {
      const result = await run('lark-cli', [
        'contact', '+search-user',
        '--query', name,
        '--exclude-external-users',
        '--has-enterprise-email',
        '--page-size', '10',
        '--as', 'user',
        '--profile', profile,
        '--json',
      ], { env: larkEnv });
      const users = (result?.users ?? []).filter(user => displayNameOf(user) === name);
      if (users.length !== 1) return null;
      const email = enterpriseEmailOf(users[0]);
      if (typeof email !== 'string' || !email.includes('@')) return null;
      const username = email.slice(0, email.indexOf('@'));
      const employee = await run('bytedcli', ['--json', 'iam', 'get-employee', username]);
      if (
        employee?.username !== username
        || employee?.displayName !== name
        || !Number.isSafeInteger(employee?.peopleId)
        || employee?.terminated === true
      ) return null;
      return {
        name,
        email,
        username,
        peopleId: employee.peopleId,
      };
    })();
    cache.set(name, pending);
    try {
      const resolved = await pending;
      if (!resolved) cache.delete(name);
      return resolved;
    } catch (error) {
      cache.delete(name);
      logger?.warn(`feishu-extension: person resolution unavailable: ${error?.name ?? 'Error'}`);
      return null;
    }
  };

  return async names => {
    const uniqueNames = [...new Set((names ?? []).filter(name =>
      typeof name === 'string' && name.trim()
    ).map(name => name.trim()))];
    if (!uniqueNames.length) return [];
    const resolved = await Promise.all(uniqueNames.map(resolveOne));
    return resolved.filter(Boolean);
  };
}
