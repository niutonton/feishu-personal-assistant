import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// Explicit allowlist: never map a request path directly onto the filesystem.
const ASSETS = [
  ['/feishu/workbench', '../public/workbench.html', 'text/html; charset=utf-8'],
  ['/feishu/workbench.css', '../public/workbench.css', 'text/css; charset=utf-8'],
  ['/feishu/workbench.mjs', '../public/workbench.mjs', 'text/javascript; charset=utf-8'],
  ['/feishu/artifact-title.mjs', '../public/artifact-title.mjs', 'text/javascript; charset=utf-8'],
  ['/feishu/artifact-selection.mjs', '../public/artifact-selection.mjs', 'text/javascript; charset=utf-8'],
  ['/feishu/vendor/marked.mjs', '../node_modules/marked/lib/marked.esm.js', 'text/javascript; charset=utf-8'],
  ['/feishu/vendor/purify.mjs', '../node_modules/dompurify/dist/purify.es.mjs', 'text/javascript; charset=utf-8'],
];

const send = (res, status, type, body, extra = {}) => {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extra,
  });
  res.end(body);
};

const bearer = req => {
  const value = req.headers.authorization;
  return typeof value === 'string' && value.startsWith('Bearer ') ? value.slice(7) : '';
};

export async function createWorkbench(ctx, {
  coordinator, snapshot, readArtifact, state, baseUrl, now = Date.now,
}) {
  if (!baseUrl || !ctx.webServer?.register) {
    return { enabled: false, issue: async () => undefined };
  }
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol)) throw new Error('INVALID_WORKBENCH_BASE_URL');
  const expired = entry => !Number.isFinite(entry?.createdAt)
    || now() - entry.createdAt >= MAX_AGE_MS;
  coordinator.state.workbenches ??= {};
  for (const [token, entry] of Object.entries(coordinator.state.workbenches)) {
    if (!entry?.sessionId || expired(entry)) {
      delete coordinator.state.workbenches[token];
    }
  }
  await coordinator.save();

  const resolve = token => {
    const entry = coordinator.state.workbenches[token];
    if (!entry || expired(entry)) return;
    const owned = state.history[entry.chatId]?.some(item => item.sessionId === entry.sessionId);
    if (!owned) return;
    return entry;
  };
  const register = route => ctx.effect(() => ctx.webServer.register(route));
  for (const [path, file, type] of ASSETS) register({
    kind: 'exact', path,
    handler: async (req, res) => {
      if (req.method !== 'GET') return send(res, 405, 'text/plain; charset=utf-8', 'Method not allowed');
      try {
        // Read at request time so display-only updates do not restart a meeting.
        const content = await readFile(new URL(file, import.meta.url), 'utf8');
        return send(res, 200, type, content, path === '/feishu/workbench' ? {
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'self'",
        } : {});
      } catch {
        return send(res, 503, 'text/plain; charset=utf-8', 'Workbench asset unavailable');
      }
    },
  });
  register({
    kind: 'exact',
    path: '/api/feishu/workbench',
    handler: async (req, res) => {
      if (req.method !== 'GET') return send(res, 405, 'application/json; charset=utf-8', '{"error":"METHOD_NOT_ALLOWED"}');
      const entry = resolve(bearer(req));
      if (!entry) return send(res, 401, 'application/json; charset=utf-8', '{"error":"WORKBENCH_LINK_EXPIRED"}');
      const session = coordinator.state.sessions[entry.sessionId];
      if (!session) return send(res, 404, 'application/json; charset=utf-8', '{"error":"SESSION_NOT_FOUND"}');
      try {
        const view = await snapshot(session);
        const history = state.history[entry.chatId] ?? [];
        const position = history.findIndex(item => item.sessionId === entry.sessionId);
        const meta = history[position];
        return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({
          ...view,
          title: meta?.title || '新对话',
          sessionNumber: position + 1,
          current: state.chats[entry.chatId]?.sessionId === entry.sessionId,
          updatedAt: Math.max(
            ...view.records.map(item => Number(item.at) || 0),
            ...view.tasks.map(item => Number(item.finishedAt ?? item.createdAt) || 0),
            Number(meta?.updatedAt) || 0,
          ),
        }));
      } catch {
        return send(res, 503, 'application/json; charset=utf-8', '{"error":"WORKBENCH_STATE_UNAVAILABLE"}');
      }
    },
  });
  register({
    kind: 'exact',
    path: '/api/feishu/workbench/artifact',
    handler: async (req, res) => {
      if (req.method !== 'GET') return send(res, 405, 'application/json; charset=utf-8', '{"error":"METHOD_NOT_ALLOWED"}');
      const entry = resolve(bearer(req));
      if (!entry) return send(res, 401, 'application/json; charset=utf-8', '{"error":"WORKBENCH_LINK_EXPIRED"}');
      const session = coordinator.state.sessions[entry.sessionId];
      if (!session) return send(res, 404, 'application/json; charset=utf-8', '{"error":"SESSION_NOT_FOUND"}');
      if (!readArtifact) return send(res, 404, 'application/json; charset=utf-8', '{"error":"ARTIFACT_NOT_FOUND"}');
      const url = new URL(req.url ?? '/api/feishu/workbench/artifact', base);
      const taskId = url.searchParams.get('taskId');
      const path = url.searchParams.get('path');
      if (!taskId || !path) return send(res, 400, 'application/json; charset=utf-8', '{"error":"INVALID_ARTIFACT_REQUEST"}');
      try {
        return send(res, 200, 'application/json; charset=utf-8',
          JSON.stringify(await readArtifact(session, taskId, path)));
      } catch {
        return send(res, 404, 'application/json; charset=utf-8', '{"error":"ARTIFACT_NOT_FOUND"}');
      }
    },
  });

  return {
    enabled: true,
    issue: async (chatId, sessionId) => {
      // A long-running process must retire expired links without a restart.
      for (const [token, entry] of Object.entries(coordinator.state.workbenches)) {
        if (entry.chatId === chatId && entry.sessionId === sessionId && expired(entry)) {
          delete coordinator.state.workbenches[token];
        }
      }
      const existing = Object.entries(coordinator.state.workbenches)
        .find(([, entry]) => entry.chatId === chatId && entry.sessionId === sessionId);
      const token = existing?.[0] ?? randomBytes(24).toString('base64url');
      if (!existing) {
        coordinator.state.workbenches[token] = { chatId, sessionId, createdAt: now() };
        await coordinator.save();
      }
      const url = new URL('/feishu/workbench', base);
      url.hash = new URLSearchParams({ token }).toString();
      return url.toString();
    },
  };
}
