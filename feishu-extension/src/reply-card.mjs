import { splitText } from './core.mjs';

const summary = text => String(text)
  .replace(/```[\s\S]*?```/g, '代码片段')
  .replace(/!\[[^\]]*\]\([^)]*\)/g, '图片')
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/[*_`#>~|-]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 120);

export function replyCards(text, maxChars, title = '牛晓腾的分身') {
  const chunks = splitText(text, maxChars);
  return chunks.map((content, index) => ({
    schema: '2.0',
    config: {
      update_multi: true,
      enable_forward: true,
      width_mode: 'fill',
      summary: { content: summary(content) || '机器人回复' },
    },
    header: {
      title: { tag: 'plain_text', content: title },
      subtitle: {
        tag: 'plain_text',
        content: chunks.length > 1 ? `第 ${index + 1}/${chunks.length} 页` : '',
      },
      template: 'blue',
    },
    body: {
      direction: 'vertical',
      elements: [{ tag: 'markdown', content }],
    },
  }));
}
