import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createPreviewServer } from './workbench-preview.mjs';

const { chromium } = await import(process.env.WORKBENCH_PLAYWRIGHT_MODULE || 'playwright');
const output = new URL('../../outputs/workbench-ui/', import.meta.url);
await mkdir(output, { recursive: true });
const now = Date.now();
const report = `# 会议协作方案

让对话保持轻盈，让结果清晰可见。

## 建议采用的布局

**左侧对话，右侧产物。** 在会议中，一边讨论，一边查看完整结果。

| 区域 | 展示内容 | 阅读方式 |
| --- | --- | --- |
| 对话 | 用户提问、简短回复 | 连续阅读 |
| 产物 | 文档、代码、任务结果 | 独立预览 |
| 执行过程 | 任务状态与工具调用 | 按需展开 |

## 下一步行动

- [x] 分离对话与产物
- [x] 渲染 Markdown 内容
- [ ] 在真实会议中体验

> 更新结果时，保留当前阅读位置。

查看 [参考文档](https://example.com/guide)。

## 实现片段

\`\`\`js
const view = {
  conversation: "保持简洁",
  artifacts: "独立阅读"
};
\`\`\`

${Array.from({ length: 12 }, (_, i) => `### 补充说明 ${i + 1}\n\n会议中的完整结果集中在产物区，参与者可以自行阅读，当前对话保持简洁。`).join('\n\n')}
`;
const second = '# 行动清单\n\n**确认 3 项安排**，以下为本次任务的结果。\n\n1. 对话与产物分栏\n2. 工具细节按需展开\n3. 实时同步与移动端检查';
let view = {
  title: '让会议里的 Agent 更直观',
  sessionNumber: 3, current: true, updatedAt: now,
  records: [
    { key: 'u1', role: 'user', text: '帮我整理一下会议协作方案，产物和对话分开展示。', at: now - 90000 },
    { key: 'a1', role: 'assistant', text: '我会先整理布局，再把完整方案放到产物区。', at: now - 85000 },
    { key: 'u2', role: 'user', text: '对话尽量简洁，能直接阅读 Markdown 格式的内容。', at: now - 80000 },
    { key: 'a2', role: 'assistant', text: report, at: now - 70000 },
    { key: 'ack', role: 'assistant', purpose: 'acknowledgement', text: 'ACK_SHOULD_BE_HIDDEN', at: now - 50000 },
    { key: 'a3', role: 'assistant', text: '已经整理好。你可以在右侧查看方案，也可以切换到 **执行过程** 了解进度。', at: now - 10000 },
    { key: 'internal', role: 'assistant', text: '<system-reminder>INTERNAL_SHOULD_BE_HIDDEN</system-reminder>', at: now },
  ],
  tasks: [
    { id: 't1', text: '整理会议协作方案', status: 'completed', result: report, tools: ['读取参考资料', '整理方案'], createdAt: now - 85000, finishedAt: now - 70000 },
    { id: 't2', text: '生成行动清单', status: 'completed', result: second, tools: ['汇总行动项'], createdAt: now - 50000, finishedAt: now - 40000 },
    { id: 't3', text: '核对会议展示效果', status: 'running', tools: ['检查布局'], createdAt: now - 20000 },
  ],
};
const server = await createPreviewServer({
  api: (req, res) => {
    res.writeHead(req.headers.authorization === 'Bearer ui-fixture' ? 200 : 401, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(view));
  },
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const address = `http://127.0.0.1:${server.address().port}/feishu/workbench#token=ui-fixture`;
const browser = await chromium.launch({
  headless: true,
  ...(process.env.WORKBENCH_CHROMIUM ? { executablePath: process.env.WORKBENCH_CHROMIUM } : {}),
});
const checks = [];
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(address);
  await page.getByText('实时同步', { exact: true }).waitFor();
  assert.equal(await page.locator('#artifact-count').innerText(), '2');
  assert.equal(await page.locator('.message').count(), 5);
  assert.equal(await page.locator('#timeline strong').filter({ hasText: '执行过程' }).count(), 1);
  assert.equal(await page.locator('#task-list details[open]').count(), 0);
  assert.equal(await page.locator('#timeline').innerText().then(t => t.includes('INTERNAL_SHOULD') || t.includes('ACK_SHOULD')), false);
  checks.push('Markdown inline formatting; hidden internal/ack records; task result deduplication');
  await page.locator('.artifact-choice').filter({ hasText: '会议协作方案' }).click();
  await page.locator('#artifact-content h1').filter({ hasText: '会议协作方案' }).waitFor();
  assert.equal(await page.locator('#artifact-content table').count(), 1);
  assert.equal(await page.locator('#artifact-content pre code').count(), 1);
  assert.equal(await page.locator('#artifact-content input:disabled').count(), 3);
  assert.equal(await page.locator('#artifact-content a').getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await page.locator('#artifact-content').innerText().then(t => t.includes('```') || t.includes('**左侧')), false);
  await page.screenshot({ path: new URL('desktop.png', output).pathname, fullPage: true });
  checks.push('Desktop split layout; heading, table, code, checkbox and link rendering');
  await page.locator('#artifact-scroll').hover();
  await page.mouse.wheel(0, 450);
  await page.waitForFunction(() => document.querySelector('#artifact-scroll').scrollTop > 100);
  const scrollBefore = await page.locator('#artifact-scroll').evaluate(el => el.scrollTop);
  view = { ...view, updatedAt: now + 1000, tasks: [...view.tasks, {
    id: 't4', text: '新的结果', status: 'completed', result: '# 新的结果\n\n后续结果不打断正在阅读的产物。', createdAt: now, finishedAt: now + 1000,
  }] };
  await page.waitForFunction(() => document.querySelector('#artifact-count').textContent === '3');
  assert.equal(await page.locator('#artifact-content h1').innerText(), '会议协作方案');
  assert.equal(await page.locator('#artifact-scroll').evaluate(el => el.scrollTop), scrollBefore);
  checks.push('Live update preserves selected artifact and reading position');
  await page.getByRole('tab', { name: /执行过程/ }).click();
  const task = page.locator('details').filter({ has: page.locator('summary', { hasText: '核对会议展示效果' }) });
  await task.locator('summary').click();
  view.tasks = view.tasks.map(t => t.id === 't3' ? { ...t, tools: ['检查布局', '核对刷新'] } : t);
  await page.getByText('核对刷新', { exact: true }).waitFor();
  assert.equal(await task.getAttribute('open'), '');
  checks.push('Task details expand on demand and stay open across tool updates');
  await page.getByRole('tab', { name: /产物/ }).click();
  await page.getByRole('button', { name: '展开产物阅读区' }).click();
  assert.equal(await page.locator('.conversation').isVisible(), false);
  await page.getByRole('button', { name: '恢复双栏布局' }).click();
  assert.equal(await page.locator('.conversation').isVisible(), true);
  await page.locator('#pane-divider').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.locator('#pane-divider').getAttribute('aria-valuenow'), '40');
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载', exact: true }).click();
  assert.equal((await downloadPromise).suggestedFilename(), '会议协作方案.md');
  checks.push('Focus mode, keyboard pane resize and Markdown download');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '对话', exact: true }).click();
  assert.equal(await page.locator('.conversation').isVisible(), true);
  assert.equal(await page.locator('.workspace').isVisible(), false);
  await page.screenshot({ path: new URL('mobile-chat.png', output).pathname, fullPage: true });
  await page.getByRole('button', { name: /产物与进度/ }).click();
  assert.equal(await page.locator('.workspace').isVisible(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: new URL('mobile-artifact.png', output).pathname, fullPage: true });
  checks.push('Mobile pane switching and no page-level horizontal overflow');
  const hostile = '<script>window.__workbenchInjected=1</script>\n\n[危险链接](javascript:alert(1))\n\n<img src=x onerror="window.__workbenchInjected=1">\n\n**安全内容**';
  view = { ...view, records: [...view.records, { key: 'hostile', role: 'assistant', text: hostile, at: now + 2000 }] };
  await page.getByRole('button', { name: '对话', exact: true }).click();
  await page.getByText('安全内容', { exact: true }).waitFor();
  assert.equal(await page.locator('#timeline script, #timeline img, #timeline [onclick], #timeline a[href^="javascript:"]').count(), 0);
  assert.equal(await page.evaluate(() => window.__workbenchInjected), undefined);
  checks.push('Untrusted HTML and unsafe link protocols cannot execute');
  assert.deepEqual(errors, []);
  await page.goto(address.replace('ui-fixture', 'invalid'));
  await page.locator('#fatal').waitFor({ state: 'visible' });
  checks.push('Expired or invalid token shows an actionable error');
  await writeFile(new URL('verification.json', output), JSON.stringify({ status: 'passed', checks, consoleErrors: errors }, null, 2));
  console.log(JSON.stringify({ status: 'passed', checks, screenshots: output.pathname }, null, 2));
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
