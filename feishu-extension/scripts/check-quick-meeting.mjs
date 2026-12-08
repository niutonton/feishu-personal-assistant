import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import * as lark from '@larksuiteoapi/node-sdk';
import { reserveQuickMeeting, activeReservedMeeting, quickMeetingFailure } from '../src/meeting-reservation.mjs';

// Creates an expiring reservation only: no calendar, invitation, bot join or audio.
// The only resource deleted is the reservation this invocation just created.
const { values } = parseArgs({ options: { execute: { type: 'boolean' }, owner: { type: 'string' } } });
if (!values.execute) {
  console.log(JSON.stringify({
    dryRun: true,
    actions: ['创建 5 分钟有效的测试预约', '查询该预约的活跃会议', '删除本次测试预约'],
    createsCalendar: false, sendsInvitations: false, joinsMeeting: false,
  }, null, 2));
} else {
  const credentials = JSON.parse(await readFile(new URL('../../work/feishu-bot.local.json', import.meta.url)));
  const openId = values.owner ?? credentials.allowedOpenIds?.[0];
  if (!openId) throw new Error('请通过 --owner 指定本人的 open_id');
  const client = new lark.Client({
    appId: credentials.appId, appSecret: credentials.appSecret, domain: lark.Domain.Feishu,
    logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
  });
  let reservation;
  const result = { created: false, readVerified: false, deleted: false, joinsMeeting: false };
  try {
    reservation = await reserveQuickMeeting(client, { openId, expiresAt: Date.now() + 300000 });
    result.created = true;
    result.meetingUrlValid = Boolean(reservation.url);
    const active = await activeReservedMeeting(client, reservation.reserveId);
    result.readVerified = true;
    result.activeMeeting = Boolean(active);
  } catch (error) {
    result.code = error?.code ?? 'CHECK_FAILED';
    result.message = quickMeetingFailure(error);
    process.exitCode = 1;
  } finally {
    if (reservation) {
      try {
        const deleted = await client.request({
          url: `https://fsopen.bytedance.net/open-apis/vc/v1/reserves/${reservation.reserveId}`,
          method: 'DELETE', timeout: 15000,
        });
        result.deleted = deleted?.code === 0;
      } catch { result.deleted = false; }
      if (!result.deleted) {
        result.cleanup = '测试预约会在 5 分钟后过期';
        process.exitCode = 1;
      }
    }
    console.log(JSON.stringify(result, null, 2));
  }
}
