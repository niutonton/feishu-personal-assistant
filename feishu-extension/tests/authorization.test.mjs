import assert from 'node:assert/strict';
import test from 'node:test';
import {
  authorizationRequestCard,
  authorizationReviewCard,
  parseAuthorizationCommand,
} from '../src/authorization.mjs';

test('builds application and administrator review cards', () => {
  const request = authorizationRequestCard('oc_request');
  assert.equal(request.schema, '2.0');
  assert.equal(request.body.elements[1].behaviors[0].value.action, 'apply');
  assert.equal(request.body.elements[1].behaviors[0].value.chatId, 'oc_request');

  const review = authorizationReviewCard('ou_request', 'oc_request');
  assert.deepEqual(
    review.body.elements.slice(1).map(element => element.behaviors[0].value.action),
    ['approve', 'reject'],
  );
});

test('accepts self applications and restricts approval to administrators', () => {
  const administrators = new Set(['ou_admin']);
  const apply = {
    context: { open_chat_id: 'oc_request' },
    operator: { open_id: 'ou_request' },
    action: { value: { feature: 'authorization', action: 'apply', chatId: 'oc_request' } },
  };
  assert.deepEqual(parseAuthorizationCommand(apply, administrators), {
    action: 'apply',
    applicantOpenId: 'ou_request',
    applicantChatId: 'oc_request',
  });
  const approve = {
    context: { open_chat_id: 'oc_admin' },
    operator: { open_id: 'ou_admin' },
    action: { value: {
      feature: 'authorization',
      action: 'approve',
      applicantOpenId: 'ou_request',
      applicantChatId: 'oc_request',
    } },
  };
  assert.equal(parseAuthorizationCommand({ ...approve, operator: { open_id: 'ou_other' } }, administrators), undefined);
  assert.equal(parseAuthorizationCommand({ ...apply, context: { open_chat_id: 'oc_forwarded' } }, administrators), undefined);
  assert.equal(parseAuthorizationCommand(approve, administrators).action, 'approve');
});
