import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeState } from '../src/core.mjs';
import { cardCommand, findSession, historyCard, listCard, parseSessionCommand, touchSession, visibleMessages } from '../src/sessions.mjs';

test('migration preserves only known ownership and stable numbers across restart', () => {
  let state = normalizeState({ chats: { oc_a: { sessionId: 'session-old' } } }, 100);
  touchSession(state, 'oc_a', 'session-new', '新的问题', 1000);
  state.chats.oc_a.sessionId = 'session-new';
  state = normalizeState(JSON.parse(JSON.stringify(state)), 100);
  assert.equal(findSession(state, 'oc_a', 1).sessionId, 'session-old');
  assert.equal(findSession(state, 'oc_a', 2).title, '新的问题');
  assert.equal(findSession(state, 'oc_b', 'session-old'), undefined);
});

test('cards paginate and escape user content without leaking reasoning or tools', () => {
  const state = normalizeState(undefined, 100);
  for (let i = 1; i <= 7; i++) touchSession(state, 'oc_a', `session-${i}`, `<at id=all>标题 ${i}`, 1000);
  state.chats.oc_a = { sessionId: 'session-7' };
  const first = JSON.stringify(listCard(state, 'oc_a', 1));
  const second = JSON.stringify(listCard(state, 'oc_a', 2));
  assert.match(first, /当前/);
  assert.match(first, /session-7/);
  assert.doesNotMatch(first, /session-1"/);
  assert.match(second, /session-1"/);
  assert.doesNotMatch(first, /<at id=all>/);
  const events = [
    { type: 'tool/result', data: { content: [{ type: 'text', text: 'secret tool' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'secret reasoning' }, { type: 'text', text: 'answer' }] } } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'x'.repeat(10000) }] } },
    { type: 'user/message', data: {
      source: { kind: 'skill-catalog' },
      content: [{ type: 'text', text: '<system-reminder>secret catalog</system-reminder>' }],
    } },
  ];
  assert.equal(visibleMessages(events).length, 2);
  const view = JSON.stringify(historyCard(state, 'oc_a', findSession(state, 'oc_a', 1), events));
  assert.doesNotMatch(view, /secret/);
  assert.ok(view.length < 10000);
  assert.match(view, /下一页/);
});

test('callback rejects forwarded cards, unauthorized users and foreign sessions', () => {
  const state = normalizeState({ chats: { oc_a: { sessionId: 'session-a' }, oc_b: { sessionId: 'session-b' } } }, 10);
  const data = { operator: { open_id: 'ou_a' }, context: { open_chat_id: 'oc_a' },
    action: { value: { feature: 'sessions', chatId: 'oc_a', action: 'switch', sessionId: 'session-a' } } };
  const allowed = new Set(['ou_a']);
  assert.equal(cardCommand(data, state, allowed).reference, 'session-a');
  assert.equal(cardCommand(data, state, new Set()), undefined);
  assert.equal(cardCommand({ ...data, context: { open_chat_id: 'oc_b' } }, state, allowed), undefined);
  data.action.value.sessionId = 'session-b';
  assert.equal(cardCommand(data, state, allowed), undefined);
});

test('commands are exact and keep new text separate from new voice', () => {
  assert.deepEqual(parseSessionCommand('新建对话'), { action: 'new' });
  assert.deepEqual(parseSessionCommand('历史会话 2'), { action: 'list', page: 2 });
  assert.deepEqual(parseSessionCommand('/history 3 2'), { action: 'view', reference: 3, page: 2 });
  assert.equal(parseSessionCommand('帮我新建对话标题'), undefined);
  assert.equal(parseSessionCommand('新语音通话'), undefined);
});
