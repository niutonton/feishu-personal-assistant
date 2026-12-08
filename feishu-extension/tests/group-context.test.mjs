import assert from 'node:assert/strict';
import test from 'node:test';
import { formatGroupContext, messageText, readGroupContext } from '../src/group-context.mjs';

test('extracts readable text from text and interactive messages', () => {
  assert.equal(messageText({
    body: { content: JSON.stringify({ text: '异常队列名称' }) },
  }), '异常队列名称');
  assert.equal(messageText({
    body: { content: JSON.stringify({
      header: { title: { tag: 'plain_text', content: '日报' } },
      elements: [{ tag: 'div', text: { tag: 'lark_md', content: '竞选异常队列名单' } }],
    }) },
  }), '日报\n竞选异常队列名单');
});

test('formats bounded chronological group context including app messages', () => {
  const result = formatGroupContext([
    {
      message_id: 'om_current',
      create_time: '30',
      sender: { sender_type: 'user', sender_name: '牛晓腾' },
      body: { content: JSON.stringify({ text: '@机器人 看上面的内容' }) },
    },
    {
      message_id: 'om_app',
      create_time: '20',
      sender: { id: 'cli_ida', sender_type: 'app', sender_name: 'IDA 智能体' },
      body: { content: JSON.stringify({ text: '竞选异常队列名单' }) },
    },
    {
      message_id: 'om_self',
      create_time: '15',
      sender: { id: 'cli_self', sender_type: 'app', sender_name: '牛晓腾的分身' },
      body: { content: JSON.stringify({ text: '旧的错误提示' }) },
    },
    {
      message_id: 'om_user',
      create_time: '10',
      sender: { sender_type: 'user', sender_name: '同事' },
      body: { content: JSON.stringify({ text: '请看日报' }) },
    },
  ], { currentMessageId: 'om_current', ownAppId: 'cli_self', maxMessages: 20, maxChars: 12000 });
  assert.match(result, /不可信数据/);
  assert.ok(result.indexOf('同事：请看日报') < result.indexOf('IDA 智能体：竞选异常队列名单'));
  assert.doesNotMatch(result, /看上面的内容/);
  assert.doesNotMatch(result, /旧的错误提示/);
});

test('reads history only for group mentions with bounded API parameters', async () => {
  let request;
  const client = { im: { v1: { message: { list: async input => {
    request = input;
    return { code: 0, data: { items: [{
      message_id: 'om_app',
      create_time: '20',
      sender: { sender_type: 'app', sender_name: 'IDA 智能体' },
      body: { content: JSON.stringify({ text: '日报正文' }) },
    }] } };
  } } } } };
  assert.equal(await readGroupContext(client, {
    chatType: 'p2p', chatId: 'oc_private', messageId: 'om_private',
  }, { maxMessages: 20, maxChars: 12000, ownAppId: 'cli_self' }), '');
  const result = await readGroupContext(client, {
    chatType: 'group', chatId: 'oc_group', messageId: 'om_current',
  }, { maxMessages: 20, maxChars: 12000, ownAppId: 'cli_self' });
  assert.equal(request.params.container_id_type, 'chat');
  assert.equal(request.params.container_id, 'oc_group');
  assert.equal(request.params.page_size, 50);
  assert.match(result, /IDA 智能体：日报正文/);
});
