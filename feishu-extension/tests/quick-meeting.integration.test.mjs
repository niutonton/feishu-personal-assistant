import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMeetingLifecycle } from '../src/meeting-lifecycle.mjs';
import { createQuickMeetings, quickMeetingCard } from '../src/quick-meeting.mjs';

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'quick-meeting-http-'));
  const requests = [], notices = [], bindings = [];
  const allowedOpenIds = new Set(['ou_owner']);
  const meetingId = '7689111590965267651';
  let time = Date.now(), current = 'session-one';
  let active = null, joinCode = 0, readCode = 0, reserveCode = 0, uncertain = false;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://localhost');
    requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), data: body ? JSON.parse(body) : undefined });
    res.setHeader('content-type', 'application/json');
    let response;
    if (url.pathname.endsWith('/apply')) response = {
      code: reserveCode, data: { reserve: {
        id: '7689111590965267001', meeting_no: '123456789',
        url: 'https://vc.feishu.cn/j/123456789', password: '192837',
      } },
    };
    else if (url.pathname.endsWith('/get_active_meeting')) response = {
      code: readCode || (active ? 0 : 121004), data: { meeting: active },
    };
    else if (url.pathname.endsWith('/join')) {
      if (uncertain) { req.socket.destroy(); return; }
      response = { code: joinCode, data: { meeting: { id: meetingId }, join_user: { id: 'ou_bot' } } };
    } else response = { code: 0, data: { events: [], has_more: false } };
    res.end(JSON.stringify(response));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = { request: async options => {
    const source = new URL(options.url);
    const url = new URL(source.pathname, `http://127.0.0.1:${server.address().port}`);
    for (const [key, value] of Object.entries(options.params ?? {})) url.searchParams.set(key, value);
    return (await fetch(url, {
      method: options.method, body: options.data ? JSON.stringify(options.data) : undefined,
    })).json();
  } };
  const logger = { info() {}, warn() {} };
  const lifecycle = await createMeetingLifecycle({
    client, appId: 'cli_test', botOpenId: 'ou_bot', allowedOpenIds,
    statePath: join(directory, 'meetings.json'), logger, now: () => time, pollMs: 3600000,
    onJoined: event => bindings.push(event),
  });
  const config = {
    client, lifecycle, allowedOpenIds, statePath: join(directory, 'quick.json'), logger,
    now: () => time, pollMs: 3600000,
    isCurrent: call => call.chatId === 'oc_private' && call.sessionId === current,
    notify: (call, card) => notices.push({ call, card }),
  };
  let quick = await createQuickMeetings(config);
  t.after(async () => {
    await quick.dispose();
    await lifecycle.dispose();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  return {
    get quick() { return quick; }, lifecycle, requests, notices, bindings,
    prepare: () => quick.prepare({ openId: 'ou_owner', chatId: 'oc_private', sessionId: current }),
    active: (owner = 'ou_owner') => { active = {
      id: meetingId, meeting_no: '123456789', status: 2,
      participants: [{ id: owner, user_type: 1, status: 2 }],
    }; },
    joinCode: value => { joinCode = value; },
    readCode: value => { readCode = value; },
    reserveCode: value => { reserveCode = value; },
    uncertain: () => { uncertain = true; },
    advance: value => { time += value; },
    switch: () => { current = 'session-two'; },
    restart: async () => { await quick.dispose(); quick = await createQuickMeetings(config); },
    state: async () => JSON.parse(await readFile(config.statePath, 'utf8')).calls,
    callback: (call, action = 'retry', openId = 'ou_owner', chatId = 'oc_private') => ({
      operator: { open_id: openId }, context: { open_chat_id: chatId },
      action: { value: { feature: 'quick-meeting', callId: call.id, action } },
    }),
    remove: () => lifecycle.handlers['vc.bot.meeting_activity_v1']({
      meeting_activity_items: [{
        meeting: { id: meetingId }, activity_event_type: 'participant_left',
        participant_left_items: [{ participant: { id: { open_id: 'ou_bot' } }, leave_time: String(time) }],
      }],
    }),
  };
}
const count = (f, suffix) => f.requests.filter(request => request.path.endsWith(suffix)).length;

test('quick-call HTTP flow creates no calendar, waits for owner, joins once and preserves binding', async t => {
  const f = await setup(t);
  const [call, duplicate] = await Promise.all([f.prepare(), f.prepare()]);
  assert.equal(call.id, duplicate.id);
  assert.equal(count(f, '/apply'), 1);
  const request = f.requests[0];
  assert.equal(request.data.owner_id, 'ou_owner');
  assert.equal(request.data.meeting_settings.meeting_initial_type, 1);
  assert.equal(request.data.meeting_settings.auto_record, false);
  assert.deepEqual(request.data.meeting_settings.assign_host_list, [{ id: 'ou_owner', user_type: 1 }]);
  const card = quickMeetingCard(call);
  assert.equal(card.body.elements[1].behaviors[0].default_url, call.url);
  assert.equal(f.quick.command(f.callback(call, 'retry', 'ou_stranger')), undefined);
  assert.equal(f.quick.command(f.callback(call, 'retry', 'ou_owner', 'oc_other')), undefined);
  await f.quick.poll();
  f.active('ou_stranger');
  await f.quick.poll();
  assert.equal(count(f, '/join'), 0);
  f.active();
  f.joinCode(121016);
  await f.quick.poll();
  await f.quick.poll();
  assert.equal(f.notices.filter(item => item.call.status === 'permissions').length, 1, 'permission wait does not spam cards');
  f.joinCode(0);
  await f.quick.poll();
  await f.quick.poll();
  assert.equal(count(f, '/join'), 3);
  assert.equal(f.requests.findLast(request => request.path.endsWith('/join')).data.password, '192837');
  assert.equal(f.bindings.length, 1);
  assert.deepEqual(f.bindings[0].binding, { chatId: 'oc_private', sessionId: 'session-one', ownerOpenId: 'ou_owner' });
  assert.equal(f.requests.some(request => request.path.includes('/calendar')), false);
  await assert.rejects(f.prepare(), { code: 'MEETING_ALREADY_ACTIVE' });
  f.advance(10000);
  await f.remove();
  await f.quick.poll();
  await f.restart();
  await f.quick.poll();
  await f.quick.execute(f.quick.command(f.callback(call)));
  assert.equal(count(f, '/join'), 3, 'removal, restart and stale card never rejoin');
});

test('cancelled, switched and expired quick calls stop polling and cannot cross sessions', async t => {
  const f = await setup(t);
  const call = await f.prepare();
  await f.quick.execute(f.quick.command(f.callback(call, 'cancel')));
  f.active();
  await f.quick.poll();
  await f.quick.execute(f.quick.command(f.callback(call)));
  assert.equal(count(f, '/join'), 0);
  const next = await f.prepare();
  f.switch();
  await f.quick.poll();
  assert.equal((await f.state())[next.id].status, 'cancelled');
  const fresh = await f.prepare();
  f.advance(300001);
  await f.quick.poll();
  assert.equal((await f.state())[fresh.id].status, 'expired');
  assert.equal(count(f, '/join'), 0);
  await f.quick.execute(f.quick.command(f.callback(fresh)));
  assert.equal(count(f, '/join'), 1);
  assert.equal(f.bindings[0].binding.sessionId, 'session-two');
});

test('uncertain join is never retried by polling, restart or repeated callbacks', async t => {
  const f = await setup(t);
  const call = await f.prepare();
  f.active();
  f.uncertain();
  await f.quick.poll();
  assert.equal((await f.state())[call.id].status, 'uncertain');
  await f.restart();
  await f.quick.poll();
  await f.quick.execute(f.quick.command(f.callback(call)));
  assert.equal(count(f, '/join'), 1);
  // A read-only membership reconciliation may confirm the original join.
  await f.lifecycle.reconcile();
  await f.quick.poll();
  assert.equal((await f.state())[call.id].status, 'joined');
  assert.equal(f.bindings.length, 1);
  assert.equal(count(f, '/join'), 1);
});

test('a replacement reservation prevents stale failed and expired cards from reconnecting', async t => {
  const f = await setup(t);
  const failed = await f.prepare();
  f.readCode(99991672);
  await f.quick.poll();
  f.readCode(0);
  const expired = await f.prepare();
  f.advance(300001);
  await f.quick.poll();
  const current = await f.prepare();
  f.active();
  for (const stale of [failed, expired]) {
    await f.quick.execute(f.quick.command(f.callback(stale)));
    assert.equal((await f.state())[stale.id].status, 'cancelled');
  }
  assert.equal(count(f, '/join'), 0);
  await f.quick.execute(f.quick.command(f.callback(current)));
  assert.equal(count(f, '/join'), 1);
});

test('missing reservation permissions are surfaced without repeated external writes', async t => {
  const f = await setup(t);
  f.reserveCode(99991672);
  await assert.rejects(f.prepare(), { code: 99991672 });
  await f.quick.poll();
  assert.equal(count(f, '/apply'), 1);
  f.reserveCode(0);
  const call = await f.prepare();
  f.readCode(99991672);
  await f.quick.poll();
  await f.quick.poll();
  assert.equal(count(f, '/get_active_meeting'), 1);
  assert.match(JSON.stringify(f.notices.at(-1).card), /获取会议预约信息/);
  f.readCode(0);
  f.active();
  await f.quick.execute(f.quick.command(f.callback(call)));
  assert.equal(count(f, '/join'), 1);
});
