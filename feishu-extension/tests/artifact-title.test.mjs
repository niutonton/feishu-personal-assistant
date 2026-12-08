import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  artifactTaskTitle,
  compactArtifactTitle,
  semanticArtifactTitle,
} from '../public/artifact-title.mjs';

test('artifact title uses the actual delegated meeting task instead of shared context', () => {
  const text = `会议当前正在共享以下飞书 PRD/文档，请先按 URL 读取正文，再处理用户请求。不要只根据标题推断。
- 风控 PRD：https://example.com/docx/abc

语音助手委派任务：核对 SeriesInfo 第 31 个字段的 IDL 类型`;
  assert.equal(artifactTaskTitle(text), '核对 SeriesInfo 第 31 个字段的 IDL 类型');
});

test('artifact title keeps ordinary task prompts useful', () => {
  assert.equal(artifactTaskTitle('整理测试用例并输出 Markdown'), '整理测试用例并输出 Markdown');
});

test('compact artifact titles never exceed ten Unicode characters', () => {
  assert.equal(compactArtifactTitle('核对SeriesInfo第31个字段'), '核对SeriesI…');
  assert.equal(Array.from(compactArtifactTitle('核对SeriesInfo第31个字段')).length, 10);
  assert.equal(compactArtifactTitle('短标题'), '短标题');
});

test('semantic artifact titles rename historical meeting tasks', () => {
  assert.equal(semanticArtifactTitle(
    '语音助手委派任务：查询getServiceInfo接口的所有输出字段，以及每个字段的具体含义',
    '整理在 `out/GetSeriesInfo_出参字段说明.md`。',
  ), '接口字段说明');
  assert.equal(semanticArtifactTitle(
    '语音助手委派任务：查看之前提交的输出字段任务的执行进度和结果',
    '任务状态已完成，包含出参字段清单。',
  ), '字段任务结果');
  assert.equal(semanticArtifactTitle(
    '语音助手委派任务：结合之前记录，查询所有任务的执行进度和状态',
  ), '任务状态汇总');
  assert.equal(semanticArtifactTitle(
    '语音助手委派任务：列出当前全部待确认、待决策、待解决的事项',
  ), '待确认事项汇总');
});
