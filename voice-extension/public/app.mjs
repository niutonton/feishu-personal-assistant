const el = id => document.getElementById(id);
let session = null, poll = null, busy = false;
const labels = { STALE_TASK: '任务状态已变化，请确认当前状态后重试。', TASK_BUSY: '任务正在执行，请使用补充或排队。', NO_RUNNING_TASK: '当前没有正在执行的任务。', INVALID_TEXT: '请输入非空且不过长的任务内容。', SESSION_NOT_FOUND: '连接已失效，请重新创建。' };
async function api(path, value) {
  const response = await fetch(`/api/voice/${path}`, value === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  const result = await response.json();
  if (!response.ok) throw new Error(labels[result.error] ?? `操作失败：${result.error ?? response.status}`);
  return result;
}
function render() {
  el('open').disabled = !!session || busy; el('close').disabled = !session || busy;
  for (const button of document.querySelectorAll('[data-action]')) button.disabled = !session || busy;
  if (!session) { el('status').textContent = '尚未连接'; return; }
  el('status').textContent = `${session.running ? '后台正在执行' : '后台空闲'} · 排队 ${session.queued} · 待补充 ${session.steering}`;
  el('events').textContent = session.lastEvent ? JSON.stringify(session.lastEvent, null, 2) : '等待任务事件';
}
async function run(fn) {
  busy = true; el('error').textContent = ''; render();
  try { await fn(); } catch (error) { el('error').textContent = error.message; }
  finally { busy = false; render(); }
}
el('open').onclick = () => run(async () => {
  session = await api('open', {});
  poll = setInterval(async () => {
    if (!session || busy) return;
    const id = session.voiceSessionId;
    try { const next = await api(`status?id=${encodeURIComponent(id)}`); if (!busy && session?.voiceSessionId === id && next.generation >= session.generation) { session = next; render(); } }
    catch (error) { el('error').textContent = error.message; clearInterval(poll); }
  }, 1000);
});
el('close').onclick = () => run(async () => { await api('close', { voiceSessionId: session.voiceSessionId }); session = null; clearInterval(poll); });
for (const button of document.querySelectorAll('[data-action]')) button.onclick = () => run(async () => {
  const action = button.dataset.action;
  session = await api('command', { voiceSessionId: session.voiceSessionId, generation: session.generation, requestId: crypto.randomUUID(), action, ...(action === 'cancel' ? {} : { text: el('text').value }) });
});
api('capabilities').then(value => { el('provider').textContent = value.audio.configured ? '音频服务已配置' : '音频适配器：未配置 · 前台对话适配器：未配置'; }).catch(error => { el('error').textContent = error.message; });
