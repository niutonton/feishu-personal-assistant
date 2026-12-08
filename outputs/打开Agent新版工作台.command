#!/bin/bash
set -euo pipefail
WORKBENCH_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$WORKBENCH_ROOT"
python3 - <<'PY'
import json
import pathlib
import shutil
import subprocess
import time
import urllib.parse
import urllib.request

root = pathlib.Path.cwd()
native = json.loads((root / 'work/feishu-native/state.json').read_text())
state = json.loads((root / 'work/feishu-bot-state.local.json').read_text())
meetings = json.loads((root / 'work/feishu-bot-state.local.json.meetings').read_text())
active = {m.get('binding', {}).get('sessionId') for m in meetings.get('meetings', {}).values() if m.get('status') == 'joined'}
owned = lambda entry: any(h.get('sessionId') == entry.get('sessionId') for h in state.get('history', {}).get(entry.get('chatId'), []))
links = [(token, entry) for token, entry in native.get('workbenches', {}).items()
         if owned(entry) and time.time() * 1000 - entry.get('createdAt', 0) < 7 * 24 * 60 * 60 * 1000]
if not links:
    raise SystemExit('暂无有效工作台入口，请先在飞书对机器人发送“工作台”，然后重新打开。')
token, entry = max(links, key=lambda pair: (pair[1].get('sessionId') in active, pair[1].get('createdAt', 0)))
base = 'http://127.0.0.1:3085/feishu/workbench'

def ready():
    try:
        with urllib.request.urlopen(base, timeout=1) as response:
            return 'artifact-content' in response.read().decode()
    except Exception:
        return False

if not ready():
    with (root / 'work/workbench-preview.log').open('ab') as log:
        process = subprocess.Popen([shutil.which('node') or 'node', 'feishu-extension/scripts/workbench-preview.mjs'],
                                   cwd=root, stdout=log, stderr=log, start_new_session=True)
    (root / 'work/workbench-preview.pid').write_text(str(process.pid))
    for _ in range(20):
        if ready():
            break
        time.sleep(.2)
    else:
        raise SystemExit('新版工作台未启动，请检查 work/workbench-preview.log。')
subprocess.run(['/usr/bin/open', base + '#' + urllib.parse.urlencode({'token': token})], check=True)
print('已打开新版工作台；展示当前会议或最近会话的实时数据。')
PY
