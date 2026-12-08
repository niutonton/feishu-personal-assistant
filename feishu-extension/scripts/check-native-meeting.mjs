import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as lark from '@larksuiteoapi/node-sdk';
import { meetingRequest, runMeetingRequest } from '../src/meeting-api.mjs';

const help = `飞书原生会议独立验证（尚未接通音频）

node feishu-extension/scripts/check-native-meeting.mjs
  只读检查当前应用机器人身份。
node feishu-extension/scripts/check-native-meeting.mjs --join <9位会议号>
  预览入会请求；追加 --execute 后才真实入会。
node feishu-extension/scripts/check-native-meeting.mjs --meeting-id <长数字ID>
  只读获取实时连接地址，输出中不包含连接凭证。
node feishu-extension/scripts/check-native-meeting.mjs --leave <长数字ID>
  预览离会请求；追加 --execute 后才真实离会。

有密码的会议：入会时从环境变量 FEISHU_MEETING_PASSWORD 读取。
入会后不会自动离会，请明确执行 --leave。
此脚本不会开始录音、连接音频 WebSocket、发消息或启动豆包模型。`;

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean' }, join: { type: 'string' },
    'meeting-id': { type: 'string' }, leave: { type: 'string' },
    execute: { type: 'boolean' },
  } });
  if (values.help) { console.log(help); return; }
  const choices = ['join', 'meeting-id', 'leave'].filter(key => values[key] !== undefined);
  if (choices.length > 1) throw new Error('每次只选择一个会议操作');
  const selected = choices[0];
  const action = selected === 'meeting-id' ? 'endpoint' : selected;
  if (values.execute && !['join', 'leave'].includes(action)) {
    throw new Error('--execute 仅用于明确执行入会或离会');
  }
  if (action) {
    const request = meetingRequest(action, values[selected]);
    if (action !== 'endpoint' && !values.execute) {
      console.log(JSON.stringify({ dryRun: true, action, request }, null, 2));
      return;
    }
  }
  const credentialsPath = fileURLToPath(new URL('../../work/feishu-bot.local.json', import.meta.url));
  let credentials;
  try { credentials = JSON.parse(await readFile(credentialsPath, 'utf8')); }
  catch { throw new Error('无法读取有效的机器人本地凭据文件'); }
  if (!credentials.appId || !credentials.appSecret) throw new Error('机器人凭据不完整');
  const client = new lark.Client({
    appId: credentials.appId, appSecret: credentials.appSecret,
    appType: lark.AppType.SelfBuild, domain: lark.Domain.Feishu,
    // Suppress SDK raw exception output, which may include credentials.
    logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
  });
  if (!action) {
    let response;
    try { response = await client.request({ url: '/open-apis/bot/v3/info', method: 'GET' }); }
    catch { throw new Error('无法读取机器人身份，请检查应用凭据与网络'); }
    if (response?.code !== 0 || !response.bot?.open_id) throw new Error('机器人身份检查未通过');
    console.log(JSON.stringify({
      appId: credentials.appId, appName: response.bot.app_name,
      identityReady: true, meetingPermissionVerified: false, audioVerified: false,
      next: '权限开通后，对指定测试会议执行入会和实时地址检查。',
    }, null, 2));
    return;
  }
  console.log(JSON.stringify(await runMeetingRequest(client, action, values[selected], {
    password: process.env.FEISHU_MEETING_PASSWORD,
  }), null, 2));
}

main().catch(error => {
  console.error(JSON.stringify({ ok: false, code: error.code ?? 'CHECK_FAILED', message: error.message }));
  process.exitCode = 1;
});
