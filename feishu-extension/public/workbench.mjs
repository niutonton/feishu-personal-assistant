import { Marked } from '/feishu/vendor/marked.mjs';
import DOMPurify from '/feishu/vendor/purify.mjs';
import {
  artifactTaskTitle,
  compactArtifactTitle,
  semanticArtifactTitle,
} from '/feishu/artifact-title.mjs?v=4';
import { chooseArtifact } from '/feishu/artifact-selection.mjs?v=1';

const $ = selector => document.querySelector(selector);
const token = new URLSearchParams(location.hash.slice(1)).get('token');
const timeline = $('#timeline');
const chatScroll = $('#conversation-scroll');
const artifactScroll = $('#artifact-scroll');
const workbench = $('#workbench');
const node = (tag, className, text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
};
const clean = value => String(value ?? '')
  .replace(/<system-reminder\b[^>]*>[\s\S]*?(?:<\/system-reminder\s*>|$)/gi, '').trim();
const markdown = new Marked({ gfm: true, breaks: true }, {
  renderer: {
    html() { return ''; },
    // Remote images are not fetched from untrusted conversation content.
    image({ text }) { return text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); },
  },
});
const safeHref = value => {
  try {
    const url = new URL(value);
    if (['http:', 'https:', 'mailto:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {}
  return null;
};
function rendered(text) {
  const fragment = DOMPurify.sanitize(markdown.parse(clean(text)), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'del', 's', 'a', 'code', 'pre', 'blockquote',
      'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'input'],
    ALLOWED_ATTR: ['href', 'title', 'start', 'colspan', 'rowspan', 'type', 'checked', 'disabled'],
  });
  for (const link of fragment.querySelectorAll('a')) {
    const href = safeHref(link.getAttribute('href'));
    if (!href) link.replaceWith(document.createTextNode(link.textContent));
    else {
      link.href = href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
  }
  for (const input of fragment.querySelectorAll('input')) {
    if (input.type !== 'checkbox') input.remove();
    else input.disabled = true;
  }
  for (const table of fragment.querySelectorAll('table')) {
    const wrapper = node('div', 'table-wrap');
    table.replaceWith(wrapper);
    wrapper.append(table);
  }
  return fragment;
}
const plain = text => rendered(text).textContent.trim().replace(/\s+/g, ' ');
const short = (text, length = 100) => text.length > length ? `${text.slice(0, length)}…` : text;
const dateTime = value => {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(date) : '';
};
const statusText = status => ({
  queued: '排队中', running: '执行中', completed: '已完成',
  needs_attention: '需关注', unknown: '状态未知', blocked: '已阻塞',
})[status] ?? '状态未知';
const active = task => ['running', 'queued'].includes(task.status);

let stopped = false;
let loading = false;
let timer;
let previous = '';
let artifacts = [];
let selectedId;
let knownArtifactIds;
let revealSelected = false;
let previewVersion = '';
let recordsVersion = '';
let tasksVersion = '';
const artifactLoads = new Map();
const artifactFileCache = new Map();

function makeArtifact(id, content, fallback, at, extra = {}) {
  const parsed = rendered(content);
  const heading = parsed.querySelector('h1, h2, h3')?.textContent;
  const semanticTitle = semanticArtifactTitle(fallback, content);
  const taskTitle = artifactTaskTitle(fallback);
  const fullTitle = ['对话产物', '任务结果'].includes(taskTitle)
    ? semanticTitle
    : taskTitle || clean(heading) || semanticTitle;
  return {
    id, content: clean(content), title: compactArtifactTitle(semanticTitle), fullTitle,
    at, kind: /(^|\n)\s*(```|~~~)/.test(content) ? '代码与说明' : '文档',
    ...extra,
  };
}
function collectArtifacts(view) {
  const result = [];
  const byContent = new Map();
  for (const task of view.tasks ?? []) {
    if (!clean(task.result)) continue;
    const item = makeArtifact(`task:${task.id ?? task.key}`, task.result, task.text, task.finishedAt ?? task.createdAt, {
      taskId: task.id, status: task.status,
    });
    result.push(item);
    byContent.set(item.content, item);
    for (const file of task.files ?? []) {
      const id = `file:${task.id ?? task.key}:${file.path}`;
      result.push({
        id,
        title: compactArtifactTitle(file.name),
        fullTitle: file.name,
        at: task.finishedAt ?? task.createdAt,
        kind: file.language === 'python' ? 'Python 脚本' : `${file.language || '文本'} 文件`,
        status: task.status,
        taskId: task.id,
        file,
        downloadName: file.name,
        ...artifactFileCache.get(id),
      });
    }
  }
  for (const record of view.records ?? []) {
    if (record.role !== 'assistant' || record.purpose === 'acknowledgement') continue;
    const content = clean(record.text);
    const duplicate = byContent.get(content.replace(/^后台结果：\s*/, '')) || byContent.get(content);
    if (duplicate) {
      duplicate.recordKeys ??= [];
      duplicate.recordKeys.push(record.key);
      continue;
    }
    const tokens = markdown.lexer(content);
    const substantial = content.length > 600 || tokens.some(t => t.type === 'code' || t.type === 'table')
      || (content.length > 240 && tokens.some(t => t.type === 'heading'));
    if (!substantial) continue;
    const item = makeArtifact(`record:${record.key}`, content, '对话产物', record.at, {
      recordKeys: [record.key], status: 'completed',
    });
    result.push(item);
    byContent.set(content, item);
  }
  return result.sort((a, b) => (new Date(a.at).getTime() || 0) - (new Date(b.at).getTime() || 0));
}
function reference(item) {
  const button = node('button', 'artifact-reference');
  button.type = 'button';
  button.title = item.fullTitle;
  button.setAttribute('aria-label', `查看产物：${item.fullTitle}`);
  button.append(node('span', 'file-mark', '▤'));
  const label = node('span', 'reference-label');
  label.append(node('strong', '', item.title), node('small', '', `${item.kind} · 在右侧查看完整内容`));
  button.append(label, node('span', '', '↗'));
  button.addEventListener('click', () => selectArtifact(item.id));
  return button;
}
function renderRecords(view) {
  const version = JSON.stringify([view.records, artifacts.map(a => [a.id, a.recordKeys, a.title, a.fullTitle])]);
  if (recordsVersion === version) return;
  recordsVersion = version;
  const following = chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 80;
  const oldScroll = chatScroll.scrollTop;
  const rows = [];
  for (const record of view.records ?? []) {
    if (!['user', 'assistant'].includes(record.role) || record.purpose === 'acknowledgement' || !clean(record.text)) continue;
    const row = node('article', `message ${record.role}`);
    const meta = node('div', 'message-meta');
    if (record.role === 'assistant') meta.append(node('span', 'assistant-mark', '✳'));
    meta.append(node('strong', '', record.role === 'user' ? '你' : 'Agent'), node('time', '', dateTime(record.at)));
    row.append(meta);
    const item = artifacts.find(a => a.recordKeys?.includes(record.key));
    const body = node('div', 'message-text');
    if (item) {
      const excerpt = rendered(record.text);
      const paragraph = [...excerpt.querySelectorAll('p')].find(p => p.textContent.trim());
      body.classList.add('plain');
      body.textContent = short(paragraph?.textContent.trim() || '完整内容已整理到产物区。', 150);
      row.append(body, reference(item));
    } else {
      body.classList.add('markdown');
      body.append(rendered(record.text));
      row.append(body);
    }
    rows.push(row);
  }
  timeline.replaceChildren(...(rows.length ? rows : [node('div', 'empty-state', '发起对话后，消息会同步到这里')]));
  chatScroll.scrollTop = following ? chatScroll.scrollHeight : oldScroll;
  $('#jump-latest').hidden = following;
}
function renderTasks(view) {
  const tasks = view.tasks ?? [];
  const version = JSON.stringify(tasks);
  if (version === tasksVersion) return;
  tasksVersion = version;
  const expanded = new Set([...$('#task-list').querySelectorAll('details[open]')].map(el => el.dataset.id));
  const focused = document.activeElement.closest?.('[data-task-summary]')?.dataset.taskSummary;
  const items = [];
  for (const task of [...tasks].reverse()) {
    const id = String(task.id ?? task.key);
    const fullTaskTitle = artifactTaskTitle(task.text);
    const taskTitle = compactArtifactTitle(semanticArtifactTitle(task.text, task.result));
    const detail = node('details', 'task-item');
    detail.dataset.id = id;
    detail.open = expanded.has(id);
    const summary = node('summary');
    summary.dataset.taskSummary = id;
    summary.title = fullTaskTitle;
    summary.setAttribute('aria-label', `${taskTitle}：${fullTaskTitle}`);
    const badge = node('span', 'task-status', statusText(task.status));
    if (['queued', 'running', 'completed', 'needs_attention', 'blocked', 'unknown'].includes(task.status)) badge.classList.add(task.status);
    summary.append(node('span', 'task-prompt', taskTitle), badge);
    const body = node('div', 'task-detail');
    const prompt = node('div', 'markdown');
    prompt.append(rendered(task.text));
    body.append(prompt, node('p', '', `${dateTime(task.createdAt)}${task.finishedAt ? ` → ${dateTime(task.finishedAt)}` : ''}`));
    if (task.tools?.length) {
      body.append(node('p', '', '调用工具'));
      const tools = node('ul', 'tool-list');
      for (const tool of task.tools) tools.append(node('li', '', tool));
      body.append(tools);
    }
    for (const item of artifacts.filter(a => a.taskId === task.id)) body.append(reference(item));
    detail.append(summary, body);
    items.push(detail);
  }
  $('#task-list').replaceChildren(...(items.length ? items : [node('div', 'empty-state', '暂无后台任务')]));
  if (focused) [...$('#task-list').querySelectorAll('summary')].find(el => el.dataset.taskSummary === focused)?.focus({ preventScroll: true });
}
function renderArtifactList() {
  const list = $('#artifact-list');
  const signature = JSON.stringify([selectedId, artifacts.map(a => [a.id, a.title, a.fullTitle, a.status])]);
  if (list.dataset.version === signature) return;
  list.dataset.version = signature;
  const scroll = list.scrollLeft;
  const focused = document.activeElement.dataset.artifactId;
  list.replaceChildren(...[...artifacts].reverse().map(item => {
    const button = node('button', 'artifact-choice');
    button.type = 'button';
    button.dataset.artifactId = item.id;
    button.setAttribute('aria-pressed', String(selectedId === item.id));
    button.setAttribute('aria-label', `查看产物：${item.fullTitle}`);
    button.title = item.fullTitle;
    const label = node('span');
    label.append(node('strong', '', item.title), node('small', '', `${item.kind} · ${statusText(item.status)}`));
    button.append(node('span', '', item.file ? '⌘' : item.kind === '文档' ? '▤' : '⌘'), label);
    button.addEventListener('click', () => selectArtifact(item.id));
    return button;
  }));
  list.scrollLeft = scroll;
  if (focused) [...list.children].find(el => el.dataset.artifactId === focused)?.focus({ preventScroll: true });
  if (revealSelected) {
    list.querySelector(`[data-artifact-id="${CSS.escape(selectedId)}"]`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    revealSelected = false;
  }
}
async function loadArtifactFile(item) {
  if (!item.file || item.rawContent !== undefined || artifactLoads.has(item.id)) return;
  const request = fetch(`/api/feishu/workbench/artifact?${new URLSearchParams({
    taskId: item.taskId,
    path: item.file.path,
  })}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  }).then(async response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const file = await response.json();
    artifactFileCache.set(item.id, { rawContent: file.content, file });
    const current = artifacts.find(artifact => artifact.id === item.id);
    if (current) Object.assign(current, { rawContent: file.content, file });
  }).catch(() => {
    const current = artifacts.find(artifact => artifact.id === item.id);
    if (current) current.loadError = '文件暂时无法读取，请刷新后重试。';
  }).finally(() => {
    artifactLoads.delete(item.id);
    previewVersion = '';
    renderPreview();
  });
  artifactLoads.set(item.id, request);
  await request;
}
function renderPreview() {
  const item = artifacts.find(a => a.id === selectedId);
  $('#artifact-empty').hidden = Boolean(item);
  $('#artifact-view').hidden = !item;
  if (!item) { previewVersion = ''; return; }
  const version = JSON.stringify([item.id, item.content, item.rawContent, item.loadError, item.status]);
  if (previewVersion === version) return;
  const sameItem = $('#artifact-view').dataset.id === item.id;
  const oldScroll = artifactScroll.scrollTop;
  previewVersion = version;
  $('#artifact-view').dataset.id = item.id;
  $('#artifact-title').textContent = item.fullTitle;
  $('#artifact-meta').textContent = `${item.kind} · ${statusText(item.status)}${dateTime(item.at) ? ` · ${dateTime(item.at)}` : ''}`;
  const filePending = Boolean(item.file && item.rawContent === undefined);
  $('#copy-artifact').disabled = filePending;
  $('#download-artifact').disabled = filePending;
  const content = $('#artifact-content');
  if (item.file) {
    content.className = 'artifact-content code-view';
    if (item.rawContent === undefined && !item.loadError) {
      content.replaceChildren(node('div', 'artifact-loading', '正在读取文件…'));
      void loadArtifactFile(item);
    } else if (item.loadError) {
      content.replaceChildren(node('div', 'artifact-loading error', item.loadError));
    } else {
      const pre = node('pre');
      const code = node('code');
      code.dataset.language = item.file.language;
      code.textContent = item.rawContent;
      pre.append(code);
      content.replaceChildren(pre);
    }
  } else {
    content.className = 'markdown artifact-content';
    content.replaceChildren(rendered(item.content));
  }
  const links = new Map([...content.querySelectorAll('a')].map(a => [a.href, a.textContent]));
  const related = [];
  if (links.size) {
    related.push(node('h3', '', '相关链接'));
    for (const [href, title] of links) {
      const link = node('a', '', `${title || href} ↗`);
      link.href = href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      related.push(link);
    }
  }
  $('#artifact-links').replaceChildren(...related);
  artifactScroll.scrollTop = sameItem ? oldScroll : 0;
}
function setWorkspaceTab(name) {
  for (const tab of ['artifacts', 'tasks']) {
    const selected = tab === name;
    $(`#${tab}-tab`).setAttribute('aria-selected', String(selected));
    $(`#${tab}-tab`).tabIndex = selected ? 0 : -1;
    $(`#${tab}-panel`).hidden = !selected;
  }
}
function setMobilePane(name) {
  workbench.dataset.mobilePane = name;
  $('#show-conversation').setAttribute('aria-pressed', String(name === 'conversation'));
  $('#show-workspace').setAttribute('aria-pressed', String(name === 'workspace'));
}
function selectArtifact(id) {
  selectedId = id;
  setWorkspaceTab('artifacts');
  setMobilePane('workspace');
  renderArtifactList();
  renderPreview();
}
function render(view) {
  const nextArtifacts = collectArtifacts(view);
  const nextIds = new Set(nextArtifacts.map(item => item.id));
  const choice = chooseArtifact(knownArtifactIds, [...nextIds], selectedId);
  artifacts = nextArtifacts;
  selectedId = choice.selectedId;
  if (choice.added) {
    revealSelected = true;
    setWorkspaceTab('artifacts');
    setMobilePane('workspace');
  }
  knownArtifactIds = nextIds;
  $('#conversation-title').textContent = clean(view.title) || '新对话';
  $('#session-label').textContent = `会话 ${view.sessionNumber}${view.current ? ' · 当前' : ' · 历史'}`;
  $('#updated-at').textContent = view.updatedAt ? `同步于 ${dateTime(view.updatedAt)}` : '已同步';
  $('#artifact-count').textContent = $('#mobile-count').textContent = String(artifacts.length);
  $('#task-count').textContent = String(view.tasks?.length ?? 0);
  const pending = (view.tasks ?? []).filter(active);
  const attention = (view.tasks ?? []).some(t => ['blocked', 'unknown', 'needs_attention'].includes(t.status));
  const activity = $('#activity');
  activity.className = `activity${pending.length ? ' running' : attention ? ' attention' : ''}`;
  activity.textContent = pending.length
    ? `${pending.some(t => t.status === 'running') ? '正在处理' : '等待执行'} · ${short(plain(pending[0].text), 35)}${pending.length > 1 ? ` · 共 ${pending.length} 项` : ''}`
    : attention ? '有任务需要关注 · 可在执行过程中查看' : '已同步，等待你的下一步';
  renderRecords(view);
  renderTasks(view);
  renderArtifactList();
  renderPreview();
}
function showFatal(message) {
  stopped = true;
  clearTimeout(timer);
  $('#fatal-message').textContent = message;
  $('#fatal').hidden = false;
  $('#connection-dot').className = 'status-dot error';
  $('#connection-label').textContent = '连接失败';
  $('#activity').textContent = '连接失败，请重新获取工作台链接';
}
async function load() {
  if (stopped || loading) return;
  clearTimeout(timer);
  if (!token) return showFatal('链接缺少访问令牌，请从飞书重新打开工作台。');
  loading = true;
  try {
    const response = await fetch('/api/feishu/workbench', {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store',
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 401) return showFatal('链接无效或已过期，请从飞书重新获取。');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const view = await response.json();
    const serialized = JSON.stringify(view);
    if (serialized !== previous) {
      render(view);
      previous = serialized;
    }
    $('#connection-dot').className = 'status-dot';
    $('#connection-label').textContent = '实时同步';
  } catch {
    previous = '';
    $('#connection-dot').className = 'status-dot error';
    $('#connection-label').textContent = '正在重连';
    $('#activity').textContent = '连接中断，正在重试；当前内容为上次同步';
  } finally {
    loading = false;
    if (!stopped) timer = setTimeout(load, 1000);
  }
}
$('#refresh').addEventListener('click', () => { previous = ''; void load(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) void load(); });
// A different share link can navigate within this same page by changing only
// the fragment. Reload to bind the UI and authorization to that session.
window.addEventListener('hashchange', () => location.reload());
$('#show-conversation').addEventListener('click', () => setMobilePane('conversation'));
$('#show-workspace').addEventListener('click', () => setMobilePane('workspace'));
for (const name of ['artifacts', 'tasks']) {
  $(`#${name}-tab`).addEventListener('click', () => setWorkspaceTab(name));
  $(`#${name}-tab`).addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 'artifacts' : event.key === 'End' ? 'tasks' : name === 'tasks' ? 'artifacts' : 'tasks';
    setWorkspaceTab(next);
    $(`#${next}-tab`).focus();
  });
}
$('#jump-latest').addEventListener('click', () => { chatScroll.scrollTop = chatScroll.scrollHeight; });
chatScroll.addEventListener('scroll', () => {
  $('#jump-latest').hidden = chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 80;
});
$('#focus-artifact').addEventListener('click', () => {
  const focused = workbench.classList.toggle('focus-artifact');
  $('#focus-artifact').setAttribute('aria-pressed', String(focused));
  $('#focus-artifact').setAttribute('aria-label', focused ? '恢复双栏布局' : '展开产物阅读区');
  $('#focus-artifact').title = focused ? '恢复双栏' : '展开阅读';
});
$('#copy-artifact').addEventListener('click', async () => {
  const item = artifacts.find(a => a.id === selectedId);
  if (!item || (item.file && item.rawContent === undefined)) return;
  try {
    await navigator.clipboard.writeText(item.rawContent ?? item.content);
    $('#action-feedback').textContent = '正文已复制';
  } catch { $('#action-feedback').textContent = '复制失败，请选中正文手动复制'; }
});
$('#download-artifact').addEventListener('click', () => {
  const item = artifacts.find(a => a.id === selectedId);
  if (!item || (item.file && item.rawContent === undefined)) return;
  const url = URL.createObjectURL(new Blob([item.rawContent ?? item.content], {
    type: item.file ? 'text/plain;charset=utf-8' : 'text/markdown;charset=utf-8',
  }));
  const link = node('a');
  link.href = url;
  link.download = item.downloadName ?? `${item.title.replace(/[\\/:*?"<>|]/g, '_')}.md`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  $('#action-feedback').textContent = item.file ? '已下载源文件' : '已下载 Markdown 文件';
});
let dragging = false;
const divider = $('#pane-divider');
function setWidth(percent) {
  const width = Math.max(28, Math.min(55, percent));
  workbench.style.setProperty('--chat-width', `${width}%`);
  divider.setAttribute('aria-valuenow', String(Math.round(width)));
}
divider.addEventListener('pointerdown', event => {
  dragging = true;
  divider.setPointerCapture(event.pointerId);
  event.preventDefault();
});
divider.addEventListener('pointermove', event => {
  if (dragging) setWidth((event.clientX - workbench.getBoundingClientRect().left) / workbench.clientWidth * 100);
});
divider.addEventListener('pointerup', () => { dragging = false; });
divider.addEventListener('pointercancel', () => { dragging = false; });
divider.addEventListener('keydown', event => {
  if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    setWidth(event.key === 'Home' ? 28 : event.key === 'End' ? 55 : Number(divider.getAttribute('aria-valuenow')) + (event.key === 'ArrowRight' ? 2 : -2));
  }
});
void load();
