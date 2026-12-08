const RECORD_KEY = /^(?:voice|reply):([^:]+)(?::|$)/;
const TASK_KEY = /^fc:([^:]+):/;
const MEETING_KEY = /^meeting:(\d{10,30}):/;
const MAX_BODY_CHARS = 24000;

export function voiceCallId(key) {
  if (typeof key !== 'string') return null;
  return RECORD_KEY.exec(key)?.[1] ?? (MEETING_KEY.exec(key)?.[1] ? `meeting-${MEETING_KEY.exec(key)[1]}` : null);
}

export function voiceTaskCallId(key) {
  if (typeof key !== 'string') return null;
  return TASK_KEY.exec(key)?.[1] ?? (MEETING_KEY.exec(key)?.[1] ? `meeting-${MEETING_KEY.exec(key)[1]}` : null);
}

const label = role => role === 'user' ? '你' : '牛晓腾的分身';

const latestWithin = (entries, maxChars) => {
  const visible = [];
  let length = 0;
  const limit = Math.max(1, maxChars);
  for (let index = entries.length - 1; index >= 0; index--) {
    const marker = '_内容过长，已截取末尾_\n';
    const tailChars = limit - marker.length;
    const entry = entries[index].length <= limit
      ? entries[index]
      : tailChars > 0 ? `${marker}${entries[index].slice(-tailChars)}` : entries[index].slice(-limit);
    const addition = entry.length + (visible.length ? 7 : 0);
    if (visible.length && length + addition > maxChars) break;
    visible.unshift(entry);
    length += addition;
  }
  return { visible, omitted: visible.length < entries.length };
};

export function voiceCallCard(records, tasks = [], maxChars = MAX_BODY_CHARS) {
  const entries = records
    .filter(record => ['user', 'assistant'].includes(record.role) && record.purpose !== 'acknowledgement')
    .map(record => `**${label(record.role)}**\n${record.text.trim()}`);
  const taskEntries = tasks
    .filter(task => task.result)
    .map((task, index) => `**任务 ${index + 1}**\n${task.result.trim()}`);
  const taskContent = latestWithin(taskEntries, Math.floor(maxChars / 2));
  const taskText = [
    ...(taskContent.omitted ? ['_较早的后台结果已省略_'] : []),
    ...taskContent.visible,
  ].join('\n\n---\n\n');
  const transcript = latestWithin(entries, maxChars - taskText.length);
  const content = [
    ...(transcript.omitted ? ['_较早的通话内容已省略_'] : []),
    ...transcript.visible,
  ].join('\n\n---\n\n');
  const turns = records.filter(record => record.role === 'user' && record.purpose !== 'acknowledgement').length;
  const elements = [{ tag: 'markdown', element_id: 'voice-transcript', content }];
  elements.push({
    tag: 'collapsible_panel',
    element_id: 'voice-backend-results',
    expanded: false,
    header: {
      title: {
        tag: 'plain_text',
        content: taskContent.visible.length ? `后台结果（${taskContent.visible.length}）` : '后台结果',
      },
      width: 'fill',
      icon_position: 'right',
    },
    elements: [{
      tag: 'markdown',
      element_id: 'voice-backend-content',
      content: taskText || '暂无后台结果。',
    }],
  });

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      enable_forward: true,
      width_mode: 'fill',
      summary: { content: '语音通话记录' },
    },
    header: {
      title: { tag: 'plain_text', content: '语音通话记录' },
      subtitle: { tag: 'plain_text', content: `${turns} 轮对话` },
      template: 'blue',
    },
    body: {
      direction: 'vertical',
      elements,
    },
  };
}
