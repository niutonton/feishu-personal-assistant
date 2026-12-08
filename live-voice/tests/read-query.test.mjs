import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { commandFor } from '../src/read-tools.mjs';
import { Harness, queryEvidence } from '../src/harness.mjs';
import { Coordinator } from '../src/coordinator.mjs';

test('queries fix the user identity and cannot turn input into CLI writes or shell commands', () => {
  const args = commandFor('search_documents', { query: '$(touch /tmp/no); --as bot' });
  assert.deepEqual(args.slice(0, 6), ['--profile', 'niuxiaoteng-avatar', 'drive', '+search', '--as', 'user']);
  assert.equal(args[7], '$(touch /tmp/no); --as bot');
  assert.throws(() => commandFor('send_message', {}), /仅允许/);
  for (const url of ['file:///etc/passwd', 'https://127.0.0.1/docx/abc', 'https://x.feishu.cn.evil.com/docx/abc',
    'https://x.feishu.cn/api/delete', 'https://u:p@x.feishu.cn/docx/abc'])
    assert.throws(() => commandFor('read_document', { url }));
  assert.throws(() => commandFor('search_documents', { query: '中'.repeat(31) }));
  assert.throws(() => commandFor('read_agenda', { start: '2026-09-23', end: '2026-09-24' }));
});

test('query evidence distinguishes missing authorization from successful empty results', () => {
  const event = (turn, value) => ({ type: 'tool/result', data: { turn, message: {
    content: [{ type: 'tool-result', content: [{ type: 'text', text: JSON.stringify(value) }] }],
  } } });
  const events = [
    event(1, { action: 'search_documents', status: 'succeeded' }),
    event(2, { action: 'search_documents', status: 'authorization_required', checkedAt: 'now' }),
  ];
  assert.deepEqual(queryEvidence(events, 2), [{ action: 'search_documents', status: 'authorization_required', checkedAt: 'now' }]);
});

test('a session-bound Harness reuses the current Feishu session', async () => {
  const harness = new Harness(new URL('../../', import.meta.url), { sessionBound: true });
  harness.rpc = () => assert.fail('binding an existing session must not create a restricted worker');

  assert.equal(harness.revision, 'feishu-session-v1');
  assert.equal(await harness.create('feishu-session'), 'feishu-session');
  await assert.rejects(() => harness.create(''), /会话编号无效/);
});

test('an existing lab conversation upgrades once without replay; query failure stays explicit', async t => {
  const dir = await mkdtemp(new URL('../../work/query-test-', import.meta.url));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let creates = 0, runs = 0, createdFor;
  const c = new Coordinator({ file: pathToFileURL(`${dir}/state.json`), harness: {
    revision: 'live-query-v1',
    create: async sessionId => { creates++; createdFor = sessionId; return 'new-harness'; },
    run: async (id, _rid, prompt) => {
      runs++; assert.equal(id, 'new-harness'); assert.match(prompt, /青竹/);
      return { text: '需要授权', outcome: 'needs_attention', evidence: [{ action: 'search_documents', status: 'authorization_required' }] };
    },
  } });
  await c.load(); const browser = await c.browser(); const s = c.current(browser);
  s.harnessId = 'old-no-tools';
  await c.record(s, 'user', '口令青竹', 'history');
  s.tasks.push({ id: 'old', key: 'old', status: 'completed', text: '旧任务', result: '旧结果' });
  const one = await c.enqueue(s, '查文档', 'new');
  await c.wait(s, one);
  assert.equal(one.status, 'needs_attention');
  assert.equal(await c.enqueue(s, '查文档', 'new'), one);
  await c.wait(s, await c.enqueue(s, '再次查询', 'next'));
  assert.equal(creates, 1); assert.equal(runs, 2);
  assert.equal(createdFor, s.id);
  assert.equal(s.tasks[0].result, '旧结果'); assert.equal(s.records[0].text, '口令青竹');
});
