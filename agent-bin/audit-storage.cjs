'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const storageCodes = new Set(['EPERM', 'EACCES', 'EROFS', 'ENOSPC', 'EDQUOT', 'EIO']);
function storageError(error) {
  return Object.assign(new Error(
    `AUTH_STORAGE_UNAVAILABLE (${storageCodes.has(error.code) ? error.code : 'IO'})：凭证保存失败。请修复当前凭证目录的写入权限或存储状态后重试；不要重新扫码、删除凭证或切换 HOME。`,
  ), { code: 'AUTH_STORAGE_UNAVAILABLE' });
}

// Check both existing files and atomic replacement before starting any login or
// refresh request. Never truncate a credential, copy a temp token, or change HOME.
async function preflight(sandboxDir, io = fs) {
  try {
    for (const dir of [sandboxDir, path.join(sandboxDir, 'data')]) {
      await io.mkdir(dir, { recursive: true, mode: 0o700 });
      for (const name of await io.readdir(dir)) {
        if (!name.endsWith('.json')) continue;
        const file = path.join(dir, name);
        const info = await io.lstat(file);
        if (!info.isFile()) continue;
        const handle = await io.open(file, 'r+');
        await handle.close();
      }
      const probe = path.join(dir, `.storage-probe-${randomUUID()}`);
      try {
        await io.writeFile(probe, 'old', { flag: 'wx', mode: 0o600 });
        await io.writeFile(`${probe}.tmp`, 'new', { flag: 'wx', mode: 0o600 });
        await io.rename(`${probe}.tmp`, probe);
      } finally {
        await io.rm(`${probe}.tmp`, { force: true }).catch(() => {});
        await io.rm(probe, { force: true }).catch(() => {});
      }
    }
  } catch (error) { throw storageError(error); }
}

// Scoped to this CLI process; no edits to installed packages. Retry only the
// identical atomic write for transient EPERM/EBUSY, without permission fallback.
function installStorageGuard(StateStore, auth, { wait = delay } = {}) {
  const original = StateStore.prototype.writePathAtomic;
  let failure;
  StateStore.prototype.writePathAtomic = async function (...args) {
    if (failure) throw failure;
    for (let attempt = 0; ; attempt++) {
      try { return await original.apply(this, args); }
      catch (error) {
        if (['EPERM', 'EBUSY'].includes(error.code) && attempt < 2) {
          await wait(100 * (attempt + 1)); continue;
        }
        if (storageCodes.has(error.code) || error.code === 'EBUSY') {
          failure = storageError(error);
          throw failure;
        }
        throw error;
      }
    }
  };
  const originals = new Map();
  for (const name of ['loginBesAI', 'checkBesAI', 'refreshBesAIAccessToken',
    'ensureBesAIAuthenticated', 'resolveBesAIJwtTokenHeader', 'resolveBesAIByteCloudJwtToken']) {
    if (typeof auth[name] !== 'function') continue;
    const fn = auth[name];
    originals.set(name, fn);
    auth[name] = async function (...args) {
      if (failure) throw failure;
      try {
        const result = await fn.apply(this, args);
        if (failure) throw failure; // SDK/CLI may have swallowed the write error.
        return result;
      } catch (error) {
        if (failure) throw failure;
        if (storageCodes.has(error.code)) throw storageError(error);
        throw error;
      }
    };
  }
  return () => {
    StateStore.prototype.writePathAtomic = original;
    for (const [name, fn] of originals) auth[name] = fn;
  };
}
module.exports = { preflight, installStorageGuard, storageError };
