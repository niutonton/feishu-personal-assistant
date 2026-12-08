const plain = content => ({ tag: 'plain_text', content });
const markdown = content => ({ tag: 'markdown', content });
const validOpenId = value => typeof value === 'string' && /^ou_[A-Za-z0-9]+$/.test(value);

const card = (title, template, elements) => ({
  schema: '2.0',
  config: {
    update_multi: true,
    width_mode: 'fill',
    summary: { content: title },
  },
  header: { title: plain(title), template },
  body: { direction: 'vertical', elements },
});

const callbackButton = (text, type, value) => ({
  tag: 'button',
  text: plain(text),
  type,
  behaviors: [{ type: 'callback', value }],
});

export function authorizationRequestCard(chatId) {
  return card('需要使用授权', 'orange', [
    markdown('此机器人仅向已授权用户开放。点击下方按钮提交申请，管理员审批通过后即可使用。'),
    callbackButton('申请使用权限', 'primary', {
      feature: 'authorization',
      action: 'apply',
      chatId,
    }),
  ]);
}

export function authorizationReviewCard(applicantOpenId, chatId) {
  return card('机器人权限申请', 'orange', [
    markdown(`申请人 Open ID：\`${applicantOpenId}\`\n\n批准后，该账号可以使用机器人的文字、语音和工具能力。`),
    callbackButton('同意', 'primary', {
      feature: 'authorization',
      action: 'approve',
      applicantOpenId,
      applicantChatId: chatId,
    }),
    callbackButton('拒绝', 'danger', {
      feature: 'authorization',
      action: 'reject',
      applicantOpenId,
      applicantChatId: chatId,
    }),
  ]);
}

export function parseAuthorizationCommand(data, administratorOpenIds) {
  const value = data?.action?.value;
  const operatorOpenId = data?.operator?.open_id;
  const contextChatId = data?.context?.open_chat_id;
  if (value?.feature !== 'authorization' || !validOpenId(operatorOpenId) || typeof contextChatId !== 'string') return;
  if (value.action === 'apply') {
    if (value.chatId !== contextChatId) return;
    return { action: 'apply', applicantOpenId: operatorOpenId, applicantChatId: contextChatId };
  }
  if (!['approve', 'reject'].includes(value.action) || !administratorOpenIds.has(operatorOpenId)) return;
  if (!validOpenId(value.applicantOpenId) || typeof value.applicantChatId !== 'string' || !value.applicantChatId.startsWith('oc_')) return;
  return {
    action: value.action,
    administratorOpenId: operatorOpenId,
    applicantOpenId: value.applicantOpenId,
    applicantChatId: value.applicantChatId,
  };
}
