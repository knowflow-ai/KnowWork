import { describe, expect, it } from 'vitest';
import { register } from '../../../slots/registry';
import { stepLabel, stepTarget } from './stepLabels';
import type { StepView } from './types';

const step = (name: string, args: unknown): StepView => ({
  callId: 'c1',
  kind: 'tool',
  name,
  arguments: JSON.stringify(args),
  status: 'done',
});

describe('官方工具的步骤说明', () => {
  it('bash 用它必带的一句说明，不显示命令本身', () => {
    const s = step('bash', { description: '生成季度报告', command: 'python3 make_report.py' });
    expect(stepLabel(s)).toBe('运行命令');
    expect(stepTarget(s)).toBe('生成季度报告');
  });

  it('文件工具显示路径，去掉内部的会话工作目录', () => {
    expect(stepTarget(step('read', { file_path: '/sessions/conv_1/data/表.xlsx' }))).toBe('data/表.xlsx');
    expect(stepTarget(step('edit', { file_path: 'notes.md', old_string: 'a', new_string: 'b' }))).toBe(
      'notes.md',
    );
    expect(stepLabel(step('edit', {}))).toBe('修改文件');
  });

  it('present 显示交付的文件名', () => {
    const s = step('present', { files: [{ path: '/sessions/conv_1/out/报告.docx' }, { path: '明细.xlsx' }] });
    expect(stepLabel(s)).toBe('交付文件');
    expect(stepTarget(s)).toBe('报告.docx、明细.xlsx');
  });

  it('展示结果（查询结果和模型直接交的数据都走它）', () => {
    expect(stepLabel(step('show_result', { query_ids: ['anql_1'] }))).toBe('展示结果');
  });

  it('网页搜索显示搜的词，网页获取显示网址', () => {
    const search = step('web_search', { queries: ['秋季发布会', '发布会 时间'] });
    expect(stepLabel(search)).toBe('网页搜索');
    expect(stepTarget(search)).toBe('秋季发布会、发布会 时间');
    const fetched = step('web_fetch', { url: 'https://example.com/news' });
    expect(stepLabel(fetched)).toBe('网页获取');
    expect(stepTarget(fetched)).toBe('https://example.com/news');
  });

  it('查以前的对话显示搜什么、从第几轮读，不露出内部编号', () => {
    expect(stepTarget(step('conversation_search', { query: '合同', since: '2026-12-01' }))).toBe(
      '合同 2026-12-01 至 今天',
    );
    expect(stepTarget(step('conversation_search', { until: '2026-12-09' }))).toBe('至 2026-12-09');
    expect(stepTarget(step('conversation_search', {}))).toBe('最近的对话');
    const read = step('conversation_read', { conversation_id: 'c_1', turn: 3 });
    expect(stepLabel(read)).toBe('阅读以前的对话');
    expect(stepTarget(read)).toBe('从第 3 轮起');
  });

  it('记下知识库缺口显示缺什么', () => {
    const s = step('knowledge_gap', { missing: '会员续费的退款规则' });
    expect(stepLabel(s)).toBe('记下知识库缺口');
    expect(stepTarget(s)).toBe('会员续费的退款规则');
  });
});

describe('外部工具的步骤说明', () => {
  it('MCP 工具显示成「服务名 · 工具名」，其余不认识的照原名', () => {
    expect(stepLabel(step('mcp__github__create_issue', { title: 'x' }))).toBe('github · create_issue');
    expect(stepLabel(step('mcp__ent_gitlab__search', {}))).toBe('gitlab · search');
    expect(stepLabel(step('custom_tool', {}))).toBe('custom_tool');
  });
});

describe('扩展提供的工具', () => {
  it('按扩展在插槽里登记的名字与目标参数显示，没登记的照原名', () => {
    register('chat.tools', { name: 'memory_note', label: '记住', target: 'content' });
    const s = step('memory_note', { action: 'add', content: '回答用表格' });
    expect(stepLabel(s)).toBe('记住');
    expect(stepTarget(s)).toBe('回答用表格');
    expect(stepLabel(step('other_tool', {}))).toBe('other_tool');
  });
});
