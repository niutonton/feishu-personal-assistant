import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkbench } from '../src/workbench.mjs';

const request = (method = 'GET', authorization, url) => ({
  method,
  headers: { authorization },
  url,
});

const response = () => {
  const result = { status: 0, headers: {}, body: '' };
  return {
    result,
    writeHead(status, headers) {
      result.status = status;
      result.headers = headers;
    },
    end(body = '') { result.body += body; },
  };
};

test('workbench serves a bearer-protected session snapshot', async () => {
  const routes = new Map();
  const coordinator = {
    state: { sessions: { 'session-a': { id: 'session-a', records: [], tasks: [] } } },
    saves: 0,
    async save() { this.saves++; },
  };
  const state = {
    chats: { chat: { sessionId: 'session-a' } },
    history: { chat: [{ sessionId: 'session-a', title: '会议排障', updatedAt: 10 }] },
  };
  const ctx = {
    webServer: { register: route => { routes.set(route.path, route.handler); return () => {}; } },
    effect: fn => fn(),
  };
  const workbench = await createWorkbench(ctx, {
    coordinator,
    state,
    baseUrl: 'http://127.0.0.1:3082',
    now: () => 100,
    readArtifact: async (session, taskId, path) => ({
      sessionId: session.id, taskId, path, content: 'print("ok")\n',
    }),
    snapshot: async session => ({
      id: session.id,
      records: [{ role: 'assistant', text: '已完成', at: 20 }],
      tasks: [{ text: '读取文档', status: 'completed', result: '结果' }],
    }),
  });
  const url = new URL(await workbench.issue('chat', 'session-a'));
  assert.equal(url.pathname, '/feishu/workbench');
  assert.equal(url.search, '');
  const token = new URLSearchParams(url.hash.slice(1)).get('token');
  assert.ok(token?.length >= 32);

  const page = response();
  await routes.get('/feishu/workbench')(request(), page);
  assert.equal(page.result.status, 200);
  assert.match(page.result.body, /Agent 工作台/);
  assert.match(page.result.headers['Content-Security-Policy'], /default-src 'self'/);
  assert.ok(routes.has('/feishu/artifact-title.mjs'));

  const denied = response();
  await routes.get('/api/feishu/workbench')(request(), denied);
  assert.equal(denied.result.status, 401);

  const api = response();
  await routes.get('/api/feishu/workbench')(request('GET', `Bearer ${token}`), api);
  assert.equal(api.result.status, 200);
  const view = JSON.parse(api.result.body);
  assert.equal(view.title, '会议排障');
  assert.equal(view.current, true);
  assert.equal(view.records[0].text, '已完成');
  assert.equal(view.tasks[0].result, '结果');

  const artifact = response();
  await routes.get('/api/feishu/workbench/artifact')(
    request('GET', `Bearer ${token}`, '/api/feishu/workbench/artifact?taskId=task-1&path=out%2Fscript.py'),
    artifact,
  );
  assert.equal(artifact.result.status, 200);
  assert.deepEqual(JSON.parse(artifact.result.body), {
    sessionId: 'session-a',
    taskId: 'task-1',
    path: 'out/script.py',
    content: 'print("ok")\n',
  });

  const invalidArtifact = response();
  await routes.get('/api/feishu/workbench/artifact')(
    request('GET', `Bearer ${token}`, '/api/feishu/workbench/artifact?taskId=task-1'),
    invalidArtifact,
  );
  assert.equal(invalidArtifact.result.status, 400);

  const repeated = await workbench.issue('chat', 'session-a');
  assert.equal(repeated, url.toString());
});

test('workbench is disabled without a public base URL', async () => {
  const workbench = await createWorkbench({}, {
    coordinator: { state: {}, save: async () => {} },
    state: {},
    snapshot: async () => ({}),
  });
  assert.equal(workbench.enabled, false);
  assert.equal(await workbench.issue('chat', 'session-a'), undefined);
});

test('expired workbench links are replaced without restarting and old links remain denied', async () => {
  let time = 100;
  const routes = new Map();
  const coordinator = {
    state: { sessions: { s: { id: 's' } } },
    async save() { this.persisted = structuredClone(this.state); },
  };
  const workbench = await createWorkbench({
    webServer: { register: route => { routes.set(route.path, route.handler); return () => {}; } },
    effect: fn => fn(),
  }, {
    coordinator, now: () => time, baseUrl: 'http://127.0.0.1:3082',
    state: { history: { c: [{ sessionId: 's' }] }, chats: { c: { sessionId: 's' } } },
    snapshot: async () => ({ records: [], tasks: [] }),
  });
  const tokenOf = link => new URLSearchParams(new URL(link).hash.slice(1)).get('token');
  const status = async link => {
    const res = response();
    await routes.get('/api/feishu/workbench')(request('GET', `Bearer ${tokenOf(link)}`), res);
    return res.result.status;
  };
  const initial = await workbench.issue('c', 's');
  time += 7 * 24 * 60 * 60 * 1000 - 1;
  assert.equal(await workbench.issue('c', 's'), initial);
  assert.equal(await status(initial), 200);
  time++;
  assert.equal(await status(initial), 401);
  const renewed = await workbench.issue('c', 's');
  assert.notEqual(renewed, initial);
  assert.equal(await status(renewed), 200);
  assert.equal(await status(initial), 401);
  assert.equal(await workbench.issue('c', 's'), renewed);
  assert.equal(coordinator.persisted.workbenches[tokenOf(initial)], undefined);
  assert.equal(coordinator.persisted.workbenches[tokenOf(renewed)].createdAt, time);
});
