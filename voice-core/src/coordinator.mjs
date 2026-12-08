import { EventEmitter } from 'node:events';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

export class Coordinator extends EventEmitter {
  constructor({ file, harness, reference = '' }) {
    super(); this.file = file; this.harness = harness; this.reference = reference;
    this.state = { browsers: {}, sessions: {} };
    this.saving = Promise.resolve(); this.active = new Set(); this.waiters = new Map();
  }
  async load() {
    await mkdir(new URL('.', this.file), { recursive: true, mode: 0o700 });
    try { this.state = JSON.parse(await readFile(this.file)); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    for (const session of Object.values(this.state.sessions)) {
      for (const task of session.tasks) if (['queued', 'running'].includes(task.status)) {
        if (task.status === 'queued' && task.resumeAfterRestart === true) {
          delete task.resumeAfterRestart;
          continue;
        }
        task.status = task.status === 'queued' ? 'blocked' : 'unknown';
        task.result = '服务重启前任务未确认完成；不会自动重做，将核对已提交的后台任务。';
      }
    }
    await this.save();
  }
  save() {
    const snapshot = JSON.stringify(this.state);
    const work = this.saving.then(async () => {
      const tmp = new URL(`${this.file.pathname}.tmp`, this.file);
      await writeFile(tmp, snapshot, { mode: 0o600 });
      await rename(tmp, this.file);
    });
    this.saving = work.catch(() => {});
    return work;
  }
  async browser(cookie) {
    if (cookie && this.state.browsers[cookie]) return cookie;
    const id = randomUUID(); this.state.browsers[id] = { current: null };
    await this.newSession(id); return id;
  }
  current(browser) { return this.state.sessions[this.state.browsers[browser]?.current]; }
  async newSession(browser) {
    const session = { id: randomUUID(), createdAt: new Date().toISOString(), harnessId: null, records: [], tasks: [] };
    this.state.sessions[session.id] = session; this.state.browsers[browser].current = session.id;
    await this.save(); return session;
  }
  view(session) {
    return { id: session.id, records: session.records, tasks: session.tasks };
  }
  changed(session) { this.emit('change', session.id); }
  async record(session, role, text, key = randomUUID(), extra = {}) {
    if (!text?.trim()) return;
    const existing = session.records.find(x => x.key === key);
    if (existing?.text === text.slice(0, 16000)) return;
    if (existing) Object.assign(existing, { text: text.slice(0, 16000), ...extra });
    else session.records.push({ key, role, text: text.slice(0, 16000), at: Date.now(), ...extra });
    await this.save(); this.changed(session);
  }
  context(session) {
    return JSON.stringify({
      note: '以下是上下文数据，历史字幕可能识别有误，生成回复不代表用户已听见。不得重做历史任务。',
      records: session.records.filter(r => r.role !== 'playback').slice(-30),
      tasks: session.tasks.slice(-8).map(t => ({ id: t.id, text: t.text, status: t.status, result: t.result?.slice(0, 5000) })),
    });
  }
  async enqueue(session, text, key, extra = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > 8000) throw new Error('请输入 1–8000 字的任务');
    if (typeof key !== 'string' || key.length > 200) throw new Error('无效请求编号');
    let task = session.tasks.find(t => t.key === key);
    if (task) return task;
    if (session.tasks.some(t => t.status === 'unknown')) throw new Error('前序任务状态未确认，请新建验证会话');
    if (session.tasks.filter(t => ['running', 'queued'].includes(t.status)).length >= 12) throw new Error('排队任务过多');
    task = { id: randomUUID(), key, text, status: 'queued', createdAt: Date.now(), ...extra };
    session.tasks.push(task);
    await this.save(); this.changed(session);
    void this.drain(session);
    return task;
  }
  async wait(session, task) {
    if (!['queued', 'running'].includes(task.status) && !(task.status === 'unknown' && this.harness.track && session.harnessId)) return task;
    return new Promise(resolve => {
      const list = this.waiters.get(task.id) ?? [];
      list.push(resolve); this.waiters.set(task.id, list);
    });
  }
  resumePending() {
    for (const session of Object.values(this.state.sessions)) {
      const recoverable = this.harness.track && session.harnessId &&
        session.tasks.some(t => t.status === 'unknown');
      if (recoverable || session.tasks.some(t => t.status === 'queued')) {
        void this.drain(session).catch(() => {});
      }
    }
  }
  async drain(session) {
    if (this.active.has(session.id)) return;
    this.active.add(session.id);
    try {
      for (;;) {
        const recovering = this.harness.track && session.harnessId
          ? session.tasks.find(t => t.status === 'unknown') : undefined;
        const task = recovering ?? session.tasks.find(t => t.status === 'queued');
        if (!task) break;
        task.status = 'running';
        if (recovering) {
          task.tracking = 'reconnecting';
          delete task.finishedAt;
          delete task.result;
          // Old versions delivered "unknown" as a final result. A verified terminal
          // result needs a new delivery ID, including after another restart.
          task.deliveryRevision = (task.deliveryRevision ?? 0) + 1;
          delete task.meetingDelivery;
        }
        try {
          await this.save(); this.changed(session);
          if (!recovering && (!session.harnessId || session.harnessRevision !== this.harness.revision)) {
            // Upgrade only at the next queued task; retain UI history and never replay old work.
            session.harnessId = await this.harness.create(session.id);
            session.harnessRevision = this.harness.revision;
            if (!session.harnessId) throw new Error('后台未返回会话编号');
            await this.save();
          }
          const prompt = this.harness.sessionBound
            ? task.text
            : `当前时间：${new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' })} +08:00（Asia/Shanghai）。\n共享会话记录：\n${this.context(session)}\n\n只读参考资料《原生语音与Harness协作架构草案.md》：\n${this.reference}\n\n当前任务：${task.text}`;
          const progress = async progress => {
            task.tools = progress.tools;
            task.tracking = progress.tracking;
            task.slow = progress.slow;
            await this.save(); this.changed(session);
          };
          const result = recovering
            ? await this.harness.track(session.harnessId, task.id, progress)
            : await this.harness.run(session.harnessId, task.id, prompt, progress);
          task.result = typeof result === 'string' ? result : result.text;
          task.status = typeof result === 'string' ? 'completed' : result.outcome;
          task.evidence = typeof result === 'string' ? [] : result.evidence;
          delete task.tracking;
          delete task.slow;
        } catch (e) {
          // #region debug-point C:task-error
          if (process.env.DEBUG_SERVER_URL) void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: 'credential-task-sync', runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: 'C', msg: '[DEBUG] task catch', data: { uncertain: e.uncertain === true, status: task.status }, ts: Date.now() }) }).catch(() => {});
          // #endregion
          task.status = e.terminal ? 'failed' : 'unknown';
          task.result = `${e.message}。未自动重试。`;
        }
        task.finishedAt = Date.now();
        // #region debug-point C:task-finished
        if (process.env.DEBUG_SERVER_URL) void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: 'credential-task-sync', runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: 'C', msg: '[DEBUG] task settled', data: { status: task.status }, ts: Date.now() }) }).catch(() => {});
        // #endregion
        await this.save(); this.changed(session);
        for (const resolve of this.waiters.get(task.id) ?? []) resolve(task);
        this.waiters.delete(task.id);
        // A timed-out predecessor must not be overtaken by subsequent requests.
        if (task.status === 'unknown') {
          const blocked = session.tasks.filter(t => t.status === 'queued');
          for (const queued of blocked) {
            queued.status = 'blocked'; queued.result = '前序任务状态未确认，请新建验证会话。';
          }
          await this.save(); this.changed(session);
          for (const queued of blocked) {
            for (const resolve of this.waiters.get(queued.id) ?? []) resolve(queued);
            this.waiters.delete(queued.id);
          }
          break;
        }
      }
    } finally { this.active.delete(session.id); }
  }
}
