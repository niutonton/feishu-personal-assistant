const validId = id => typeof id === 'string' && /^session-[A-Za-z0-9-]+$/.test(id);
const plain = text => ({ tag: 'plain_text', content: String(text) });
const markdown = text => ({ tag: 'markdown', content: text });
const escape = text => String(text).replace(/[\\`*_<>[\]~]/g, '\\$&');
const textOf = event => (event.data?.message?.content ?? event.data?.content ?? [])
  .filter(block => block?.type === 'text' && typeof block.text === 'string')
  .map(block => block.text).join('').trim();

export function normalizeHistory(value, chats) {
  const history = {};
  // Only known chat ownership is migrated; unrelated Harness sessions stay private.
  for (const chatId of new Set([...Object.keys(chats), ...Object.keys(value ?? {})])) {
    const seen = new Set();
    history[chatId] = (Array.isArray(value?.[chatId]) ? value[chatId] : []).filter(entry => {
      if (!validId(entry?.sessionId) || seen.has(entry.sessionId)) return false;
      seen.add(entry.sessionId);
      return true;
    }).map(entry => ({
      sessionId: entry.sessionId,
      title: typeof entry.title === 'string' ? entry.title.slice(0, 60) : '',
      createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : 0,
      updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
    }));
    const id = chats[chatId]?.sessionId;
    if (id && !seen.has(id)) history[chatId].push({ sessionId: id, title: '', createdAt: 0, updatedAt: 0 });
  }
  return history;
}

export function touchSession(state, chatId, sessionId, text, now = Date.now()) {
  const entries = state.history[chatId] ??= [];
  let entry = entries.find(item => item.sessionId === sessionId);
  if (!entry) {
    entry = { sessionId, title: '', createdAt: now, updatedAt: now };
    entries.push(entry);
  }
  if (!entry.title && text?.trim()) entry.title = text.trim().replace(/\s+/g, ' ').slice(0, 60);
  entry.updatedAt = now;
  return entry;
}

export function findSession(state, chatId, reference) {
  const entries = state.history[chatId] ?? [];
  return typeof reference === 'number'
    ? entries[reference - 1]
    : entries.find(item => item.sessionId === reference);
}

export function sessionLabel(state, chatId, sessionId) {
  const entries = state.history[chatId] ?? [];
  const index = entries.findIndex(item => item.sessionId === sessionId);
  return `会话 ${index + 1} · ${entries[index]?.title || '新对话'}`;
}

export function parseSessionCommand(text) {
  if (['/new', '新建对话', '新建会话', '开始全新对话'].includes(text)) return { action: 'new' };
  let match = /^(?:\/sessions|历史会话)(?:\s+([1-9]\d{0,5}))?$/.exec(text);
  if (match) return { action: 'list', page: Number(match[1] ?? 1) };
  match = /^(?:\/switch|切换会话)\s+([1-9]\d{0,5})$/.exec(text);
  if (match) return { action: 'switch', reference: Number(match[1]) };
  match = /^(?:\/history|查看会话)\s+([1-9]\d{0,5})(?:\s+([1-9]\d{0,5}))?$/.exec(text);
  if (match) return { action: 'view', reference: Number(match[1]), page: Number(match[2] ?? 1) };
}

function button(chatId, text, action, extra = {}) {
  return { tag: 'button', text: plain(text), type: 'default',
    behaviors: [{ type: 'callback', value: { feature: 'sessions', chatId, action, ...extra } }] };
}

function card(title, elements) {
  return { schema: '2.0', header: { title: plain(title), template: 'blue' }, body: { elements } };
}

const pageNumber = (value, pages) => Math.min(Math.max(Number.isSafeInteger(value) ? value : 1, 1), pages);
const timestamp = time => time ? new Date(time).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '较早会话';

export function listCard(state, chatId, requestedPage = 1) {
  const entries = state.history[chatId] ?? [];
  const pages = Math.max(1, Math.ceil(entries.length / 5));
  const page = pageNumber(requestedPage, pages);
  const elements = [markdown(`共 ${entries.length} 个会话 · 第 ${page}/${pages} 页\n文字和语音共用当前会话。`)];
  for (const entry of [...entries].reverse().slice((page - 1) * 5, page * 5)) {
    const current = state.chats[chatId]?.sessionId === entry.sessionId;
    elements.push(markdown(`**${escape(sessionLabel(state, chatId, entry.sessionId))}**${current ? ' · 当前' : ''}\n最近活动：${timestamp(entry.updatedAt || entry.createdAt)}`));
    elements.push(button(chatId, '查看记录', 'view', { sessionId: entry.sessionId }));
    elements.push(button(chatId, current ? '继续当前会话' : '切换到此会话', 'switch', { sessionId: entry.sessionId }));
  }
  if (page > 1) elements.push(button(chatId, '上一页', 'list', { page: page - 1 }));
  if (page < pages) elements.push(button(chatId, '下一页', 'list', { page: page + 1 }));
  elements.push(button(chatId, '新建对话', 'new'));
  elements.push(markdown('也可发送：`新建对话`、`切换会话 1`、`查看会话 1`、`历史会话 2`。'));
  return card('历史会话', elements);
}

export function visibleMessages(events) {
  return events.filter(event => {
    if (event.type === 'assistant/message') return true;
    if (event.type !== 'user/message') return false;
    const source = event.data?.source;
    if (source && source.kind !== 'user') return false;
    return !textOf(event).startsWith('<system-reminder>');
  })
    .map(event => ({ role: event.type === 'user/message' ? '你' : '助手', text: textOf(event) }))
    .filter(item => item.text);
}

export function historyCard(state, chatId, entry, events, requestedPage = 1) {
  const pieces = visibleMessages(events).flatMap(item => {
    const parts = [];
    for (let start = 0; start < item.text.length; start += 1500) {
      parts.push(`**${item.role}${start ? '（续）' : ''}**\n${escape(item.text.slice(start, start + 1500))}`);
    }
    return parts;
  });
  const pages = Math.max(1, Math.ceil(pieces.length / 3));
  const page = pageNumber(requestedPage, pages);
  const elements = [markdown(`第 ${page}/${pages} 页 · 查看记录不会切换当前会话。`),
    ...pieces.slice((page - 1) * 3, page * 3).map(markdown)];
  if (!pieces.length) elements.push(markdown('这个会话还没有文字或语音记录。'));
  if (page > 1) elements.push(button(chatId, '上一页', 'view', { sessionId: entry.sessionId, page: page - 1 }));
  if (page < pages) elements.push(button(chatId, '下一页', 'view', { sessionId: entry.sessionId, page: page + 1 }));
  elements.push(button(chatId, '继续此会话', 'switch', { sessionId: entry.sessionId }));
  elements.push(button(chatId, '返回会话列表', 'list'));
  return card(sessionLabel(state, chatId, entry.sessionId), elements);
}

export function cardCommand(data, state, allowedOpenIds) {
  const value = data?.action?.value;
  const chatId = data?.context?.open_chat_id;
  const openId = data?.operator?.open_id;
  if (!allowedOpenIds.has(openId) || !chatId || value?.chatId !== chatId || value?.feature !== 'sessions') return;
  if (!['new', 'list', 'switch', 'view'].includes(value.action)) return;
  if (['switch', 'view'].includes(value.action) && !findSession(state, chatId, value.sessionId)) return;
  return { chatId, openId, action: value.action, reference: value.sessionId, page: value.page };
}
