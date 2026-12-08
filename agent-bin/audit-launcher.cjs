'use strict';
const { realpath } = require('node:fs/promises');
const { createRequire } = require('node:module');
const path = require('node:path');
const { preflight, installStorageGuard } = require('./audit-storage.cjs');

async function main() {
  const entry = await realpath(process.env.AUDIT_CLI_REAL_BIN);
  const cliRequire = createRequire(entry);
  const sdkEntry = cliRequire.resolve('@ad-audit/bes-ai-sdk');
  const { StateStore } = require(path.join(path.dirname(sdkEntry), 'src/state-store.js'));
  const auth = require(path.join(path.dirname(entry), 'services/bes-ai-auth.js'));
  if (!process.argv.slice(2).some(arg => ['--help', '-h', '--version', '-V'].includes(arg))) {
    await preflight(auth.getSandboxDir());
  }
  installStorageGuard(StateStore, auth);
  process.argv[1] = entry;
  require(entry);
}
main().catch(error => {
  // Never print the original SDK exception, request, headers or credential data.
  process.stderr.write(JSON.stringify({
    success: false,
    error: error.code === 'AUTH_STORAGE_UNAVAILABLE' ? error.message : 'AUDIT_LAUNCH_FAILED：请检查本地 audit_cli 安装和启动配置',
  }) + '\n');
  process.exitCode = 1;
});
