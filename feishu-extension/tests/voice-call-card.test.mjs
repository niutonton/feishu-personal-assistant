import assert from 'node:assert/strict';
import test from 'node:test';
import { voiceCallCard, voiceCallId, voiceTaskCallId } from '../src/voice-call-card.mjs';

test('extracts physical call IDs from transcript and reply keys', () => {
  assert.equal(voiceCallId('voice:call-1:question-1'), 'call-1');
  assert.equal(voiceCallId('reply:call-2:response-1'), 'call-2');
  assert.equal(voiceCallId('ack:call-1:item-1'), null);
  assert.equal(voiceCallId('task:call-1'), null);
  assert.equal(voiceTaskCallId('fc:call-1:tool-1'), 'call-1');
  assert.equal(voiceTaskCallId('fc:legacy'), null);
});

test('builds one Card JSON 2.0 transcript with alternating speakers', () => {
  const card = voiceCallCard([
    { role: 'user', text: '帮我查一下日程' },
    { role: 'assistant', text: '今天下午三点有周会' },
    { role: 'assistant', text: '正在处理', purpose: 'acknowledgement' },
  ]);

  assert.equal(card.schema, '2.0');
  assert.equal(card.header.title.content, '语音通话记录');
  assert.equal(card.header.subtitle.content, '1 轮对话');
  assert.equal(card.config.width_mode, 'fill');
  assert.match(card.body.elements[0].content, /\*\*你\*\*\n帮我查一下日程/);
  assert.match(card.body.elements[0].content, /\*\*牛晓腾的分身\*\*\n今天下午三点有周会/);
  assert.doesNotMatch(card.body.elements[0].content, /正在处理/);
});

test('puts backend results in a collapsed panel', () => {
  const card = voiceCallCard(
    [{ role: 'user', text: '请使用 one-agent' }],
    [{ status: 'completed', result: '**执行结果**\n已完成查询' }],
  );
  const panel = card.body.elements[1];

  assert.equal(panel.tag, 'collapsible_panel');
  assert.equal(panel.expanded, false);
  assert.equal(panel.header.title.content, '后台结果（1）');
  assert.match(panel.elements[0].content, /\*\*执行结果\*\*/);
});

test('keeps the latest records when the card body reaches its limit', () => {
  const card = voiceCallCard([
    { role: 'user', text: '较早内容'.repeat(10) },
    { role: 'assistant', text: '最新内容' },
  ], [], 30);

  assert.match(card.body.elements[0].content, /较早的通话内容已省略/);
  assert.match(card.body.elements[0].content, /最新内容/);
  assert.doesNotMatch(card.body.elements[0].content, /较早内容/);
});
