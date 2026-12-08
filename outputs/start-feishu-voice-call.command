#!/bin/bash
set -euo pipefail
SETUP_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Compatibility entry: voice now runs inside Feishu meetings on the 3082 bot.
exec "$SETUP_ROOT/outputs/start-feishu-bot.command"
