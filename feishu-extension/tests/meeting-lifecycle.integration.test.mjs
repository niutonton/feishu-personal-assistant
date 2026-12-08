import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMeetingLifecycle } from '../src/meeting-lifecycle.mjs';

test('meeting HTTP workflow: invite, remove, restart and explicit reinvite without counting attendees', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-lifecycle-'));
  const statePath = join(directory, 'state.json');
  const id = '7689111590965267651';
  let time = Date.now();
  const requests = [];
  let apiEvents = [];
  let apiCode = 0;
  let joinCode = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://localhost');
    requests.push({ path: url.pathname, body: body ? JSON.parse(body) : null });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(url.pathname.endsWith('/join')
      ? { code: joinCode, data: { meeting: { id }, join_user: { id: 'ou_bot', user_type: 10 } } }
      : { code: apiCode, data: { events: apiEvents, has_more: false, page_token: 'cursor' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = { request: async options => {
    const target = new URL(options.url);
    const response = await fetch(`http://127.0.0.1:${server.address().port}${target.pathname}`, {
      method: options.method, body: options.data ? JSON.stringify(options.data) : undefined,
    });
    return response.json();
  } };
  const joined = [];
  const stopped = [];
  const activityEvents = [];
  const config = {
    client, appId: 'cli_test', botOpenId: 'ou_bot', allowedOpenIds: new Set(['ou_user']),
    statePath, logger: { info() {}, warn() {} }, now: () => time, pollMs: 3600000,
    onJoined: event => joined.push(event),
    onStopped: event => stopped.push(event),
    onActivity: event => activityEvents.push(event),
    audioStatus: () => ({ audioConnected: joined.length > stopped.length }),
  };
  let manager = await createMeetingLifecycle(config);
  t.after(async () => {
    await manager.dispose();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const invitation = call => ({
    app_id: 'cli_test', meeting: { id, meeting_no: '977363683' },
    bot: { id: { open_id: 'ou_bot', union_id: 'on_bot', user_id: 'bot' } },
    inviter: { id: { open_id: 'ou_user', union_id: 'on_user', user_id: 'user' } },
    invite_time: new Date(time).toISOString(), call_id: call,
  });
  const invite = event => manager.handlers['vc.bot.meeting_invited_v1'](event);
  const left = (participant, at = time) => ({
    meeting: { id }, activity_event_type: 'participant_left',
    participant_left_items: [{
      participant: {
        id: { open_id: participant, union_id: `on_${participant}`, user_id: `u_${participant}` },
      },
      leave_time: new Date(at).toISOString(),
    }],
  });
  const activities = item => manager.handlers['vc.bot.meeting_activity_v1']({ meeting_activity_items: [item] });
  const joins = () => requests.filter(request => request.path.endsWith('/join'));
  const first = invitation('first-private-call-id');

  await invite({ ...first, inviter: { id: { open_id: 'ou_unapproved' } } });
  await invite({ ...first, app_id: 'cli_other' });
  await invite({ ...first, invite_time: new Date(time - 600000).toISOString() });
  assert.equal(requests.length, 0, 'unauthorized/wrong app/expired invites do not call API');
  await Promise.all([invite(first), invite(first)]);
  assert.equal(joins().length, 1, 'duplicate delivery performs exactly one write');
  assert.equal(joins()[0].body.call_id, first.call_id);
  assert.deepEqual(joined, [{
    meetingId: id,
    meetingNumber: '977363683',
    inviterOpenId: 'ou_user',
  }]);
  assert.equal(manager.status().trackedMeetings, 1);
  assert.equal(manager.status().audioConnected, true);
  assert.equal((await readFile(statePath, 'utf8')).includes(first.call_id), false);

  await activities(left('ou_other'));
  await activities(left('ou_bot', time - 60000));
  await manager.reconcile();
  assert.equal(manager.status().trackedMeetings, 1, 'empty event page and other/stale departures never cause leave');
  assert.equal(manager.status().autoLeaveWhenAlone, false);
  assert.equal(requests.some(r => r.path.endsWith('/leave') || r.path.includes('/meetings/')), false);
  time += 10000;
  await activities(left('ou_bot'));
  assert.equal(stopped.length, 1);
  assert.equal(manager.status().trackedMeetings, 0);
  assert.equal(manager.status().audioConnected, false);
  await invite(first);
  await manager.dispose();
  manager = await createMeetingLifecycle(config);
  await invite(first);
  await manager.reconcile();
  assert.equal(joins().length, 1, 'removal and restart never replay old invitation');

  time += 10000;
  await invite(invitation('fresh-call'));
  assert.equal(joins().length, 2, 'a fresh authorized invitation can rejoin');
  assert.equal(joined.length, 2);
  apiEvents = [{ payload: left('ou_bot') }];
  await manager.reconcile();
  assert.equal(manager.status().trackedMeetings, 0, 'backfill handles missed removal event');
  assert.equal(stopped.length, 2);

  time += 10000;
  apiEvents = [];
  await invite(invitation('third-call'));
  apiEvents = [{
    event_type: 'magic_share_started',
    payload: {
      magic_share_started_items: [{
        share_id: 'share-a',
        share_doc: { title: 'PRD', url: 'https://bytedance.larkoffice.com/docx/abc' },
      }],
    },
  }];
  await manager.reconcile();
  assert.equal(activityEvents.at(-1).meetingId, id);
  assert.equal(activityEvents.at(-1).eventType, 'magic_share_started');
  assert.equal(activityEvents.at(-1).payload.magic_share_started_items[0].share_id, 'share-a');
  apiCode = 120004;
  await manager.reconcile();
  assert.equal(manager.status().trackedMeetings, 0, 'not-in-meeting response cleans up without rejoining');
  apiCode = 0;
  time += 10000;
  joinCode = 121016;
  const failed = invitation('failed-call');
  await invite(failed);
  await invite(failed);
  assert.equal(joins().length, 4, 'failed join is not retried by duplicate invitation');
  apiCode = 120004;
  await manager.reconcile();
  assert.equal(manager.status().trackedMeetings, 0);
  assert.equal(manager.status().lastError, '121016');
});
