import { describe, expect, it } from 'vitest';
import type { MentionOptions } from '../../../api/mentions';
import {
  activeTrigger,
  expandFolder,
  FLAT_LIMIT,
  groupCandidates,
  sections,
  withoutTrigger,
} from './candidates';

const OPTIONS: MentionOptions = {
  plugins: [],
  bases: [
    {
      id: 'b.kb1',
      name: '报销制度',
      description: '差旅与报销',
      source: '扩展知识库',
      path: ['财务', '报销'],
      tags: ['简报'],
      pinnable: true,
    },
    {
      id: 'b.kb2',
      name: '预算库',
      description: '',
      source: '扩展知识库',
      path: ['财务'],
      tags: [],
      pinnable: true,
    },
    {
      id: 'k.ds1',
      name: '外部制度',
      description: '',
      source: 'KnowFlow',
      path: [],
      tags: ['不给'],
      pinnable: false,
    },
  ],
  services: [
    { name: 'context7', title: 'Context7', tools: 2, status: 'ready' },
    { name: 'gitlab', title: 'GitLab', tools: 8, status: 'connected' },
  ],
  skills: [{ name: 'weekly-report', description: '写周报' }],
  extensions: [],
};

describe('光标前的 @', () => {
  it.each([
    ['@', 1, { start: 0, query: '' }],
    ['问 @报销', 5, { start: 2, query: '报销' }],
    ['a@b.com', 7, null],
    ['@报 销', 4, null],
    ['@报销 后面', 2, { start: 0, query: '报' }],
    // 官方 @file 语法：带空格的路径加引号，引号没合上时查找词是引号后面那段
    ['看 @"资料 2026/', 13, { start: 2, query: '资料 2026/' }],
    ['@"资料 2026/合同.pdf" 后面', 20, null],
  ])('%s（光标 %i）', (value, caret, expected) => expect(activeTrigger(value, caret)).toEqual(expected));

  it('选中后去掉打出来的 @查找词，后面的字留着', () => {
    expect(withoutTrigger('问 @报销 标准', { start: 2, query: '报销' }, 5)).toBe('问  标准');
  });
});

describe('候选', () => {
  it('知识库组先列目录（每一级都能选，带下面的知识库），再列知识库（小字写目录与简介）', () => {
    const items = groupCandidates('bases', OPTIONS, []);
    expect(items.map((c) => [c.mention.type, c.mention.name, c.detail])).toEqual([
      ['folder', '财务', '目录 · 2 个知识库'],
      ['folder', '财务/报销', '目录 · 1 个知识库'],
      ['knowledge_base', '报销制度', '财务/报销 · 差旅与报销'],
      ['knowledge_base', '预算库', '财务'],
      ['knowledge_base', '外部制度', ''],
    ]);
    expect(items[0]?.mention.bases).toEqual(['b.kb1', 'b.kb2']);
  });

  it('标签只给能点名的知识库，带所在知识库', () => {
    expect(groupCandidates('tags', OPTIONS, []).map((c) => c.mention)).toEqual([
      { type: 'tag', id: '简报', name: '简报', base: 'b.kb1', baseName: '报销制度' },
    ]);
  });

  it('MCP 组：id 是服务标识（工具名前缀那段），名字是服务名称，小字写工具数与状态', () => {
    expect(groupCandidates('services', OPTIONS, []).map((c) => [c.mention, c.detail])).toEqual([
      [{ type: 'mcp', id: 'context7', name: 'Context7' }, '2 个工具 · 可以直接用'],
      [{ type: 'mcp', id: 'gitlab', name: 'GitLab' }, '8 个工具 · 已连接'],
    ]);
    expect(sections(OPTIONS, [], 'git', null).map((s) => s.group)).toEqual(['services']);
  });

  it('技能组：id 是内部名（宿主按它加载），胶囊写给人看的名字；没有标题的写内部名；按看到的名字搜得到', () => {
    const options = {
      ...OPTIONS,
      skills: [
        { name: 'sop-6933caea', description: '按步骤处理报销单', kindLabel: 'SOP', title: '报销审核' },
        { name: 'weekly-report', description: '写周报' },
      ],
    };
    expect(groupCandidates('skills', options, []).map((c) => c.mention)).toEqual([
      { type: 'skill', id: 'sop-6933caea', name: '报销审核' },
      { type: 'skill', id: 'weekly-report', name: 'weekly-report' },
    ]);
    expect(sections(options, [], '审核', 'skills')[0]?.items.map((c) => c.mention.id)).toEqual([
      'sop-6933caea',
    ]);
  });

  it('直接输入时跨组查，每组露前几项；进了组就是这一组的全部；文件用服务端搜到的，不再筛', () => {
    const many: MentionOptions = {
      ...OPTIONS,
      skills: Array.from({ length: 8 }, (_, i) => ({ name: `report-${i}`, description: '' })),
    };
    const docs = [{ id: 'kb1/d1', title: '差旅办法', base: 'b.kb1', baseName: '报销制度' }];
    const flat = sections(many, docs, 'report', null);
    expect(flat.map((s) => [s.group, s.items.length, s.total])).toEqual([
      ['documents', 1, 1],
      ['skills', FLAT_LIMIT, 8],
    ]);
    expect(sections(many, docs, 'report', 'skills')[0]?.items).toHaveLength(8);
    // 标签按所在知识库的名字也能查到
    expect(sections(OPTIONS, [], '报销', null).map((s) => s.group)).toEqual(['bases', 'tags']);
  });

  it('扩展登记的类型各一组，排在「在哪里找」那几组后面、MCP 与技能前面；选了是带类型的扩展 @', () => {
    const withSources: MentionOptions = {
      ...OPTIONS,
      extensions: [
        {
          kind: 'data_source',
          label: '数据源',
          effect: '问数只查这个数据源',
          answerMode: 'analytics',
          items: [{ id: 'p1', name: '报销流水库', description: '第 3 版' }],
        },
      ],
    };
    expect(groupCandidates('ext:data_source', withSources, []).map((c) => [c.mention, c.detail])).toEqual([
      [{ type: 'extension', kind: 'data_source', label: '数据源', id: 'p1', name: '报销流水库' }, '第 3 版'],
    ]);
    expect(sections(withSources, [], '报销', null).map((s) => s.group)).toEqual([
      'bases',
      'tags',
      'ext:data_source',
    ]);
    expect(groupCandidates('ext:gone', withSources, [])).toEqual([]);
  });

  it('重新回答时按路径把目录重新展开成下面的知识库', () => {
    expect(expandFolder('财务', OPTIONS.bases)).toEqual(['b.kb1', 'b.kb2']);
    expect(expandFolder('财务/报销', OPTIONS.bases)).toEqual(['b.kb1']);
    expect(expandFolder('人事', OPTIONS.bases)).toEqual([]);
  });
});
