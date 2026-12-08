import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { preflight, installStorageGuard } from '../../agent-bin/audit-storage.cjs';

test('preflight checks replacement while preserving saved credentials', async t => {
  const dir = await mkdtemp(new URL('../../work/auth-storage-test-', import.meta.url));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(`${dir}/data`);
  await writeFile(`${dir}/data/token.json`, '{"test":"original"}', { mode: 0o600 });
  await preflight(dir);
  assert.equal(await readFile(`${dir}/data/token.json`, 'utf8'), '{"test":"original"}');
});

test('preflight denies login before any remote call if existing files are unwritable', async () => {
  let loginCalls = 0;
  const denied = Object.assign(new Error('must not leak token'), { code: 'EPERM' });
  await assert.rejects(async () => {
    await preflight('/test', {
      mkdir: async () => {}, readdir: async () => ['token.json'],
      lstat: async () => ({ isFile: () => true }), open: async () => { throw denied; },
    });
    loginCalls++;
  }, error => error.code === 'AUTH_STORAGE_UNAVAILABLE' && !error.message.includes('must not leak token'));
  assert.equal(loginCalls, 0);
});

test('temporary EPERM retries the same atomic write and succeeds without a login', async () => {
  let attempts = 0;
  class Store {
    async writePathAtomic(file, data) {
      assert.equal(file, '/same/token.json'); assert.equal(data, 'same-value');
      if (++attempts < 3) throw Object.assign(new Error('locked'), { code: 'EPERM' });
      return 'saved';
    }
  }
  const uninstall = installStorageGuard(Store, {}, { wait: async () => {} });
  try {
    assert.equal(await new Store().writePathAtomic('/same/token.json', 'same-value'), 'saved');
    assert.equal(attempts, 3);
  } finally { uninstall(); }
});

test('persistent storage error survives swallowed auth errors and prevents another device login', async () => {
  let attempts = 0, logins = 0;
  class Store {
    async writePathAtomic() {
      attempts++;
      throw Object.assign(new Error('private secret'), { code: 'EPERM' });
    }
  }
  const auth = {
    async ensureBesAIAuthenticated() { try { await new Store().writePathAtomic(); } catch {} return false; },
    async resolveBesAIJwtTokenHeader() { throw new Error('请执行 audit_cli login'); },
    async loginBesAI() { logins++; return {}; },
  };
  const uninstall = installStorageGuard(Store, auth, { wait: async () => {} });
  try {
    for (const name of ['ensureBesAIAuthenticated', 'resolveBesAIJwtTokenHeader', 'loginBesAI']) {
      await assert.rejects(auth[name](), error => {
        assert.equal(error.code, 'AUTH_STORAGE_UNAVAILABLE');
        assert.equal(error.message.includes('private secret'), false);
        return true;
      });
    }
    assert.equal(attempts, 3);
    assert.equal(logins, 0);
  } finally { uninstall(); }
});
