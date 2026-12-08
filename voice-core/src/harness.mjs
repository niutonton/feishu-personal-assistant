import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export function queryEvidence(events, turn) {
  return events.filter(e => e.type === 'tool/result' && e.data.turn === turn).flatMap(e =>
    (e.data.message?.content ?? []).filter(c => c.type === 'tool-result').flatMap(c => {
      for (const block of c.content ?? []) {
        if (block.type !== 'text') continue;
        try {
          const value = JSON.parse(block.text);
          if (['search_documents', 'read_document', 'read_agenda'].includes(value.action))
            return [{ action: value.action, status: value.status, checkedAt: value.checkedAt }];
        } catch {}
      }
      return c.isError ? [{ action: 'query', status: 'query_failed' }] : [];
    }));
}
export class Harness {
  constructor(root, { sessionBound = false, pollMs = 650, slowAfterMs = 240000,
    configUrl = new URL('work/harness-connection.local.json', root),
    createRequest,
  } = {}) {
    this.root = root;
    this.configUrl = configUrl;
    this.createRequest = createRequest;
    this.sessionBound = sessionBound;
    this.revision = sessionBound ? 'feishu-session-v1' : 'live-query-v1';
    this.pollMs = pollMs;
    this.slowAfterMs = slowAfterMs;
    this.abort = new AbortController();
  }
  async login() {
    const config = JSON.parse(await readFile(this.configUrl));
    const url = new URL(config.upstreamLaunchUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.hostname !== '127.0.0.1'
        || url.username || url.password) throw new Error('后台地址必须为本机回环地址');
    this.origin = url.origin;
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
    this.cookie = response.headers.getSetCookie().map(x => x.split(';')[0]).join('; ');
    await response.body?.cancel();
    if (!this.cookie) throw new Error('后台登录失败，请检查 Harness 服务');
  }
  async rpc(method, args) {
    if (!this.cookie) await this.login();
    const response = await fetch(`${this.origin}/api/session/${method}`, {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { Cookie: this.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: `session/${method}`, payload: { args } }),
    });
    if (!response.ok) { this.cookie = null; throw new Error(`后台 HTTP ${response.status}`); }
    const data = await response.json();
    if (!data.result?.ok) throw Object.assign(new Error(`后台请求失败：${data.result?.error?.code ?? 'unknown'}`), { rejected: true });
    return data.result.value;
  }
  async create(sessionId) {
    if (this.sessionBound) {
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('飞书会话编号无效');
      return sessionId;
    }
    if (!this.createRequest) throw new Error('缺少新建后台会话配置');
    const result = await this.rpc('create', { request: this.createRequest });
    return result.sessionId;
  }
  async run(sessionId, requestId, text, onProgress = () => {}) {
    try {
      await this.rpc('prompt', { request: { sessionId, requestId, mode: 'queue', content: [{ type: 'text', text }] } });
    } catch (error) {
      if (error.rejected) throw Object.assign(error, { terminal: true });
      // A lost admission response does not prove rejection. Observe the same ID.
      await onProgress({ tools: [], tracking: 'reconnecting' });
    }
    return this.observe(sessionId, requestId, onProgress);
  }
  close() { this.abort.abort(); }
  async inspectRequest(sessionId, requestId) {
    const list = await this.rpc('list', { _request: {} });
    const session = list.items.find(x => x.sessionId === sessionId);
    if (!session) return { tools: [], tracking: 'unconfirmed' };
    let events = [], beforeSeq;
    for (;;) {
      const page = await this.rpc('page', { request: {
        address: { kind: 'session', sessionId }, throughSeq: session.projections.asOfSeq,
        maxMessages: 100, ...(beforeSeq === undefined ? {} : { beforeSeq }),
      } });
      const chunk = page.records.map(x => x.event);
      events = [...chunk, ...events];
      const start = events.findIndex(x => x.type === 'user/message' && x.data.source?.rpcId === requestId);
      const turn = start >= 0 ? events.slice(0, start).findLast(x => x.type === 'turn/start')?.data.turn : undefined;
      if (turn !== undefined) {
        const after = events.slice(start + 1).filter(x => x.data.turn === turn);
        const tools = after.filter(x => x.type === 'tool/call').map(x => x.data.name);
        const end = after.find(x => x.type === 'turn/end');
        if (!end) return { tools, tracking: 'running' };
        if (end.data.reason.kind !== 'completed') return { tools, result: {
          text: `后台未完成：${end.data.reason.kind}。任务已经结束，不会自动重做。`,
          outcome: 'failed', evidence: [], tools,
        } };
        const text = after.filter(x => x.type === 'assistant/message')
          .flatMap(x => x.data.message?.content ?? []).filter(x => x.type === 'text')
          .map(x => x.text).join('\n') || '后台已完成，但没有文字结果。';
        const evidence = queryEvidence(after, turn);
        return { tools, result: { text, evidence, tools,
          outcome: evidence.some(e => e.status !== 'succeeded') ? 'needs_attention' : 'completed' } };
      }
      if (!page.hasMore || !chunk.length || chunk[0].seq === beforeSeq) break;
      beforeSeq = chunk[0].seq;
    }
    return { tools: [], tracking: 'unconfirmed' };
  }
  async track(sessionId, requestId, onProgress = () => {}) {
    return this.observe(sessionId, requestId, onProgress);
  }
  async observe(sessionId, requestId, onProgress = () => {}) {
    const started = Date.now();
    let lastProgress = '';
    let tools = [];
    while (!this.abort.signal.aborted) {
      let observation;
      try { observation = await this.inspectRequest(sessionId, requestId); }
      catch { observation = { tools, tracking: 'reconnecting' }; }
      if (observation.result) return observation.result;
      tools = observation.tools;
      const progress = { tools, tracking: observation.tracking, slow: Date.now() - started >= this.slowAfterMs };
      const signature = JSON.stringify(progress);
      if (signature !== lastProgress) { await onProgress(progress); lastProgress = signature; }
      await delay(progress.slow ? Math.max(this.pollMs, 2000) : this.pollMs, undefined, { signal: this.abort.signal })
        .catch(error => { if (!this.abort.signal.aborted) throw error; });
    }
    throw Object.assign(new Error('服务停止，后台状态将在重启后继续核对'), { uncertain: true });
  }
}
