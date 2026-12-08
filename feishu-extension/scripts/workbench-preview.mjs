import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createWorkbench } from '../src/workbench.mjs';

// A read-only display server. Authentication and session ownership stay with
// the running bot; this process does not join meetings or mutate bot state.
export async function createPreviewServer({ api, artifactApi } = {}) {
  const routes = new Map();
  await createWorkbench({
    webServer: { register: route => { routes.set(route.path, route.handler); return () => {}; } },
    effect: fn => fn(),
  }, {
    coordinator: { state: { sessions: {}, workbenches: {} }, save: async () => {} },
    state: { chats: {}, history: {} },
    baseUrl: 'http://127.0.0.1',
    snapshot: async () => ({ records: [], tasks: [] }),
  });
  routes.set('/api/feishu/workbench', api ?? (async (req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405);
      return res.end();
    }
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith('Bearer ')) {
      res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end('{"error":"WORKBENCH_LINK_EXPIRED"}');
    }
    const response = await fetch('http://127.0.0.1:3082/api/feishu/workbench', {
      headers: { Authorization: authorization },
      signal: AbortSignal.timeout(12000),
    });
    res.writeHead(response.status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(await response.text());
  }));
  routes.set('/api/feishu/workbench/artifact', artifactApi ?? (async (req, res) => {
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith('Bearer ')) {
      res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end('{"error":"WORKBENCH_LINK_EXPIRED"}');
    }
    const response = await fetch(`http://127.0.0.1:3082${req.url}`, {
      headers: { Authorization: authorization },
      signal: AbortSignal.timeout(12000),
    });
    res.writeHead(response.status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(await response.text());
  }));
  return createServer(async (req, res) => {
    try {
      const route = routes.get(new URL(req.url, 'http://localhost').pathname);
      if (route) return await route(req, res);
      res.writeHead(404);
      res.end('Not found');
    } catch {
      if (!res.headersSent) res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end('{"error":"WORKBENCH_STATE_UNAVAILABLE"}');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await createPreviewServer();
  server.listen(3085, '127.0.0.1', () => console.log('新版工作台预览已启动：127.0.0.1:3085；会话数据来自 3082。'));
}
