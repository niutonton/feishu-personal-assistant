#!/bin/bash
set -euo pipefail
SETUP_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$SETUP_ROOT"
export BYTEDCLI_REAL_BIN="$(command -v bytedcli)"
export AUDIT_CLI_REAL_BIN="$SETUP_ROOT/work/audit-cli-runtime/node_modules/.bin/audit_cli"
export FEISHU_AGENT_HOME="$SETUP_ROOT/work/test-workspace/.fakehome"
export FEISHU_AGENT_PLAYWRIGHT_BROWSERS_PATH="${FEISHU_AGENT_PLAYWRIGHT_BROWSERS_PATH:-$HOME/Library/Caches/ms-playwright}"
export PATH="$SETUP_ROOT/agent-bin:$PATH"
export DSH_HOME="$SETUP_ROOT/work/dsh-home"
export DSH_TELEMETRY_MODE=DISABLED
export LARKSUITE_CLI_CONFIG_DIR="$SETUP_ROOT/work/lark-cli-runtime"
export LARKSUITE_CLI_PROFILE="niuxiaoteng-avatar"
# #region debug-point A-D:debug-env
if [[ -f "$SETUP_ROOT/.dbg/voice-repeat-loop.env" ]]; then
  set -a
  source "$SETUP_ROOT/.dbg/voice-repeat-loop.env"
  set +a
  export DEBUG_RUN_ID="${DEBUG_RUN_ID:-pre-fix}"
fi
# #endregion
unset LARKSUITE_CLI_USER_ACCESS_TOKEN
unset LARKSUITE_CLI_APP_ID
unset LARKSUITE_CLI_APP_SECRET
unset LARKSUITE_CLI_BRAND

BOT_PID=""
cleanup() {
  if [[ -n "$BOT_PID" ]] && kill -0 "$BOT_PID" 2>/dev/null; then
    kill "$BOT_PID" 2>/dev/null || true
    wait "$BOT_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 0' INT TERM

if ! lsof -nP -iTCP:3082 -sTCP:LISTEN >/dev/null 2>&1; then
  : > "$SETUP_ROOT/work/feishu-bot.log"
  "$SETUP_ROOT/runtime/node_modules/.bin/dsh" \
    --profile feishu-bot \
    --patch "$SETUP_ROOT/feishu-extension/config/feishu.patch.yml" \
    --host 127.0.0.1 \
    --port 3082 \
    --no-open > "$SETUP_ROOT/work/feishu-bot.log" 2>&1 &
  BOT_PID=$!
fi

READY=0
for _ in {1..60}; do
  if [[ -n "$BOT_PID" ]] && ! kill -0 "$BOT_PID" 2>/dev/null; then
    break
  fi
  if grep -Eq 'http://127\.0\.0\.1:3082/\?token=' "$SETUP_ROOT/work/feishu-bot.log" \
    && lsof -nP -iTCP:3082 -sTCP:LISTEN >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.5
done
if [[ "$READY" != "1" ]]; then
  echo "飞书机器人启动失败，请检查 work/feishu-bot.log"
  exit 1
fi

# Prepare the shared Harness connection; no retired gateway modules are needed.
node "$SETUP_ROOT/voice-core/scripts/prepare-harness-config.mjs"
echo "飞书聊天与会议语音已启动，后台端口：3082。"
if [[ -z "$BOT_PID" ]]; then
  echo "复用已运行的后台，本次未创建新进程。"
  exit 0
fi
echo "请保持此窗口打开。关闭窗口将停止本次启动的服务。"
wait "$BOT_PID"
