const cleanLine = value => String(value ?? '')
  .replace(/^[\s#>*+-]+/, '')
  .replace(/\s+/g, ' ')
  .trim();

export function artifactTaskTitle(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const delegated = text.match(/语音助手委派任务：([\s\S]*)$/);
  const source = delegated?.[1]?.trim() || text;
  return cleanLine(source.split(/\r?\n/).find(line => cleanLine(line)) ?? '');
}

export function compactArtifactTitle(value, maxLength = 10) {
  const characters = Array.from(String(value ?? '').trim());
  if (characters.length <= maxLength) return characters.join('');
  return `${characters.slice(0, Math.max(0, maxLength - 1)).join('')}…`;
}

export function semanticArtifactTitle(task, content = '') {
  const prompt = artifactTaskTitle(task);
  const source = `${prompt}\n${content}`;
  const intent = ['对话产物', '任务结果'].includes(prompt) ? source : prompt;
  if (/执行进度和状态|所有任务.{0,8}(进度|状态)/.test(prompt)) return '任务状态汇总';
  if (/待确认|待决策|待解决/.test(intent)) {
    return /全部|汇总/.test(prompt) ? '待确认事项汇总' : '待确认事项清单';
  }
  if (/输出字段|出参字段|字段.{0,8}(含义|清单)/i.test(intent)) {
    return /进度和结果|查看之前|任务状态/.test(prompt) ? '字段任务结果' : '接口字段说明';
  }
  if (/任务进度|执行进度/.test(prompt)) return '任务进度';
  if (/农历|节气/.test(intent)) return '农历节气查询';
  if (/PRD/i.test(prompt)) {
    return /GetSeriesInfo|短剧质量分/i.test(prompt) ? '短剧质量分PRD' : '接口接入PRD';
  }
  if (/权限问题.{0,8}(闭环|解决)/.test(intent)) return '权限问题闭环';
  const output = content.match(/(?:^|[`\s])(?:out\/)?([^/`\n]{2,40})\.(?:md|txt|json|csv)(?:`|\s|$)/i)?.[1];
  if (output) return output.replace(/[_-]+/g, ' ').trim();
  return prompt || '任务结果';
}
