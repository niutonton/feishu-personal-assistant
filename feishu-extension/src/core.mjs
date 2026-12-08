import { normalizeHistory } from './sessions.mjs';

const textOf = content => Array.isArray(content)
  ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
  : '';
const mentionOpenId = mention => {
  const value = typeof mention?.id === 'string' ? mention.id : mention?.id?.open_id;
  return typeof value === 'string' && value.startsWith('ou_') ? value : undefined;
};
const postText = (value, depth = 0) => {
  if (depth > 8 || value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const inline = value.every(item => item && typeof item === 'object' && typeof item.tag === 'string');
    return value.map(item => postText(item, depth + 1)).filter(Boolean).join(inline ? '' : '\n');
  }
  if (typeof value !== 'object') return '';
  if (typeof value.text === 'string') return value.text;
  if (value.content !== undefined) {
    return [typeof value.title === 'string' ? value.title : '', postText(value.content, depth + 1)]
      .filter(Boolean).join('\n');
  }
  return Object.values(value).map(item => postText(item, depth + 1)).filter(Boolean).join('\n');
};

export function normalizeIncomingMessage(data, maxTextChars, botOpenId) {
  const sender = data?.sender;
  const message = data?.message;
  const openId = sender?.sender_id?.open_id;
  if (sender?.sender_type !== 'user' || typeof openId !== 'string' || !openId) return { kind: 'ignore' };
  if (!message || typeof message.message_id !== 'string' || typeof message.chat_id !== 'string') return { kind: 'ignore' };
  if (message.chat_type !== 'p2p' && message.chat_type !== 'group') return { kind: 'ignore' };

  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  const botMention = message.chat_type === 'group'
    ? mentions.find(mention => mentionOpenId(mention) === botOpenId)
    : undefined;
  if (message.chat_type === 'group' && !botMention) return { kind: 'ignore' };
  const base = {
    messageId: message.message_id,
    chatId: message.chat_id,
    chatType: message.chat_type,
    openId,
  };
  let parsed;
  try {
    parsed = JSON.parse(message.content);
  } catch {
    return { kind: 'invalid', ...base };
  }
  if (message.message_type === 'audio') {
    if (typeof parsed?.file_key !== 'string' || !parsed.file_key) return { kind: 'invalid', ...base };
    const durationMs = Number.isSafeInteger(parsed.duration) && parsed.duration > 0 ? parsed.duration : undefined;
    return { kind: 'audio', ...base, fileKey: parsed.file_key, durationMs };
  }
  if (!['text', 'post'].includes(message.message_type)) return { kind: 'unsupported', ...base };

  if (message.message_type === 'text' && typeof parsed?.text !== 'string') return { kind: 'invalid', ...base };
  let text = message.message_type === 'post' ? postText(parsed) : parsed.text;
  const mentionedNames = [];
  if (typeof botMention?.key === 'string' && botMention.key) text = text.replaceAll(botMention.key, '');
  for (const mention of mentions) {
    if (!mention || mention === botMention || typeof mention.key !== 'string' || !mention.key) continue;
    const name = typeof mention.name === 'string' && mention.name.trim() ? mention.name.trim() : '未知用户';
    // open_id is scoped to the bot app and cannot be queried with the
    // separate lark-cli user identity. Preserve the display name so delegated
    // tasks resolve the person through the user's visible contact directory.
    text = text.replaceAll(mention.key, `@${name}`);
    if (name !== '未知用户') mentionedNames.push(name);
  }
  text = text.trim();
  if (!text || text.length > maxTextChars) return { kind: 'invalid', ...base };
  return {
    kind: 'text',
    ...base,
    text,
    ...(mentionedNames.length ? { mentionedNames: [...new Set(mentionedNames)] } : {}),
  };
}

export function splitText(text, maxChars) {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) throw new TypeError('maxChars must be positive');
  const source = String(text).trim();
  if (!source) return [];
  const chunks = [];
  let rest = source;
  while (rest.length > maxChars) {
    const candidate = rest.slice(0, maxChars + 1);
    let cut = Math.max(candidate.lastIndexOf('\n'), candidate.lastIndexOf('。'), candidate.lastIndexOf('. '));
    if (cut < Math.floor(maxChars * 0.5)) cut = maxChars;
    else cut += 1;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export class KeyedSerialQueue {
  #tails = new Map();

  run(key, operation) {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    this.#tails.set(key, current);
    void current.finally(() => {
      if (this.#tails.get(key) === current) this.#tails.delete(key);
    }).catch(() => undefined);
    return current;
  }
}

export function normalizeState(value, maxRecent) {
  const chats = {};
  if (value?.chats && typeof value.chats === 'object' && !Array.isArray(value.chats)) {
    for (const [chatId, entry] of Object.entries(value.chats)) {
      if (typeof entry?.sessionId === 'string' && /^session-[A-Za-z0-9-]+$/.test(entry.sessionId)) {
        chats[chatId] = { sessionId: entry.sessionId };
      }
    }
  }
  const p2pChatByOpenId = {};
  if (value?.p2pChatByOpenId && typeof value.p2pChatByOpenId === 'object' && !Array.isArray(value.p2pChatByOpenId)) {
    for (const [openId, chatId] of Object.entries(value.p2pChatByOpenId)) {
      if (/^ou_[A-Za-z0-9]+$/.test(openId) && typeof chatId === 'string' && chatId.startsWith('oc_')) {
        p2pChatByOpenId[openId] = chatId;
      }
    }
  }
  const recentMessageIds = Array.isArray(value?.recentMessageIds)
    ? value.recentMessageIds.filter(id => typeof id === 'string').slice(-maxRecent)
    : [];
  const seenUnauthorizedOpenIds = Array.isArray(value?.seenUnauthorizedOpenIds)
    ? [...new Set(value.seenUnauthorizedOpenIds.filter(id => typeof id === 'string'))].slice(-100)
    : [];
  const approvedOpenIds = Array.isArray(value?.approvedOpenIds)
    ? [...new Set(value.approvedOpenIds.filter(id => typeof id === 'string' && /^ou_[A-Za-z0-9]+$/.test(id)))].slice(-1000)
    : [];
  const authorizationRequests = {};
  if (value?.authorizationRequests && typeof value.authorizationRequests === 'object' && !Array.isArray(value.authorizationRequests)) {
    for (const [openId, request] of Object.entries(value.authorizationRequests)) {
      if (!/^ou_[A-Za-z0-9]+$/.test(openId) || typeof request?.chatId !== 'string' || !request.chatId.startsWith('oc_')) continue;
      if (!['pending', 'approved', 'rejected'].includes(request.status)) continue;
      authorizationRequests[openId] = {
        chatId: request.chatId,
        status: request.status,
        requestedAt: Number.isFinite(request.requestedAt) ? request.requestedAt : 0,
        reviewedAt: Number.isFinite(request.reviewedAt) ? request.reviewedAt : 0,
      };
    }
  }
  return {
    version: 4,
    chats,
    p2pChatByOpenId,
    history: normalizeHistory(value?.history, chats),
    recentMessageIds,
    seenUnauthorizedOpenIds,
    approvedOpenIds,
    authorizationRequests,
  };
}

export function rememberMessage(state, messageId, maxRecent) {
  if (state.recentMessageIds.includes(messageId)) return false;
  state.recentMessageIds.push(messageId);
  if (state.recentMessageIds.length > maxRecent) state.recentMessageIds.splice(0, state.recentMessageIds.length - maxRecent);
  return true;
}

export class ResponseTracker {
  #currentTurns = new Map();
  #pending = new Map();
  #timeoutMs;

  constructor(timeoutMs) {
    this.#timeoutMs = timeoutMs;
  }

  wait(sessionId, requestId, submit) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        reject(new Error('HARNESS_RESPONSE_TIMEOUT'));
      }, this.#timeoutMs);
      timer.unref?.();
      this.#pending.set(requestId, { sessionId, requestId, turn: undefined, texts: [], resolve, reject, timer });
      Promise.resolve().then(submit).catch(error => {
        const pending = this.#pending.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.#pending.delete(requestId);
        reject(error);
      });
    });
  }

  observe(sessionId, event) {
    if (event?.type === 'turn/start') {
      this.#currentTurns.set(sessionId, event.data?.turn);
      return;
    }
    if (event?.type === 'user/message') {
      const source = event.data?.message?.source ?? event.data?.source;
      const pending = this.#pending.get(source?.rpcId);
      if (pending?.sessionId === sessionId) pending.turn = this.#currentTurns.get(sessionId);
      return;
    }
    if (event?.type === 'assistant/message') {
      for (const pending of this.#pending.values()) {
        if (pending.sessionId === sessionId && pending.turn === event.data?.turn) {
          const text = textOf(event.data?.message?.content ?? event.data?.content).trim();
          if (text) pending.texts.push(text);
        }
      }
      return;
    }
    if (event?.type !== 'turn/end') return;
    for (const [requestId, pending] of this.#pending) {
      if (pending.sessionId !== sessionId || pending.turn !== event.data?.turn) continue;
      clearTimeout(pending.timer);
      this.#pending.delete(requestId);
      const outcome = event.data?.reason?.kind;
      if (outcome === 'completed') pending.resolve(pending.texts.join('\n\n').trim());
      else pending.reject(new Error(`HARNESS_TURN_${String(outcome ?? 'FAILED').toUpperCase()}`));
    }
  }

  dispose() {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('HARNESS_DISPOSED'));
    }
    this.#pending.clear();
  }
}

export class VoiceTurnMirror {
  #currentTurns = new Map();
  #active = new Map();

  observe(sessionId, event) {
    if (event?.type === 'turn/start') {
      this.#currentTurns.set(sessionId, event.data?.turn);
      return [];
    }
    if (event?.type === 'user/message') {
      const source = event.data?.message?.source ?? event.data?.source;
      if (typeof source?.rpcId !== 'string' || !source.rpcId.startsWith('voice-')) return [];
      const turn = this.#currentTurns.get(sessionId);
      const text = textOf(event.data?.message?.content ?? event.data?.content).trim();
      if (!Number.isSafeInteger(turn) || !text) return [];
      this.#active.set(sessionId, { turn, texts: [] });
      return [{ role: 'user', text }];
    }
    const active = this.#active.get(sessionId);
    if (!active || active.turn !== event.data?.turn) return [];
    if (event?.type === 'assistant/message') {
      const text = textOf(event.data?.message?.content ?? event.data?.content).trim();
      if (text) active.texts.push(text);
      return [];
    }
    if (event?.type !== 'turn/end') return [];
    this.#active.delete(sessionId);
    return event.data?.reason?.kind === 'completed' && active.texts.length
      ? [{ role: 'assistant', text: active.texts.join('\n\n').trim() }]
      : [];
  }

  dispose() {
    this.#currentTurns.clear();
    this.#active.clear();
  }
}
