import { execFile } from 'node:child_process';

export const PROFILE = 'niuxiaoteng-avatar';
const text = (value, max, name) => {
  if (typeof value !== 'string' || !value.trim() || [...value].length > max || /[\0\r\n]/.test(value))
    throw new Error(`${name} 参数无效`);
  return value;
};
export function commandFor(action, args) {
  const prefix = ['--profile', PROFILE];
  if (action === 'search_documents') {
    const query = text(args.query, 30, '关键词');
    const command = [...prefix, 'drive', '+search', '--as', 'user', '--query', query, '--page-size', '5'];
    if (args.pageToken) command.push('--page-token', text(args.pageToken, 4096, '分页'));
    return command;
  }
  if (action === 'read_document') {
    const url = new URL(text(args.url, 2048, '文档链接'));
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !/(^|\.)(feishu\.cn|larkoffice\.com|larksuite\.com)$/.test(url.hostname) ||
        !/^\/(docx|wiki)\/[a-zA-Z0-9]+\/?$/.test(url.pathname))
      throw new Error('仅支持飞书 docx/wiki HTTPS 文档链接');
    const command = [...prefix, 'docs', '+fetch', '--as', 'user', '--doc', url.href, '--doc-format', 'markdown'];
    if (args.keyword) command.push('--scope', 'keyword', '--keyword', text(args.keyword, 100, '正文关键词'));
    return command;
  }
  if (action === 'read_agenda') {
    const iso = value => {
      text(value, 40, '时间');
      if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value)))
        throw new Error('时间须包含明确时区，例如 2026-09-23T00:00:00+08:00');
      return value;
    };
    const start = iso(args.start), end = iso(args.end), span = Date.parse(end) - Date.parse(start);
    if (span <= 0 || span > 31 * 86400000) throw new Error('日程查询范围须在 31 天以内，结束晚于开始');
    return [...prefix, 'calendar', '+agenda', '--as', 'user', '--start', start, '--end', end];
  }
  throw new Error('不支持此操作；仅允许搜索文档、读取文档和读取本人日程');
}

function parseEnvelope(stdout, stderr) {
  for (const output of [stdout, stderr]) {
    const start = output.indexOf('{'), end = output.lastIndexOf('}');
    if (start < 0) continue;
    try { return JSON.parse(output.slice(start, end + 1)); } catch {}
  }
  return null;
}
export async function query(action, args, signal) {
  const argv = commandFor(action, args);
  const { error, stdout, stderr } = await new Promise(resolve => {
    execFile('lark-cli', argv, {
      encoding: 'utf8', timeout: 45000, maxBuffer: 2 * 1024 * 1024, signal,
      env: { ...process.env, TZ: 'Asia/Shanghai', LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' },
    }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });
  const envelope = parseEnvelope(stdout, stderr);
  const base = { action, profile: PROFILE, identity: 'user', checkedAt: new Date().toISOString() };
  if (error || envelope?.ok !== true) {
    const kind = envelope?.error?.type;
    const needsAuth = kind === 'authentication' || kind === 'authorization';
    return { ...base, ok: false, status: needsAuth ? 'authorization_required' : 'query_failed',
      error: { type: kind ?? 'query_failed', code: envelope?.error?.code ?? null,
        message: needsAuth ? '飞书用户登录失效或权限不足；未获取查询结果，不能据此判断没有文档或日程。' :
          '查询未成功；可能是网络、参数、资源权限或 CLI 问题。未获取可用结果。',
        missingScopes: envelope?.error?.missing_scopes ?? [] } };
  }
  // Only fixed read commands run; tool input never becomes shell code or an arbitrary CLI verb.
  const data = action === 'search_documents'
    ? JSON.parse(JSON.stringify(envelope.data, (key, value) => /^total(?:_?count|_?size)?$/i.test(key) ? undefined : value))
    : envelope.data;
  const raw = JSON.stringify(data);
  return { ...base, ok: true, status: 'succeeded',
    ...(action === 'search_documents' ? { scope: '仅当前页搜索候选，可能含模糊匹配；未经正文核实，不得宣称精确命中总数。' } : {}),
    data: raw.length <= 48000 ? data :
    { excerpt: raw.slice(0, 48000), truncated: true, note: '仅返回部分内容；请缩小正文关键词范围，不可据此推断全量。' } };
}
