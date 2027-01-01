import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent, { pickOption } from '../../../test/user';
import { jsonResponse, renderWithApp, routeFetch } from '../../../test/render';
import { Composer, type InputLimits } from '../components/Composer';
import type { FileReference } from '../sources';
import { BUILT_IN_ANSWER_MODES, type ConversationCommand } from '../../../api/conversations';
import { currentAnswerMode, useAnswerMode } from '../../../stores/answerMode';
import type { Mention } from '../../../api/mentions';
import { EmbedModeContext, VISITOR } from '../../embed/embedMode';
import { activeTrigger } from './candidates';
import { MentionMenu } from './MentionMenu';
import { useMentionMenu } from './useMentionMenu';

afterEach(() => vi.unstubAllGlobals());

const OPTIONS = {
  bases: [
    {
      id: 'builtin.kb1',
      name: '报销制度',
      description: '差旅与报销',
      source: '扩展知识库',
      path: ['财务'],
      tags: ['简报'],
      pinnable: true,
    },
  ],
  services: [{ name: 'context7', title: 'Context7', tools: 2, status: 'ready' }],
  skills: [{ name: 'weekly-report', description: '写周报' }],
};

function setup(
  onSend = vi.fn(async () => undefined),
  limits?: InputLimits,
  fileReferences?: (query: string) => Promise<readonly FileReference[]>,
) {
  const api = routeFetch({
    'GET /api/workspaces/default/conversations/mention-options': jsonResponse(OPTIONS),
    'GET /api/workspaces/default/conversations/mention-options/documents': jsonResponse({
      documents: [{ id: 'kb1/d1', title: '差旅办法', base: 'builtin.kb1', base_name: '报销制度' }],
    }),
    // 输入框一选文件就传上去暂存
    'POST /api/workspaces/default/attachments': jsonResponse({
      items: [{ id: 'att_1', filename: '合同.docx', size: 6, status: 'staged' }],
      failures: [],
    }),
  });
  renderWithApp(<Composer running={false} onSend={onSend} limits={limits} fileReferences={fileReferences} />);
  return { api, onSend, input: screen.getByRole('textbox', { name: '消息' }) };
}

const menu = () => screen.getByRole('listbox', { name: '@ 点名' });
const chips = () => screen.getByRole('list', { name: '这一问 @ 点名的内容' });

describe('输入框 @', () => {
  it('打 @ 先列各个分组，各写选了会怎样；进组选一项变成写明类型的小标签，打出来的 @ 去掉', async () => {
    const { input } = setup();
    await userEvent.type(input, '标准是什么 @');
    await waitFor(() => expect(within(menu()).getByText('只在选中的知识库或目录里找')).toBeInTheDocument());
    for (const effect of ['只在选中的文件里找', '只在带这个标签的文件里找', '这一轮优先用选中服务的工具']) {
      expect(within(menu()).getByText(effect)).toBeInTheDocument();
    }
    expect(within(menu()).queryByText('按这个技能的做法来完成')).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter' });
    await userEvent.click(within(menu()).getByRole('option', { name: '知识库 报销制度' }));
    expect(input).toHaveValue('标准是什么 ');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(within(chips()).getByText('知识库')).toBeInTheDocument();
    expect(within(chips()).getByText('报销制度')).toBeInTheDocument();
  });

  it('接着打字跨组查，文件按名字去服务端找；发出去带上 @，小标签留着，可以去掉', async () => {
    const { input, onSend, api } = setup();
    await userEvent.type(input, '@差旅');
    const file = await screen.findByRole('option', { name: '文件 差旅办法' });
    expect(within(menu()).getByText('文件 · 只在选中的文件里找')).toBeInTheDocument();
    expect(
      api.calls.some((c) => c.path === '/api/workspaces/default/conversations/mention-options/documents'),
    ).toBe(true);
    await userEvent.click(file);
    await userEvent.type(input, '报销要多久');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(onSend).toHaveBeenCalledWith(
      '报销要多久',
      'followup',
      [],
      [{ type: 'document', id: 'kb1/d1', name: '差旅办法', base: 'builtin.kb1', baseName: '报销制度' }],
    );
    expect(within(chips()).getByText('差旅办法')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '去掉文件「差旅办法」' }));
    expect(screen.queryByRole('list', { name: '这一问 @ 点名的内容' })).toBeNull();
  });

  it('键盘：↑↓ 选、回车确定、→ 进分组、← 退回、Esc 先退出分组再关；@ 按钮在光标处补一个 @', async () => {
    const { input } = setup();
    await userEvent.click(screen.getByRole('button', { name: '@ 点名' }));
    expect(input).toHaveValue('@');
    await waitFor(() => expect(within(menu()).getByRole('option', { name: /MCP/ })).toBeInTheDocument());
    // 分组依次是知识库、文件、标签、MCP（技能在 / 里）：往下三次到 MCP
    for (let i = 0; i < 3; i += 1) fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await within(menu()).findByRole('option', { name: 'MCP Context7' })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    expect(within(menu()).getByText('只在选中的知识库或目录里找')).toBeInTheDocument();
    expect(within(menu()).getByRole('option', { selected: true })).toHaveTextContent('MCP');
    for (let i = 0; i < 3; i += 1) fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(await within(menu()).findByRole('option', { name: /知识库 报销制度/ })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(within(menu()).getByText('只在选中的知识库或目录里找')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(input).toHaveValue('@');
  });

  it('@ MCP 服务：小标签写明类型，发出去带服务标识；快速问答不列这一组、也不发', async () => {
    const { input, onSend } = setup();
    await userEvent.type(input, '@context');
    await userEvent.click(await screen.findByRole('option', { name: 'MCP Context7' }));
    expect(within(chips()).getByText('MCP')).toBeInTheDocument();
    await userEvent.type(input, 'React 19 的 useActionState 怎么用');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        'React 19 的 useActionState 怎么用',
        'followup',
        [],
        [{ type: 'mcp', id: 'context7', name: 'Context7' }],
      ),
    );
    act(() => useAnswerMode.getState().setMode('quick'));
    await userEvent.type(input, '@');
    await waitFor(() => expect(within(menu()).getByRole('option', { name: /知识库/ })).toBeInTheDocument());
    expect(within(menu()).queryByRole('option', { name: /MCP/ })).toBeNull();
  });

  it('邮箱里的 @ 不弹菜单', async () => {
    const { input } = setup();
    await userEvent.type(input, 'a@b.com');
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});

describe('文件组', () => {
  it('进了「文件」组先列最近更新的文件，接着打字按名字查找', async () => {
    const { input, api } = setup();
    await userEvent.type(input, '@');
    await waitFor(() => expect(within(menu()).getByText('只在选中的文件里找')).toBeInTheDocument());
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(await within(menu()).findByRole('option', { name: '文件 差旅办法' })).toBeInTheDocument();
    expect(within(menu()).getByText('这里是最近更新的文件，接着打字按名字查找')).toBeInTheDocument();
    expect(
      api.calls.some(
        (c) =>
          c.path === '/api/workspaces/default/conversations/mention-options/documents' && !c.query.has('q'),
      ),
    ).toBe(true);
  });
});

describe('回答方式', () => {
  beforeEach(() => useAnswerMode.setState({ mode: 'agent' }));

  const modeSelect = () => screen.getByRole('group', { name: '回答方式' });
  const pick = (mode: RegExp) => pickOption(document.body, '回答方式', mode);

  it('回答方式在输入框底行常驻显示（照 ChatGPT 的工具位）：默认智能体；选快速问答后占位文字换成查知识库，选择记住', async () => {
    const { input } = setup();
    expect(within(modeSelect()).getByRole('button')).toHaveTextContent('智能体');
    expect(input).toHaveAttribute('placeholder', '有问题，尽管问');
    expect(input.closest('.kw-composer-box')?.querySelector('.kw-composer-bar')).toContainElement(
      modeSelect(),
    );
    // 每项的说明有自己的样式（小一号、灰一档），不和模式名一个样
    await userEvent.click(within(modeSelect()).getByRole('button'));
    const quickOption = await screen.findByRole('option', { name: /快速问答/ });
    expect(within(quickOption).getByText('只查知识库，回答更快')).toHaveClass('kw-answer-mode-description');
    await userEvent.click(quickOption);
    expect(currentAnswerMode()).toBe('quick');
    expect(within(modeSelect()).getByRole('button')).toHaveTextContent('快速问答');
    expect(input).toHaveAttribute('placeholder', '在知识库里查…');

    await pick(/智能体/);
    expect(currentAnswerMode()).toBe('agent');
  });

  it('快速问答：/ 里不列技能，选过的技能不显示也不发；切回智能体技能还在', async () => {
    const { input, onSend } = setup();
    await userEvent.type(input, '/weekly');
    await userEvent.click(await screen.findByRole('option', { name: '技能 weekly-report' }));
    expect(within(chips()).getByText('weekly-report')).toBeInTheDocument();

    act(() => useAnswerMode.getState().setMode('quick'));
    expect(screen.queryByRole('list', { name: '这一问 @ 点名的内容' })).toBeNull();
    await userEvent.type(input, '/');
    expect(screen.queryByRole('listbox')).toBeNull();
    await userEvent.clear(input);
    await userEvent.clear(input);
    await userEvent.type(input, '报销标准');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('报销标准', 'followup', [], []));

    await pick(/智能体/);
    expect(within(chips()).getByText('weekly-report')).toBeInTheDocument();
  });

  it('快速问答不带附件：「+」添加文件不可用；切过去之前选好的文件发送时提示，不发出去', async () => {
    const { input, onSend } = setup();
    expect(screen.getByRole('button', { name: '添加文件' })).toBeEnabled();
    fireEvent.change(screen.getByLabelText('选择文件'), {
      target: { files: [new File(['正文'], '合同.docx')] },
    });
    act(() => useAnswerMode.getState().setMode('quick'));
    expect(screen.getByRole('button', { name: '添加文件' })).toBeDisabled();
    await userEvent.type(input, '看看合同');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('快速问答不能带附件，去掉附件或切换到智能体再发')).toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue('看看合同');
  });

  it('扩展登记的类型（数据源）是单独一组；选了在别的回答方式里会提示切过去，切了提示就没了；发出去带类型', async () => {
    const onSend = vi.fn(async () => undefined);
    routeFetch({
      'GET /api/workspaces/default/conversations/mention-options': jsonResponse({
        ...OPTIONS,
        extensions: [
          {
            kind: 'data_source',
            label: '数据源',
            effect: '问数只查这个数据源',
            answer_mode: 'analytics',
            items: [{ id: 'p1', name: '销售库', description: '第 3 版' }],
          },
        ],
      }),
    });
    act(() =>
      useAnswerMode.setState({
        mode: 'agent',
        options: [
          { id: 'agent', label: '智能体', description: '' },
          { id: 'analytics', label: '问数', description: '' },
        ],
      }),
    );
    renderWithApp(<Composer running={false} onSend={onSend} />);
    const input = screen.getByRole('textbox', { name: '消息' });
    await userEvent.type(input, '@销售');
    await userEvent.click(await screen.findByRole('option', { name: '数据源 销售库' }));
    expect(within(chips()).getByText('数据源')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('@ 了数据源，切换到「问数」回答会更准');
    await userEvent.click(screen.getByRole('button', { name: '切换' }));
    expect(currentAnswerMode()).toBe('analytics');
    expect(screen.queryByText(/回答会更准/)).toBeNull();
    await userEvent.type(input, '上月销售额');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        '上月销售额',
        'followup',
        [],
        [{ type: 'extension', kind: 'data_source', label: '数据源', id: 'p1', name: '销售库' }],
      ),
    );
    act(() => useAnswerMode.setState({ mode: 'agent', options: BUILT_IN_ANSWER_MODES }));
  });
});

describe('@ 工作文件夹里的文件（本机对话，照官方 @file）', () => {
  const FILES: readonly FileReference[] = [
    { path: '资料 2026', kind: 'directory', insert: '@"资料 2026/' },
    { path: 'brief.docx', kind: 'file', insert: '@brief.docx' },
  ];
  const INSIDE: readonly FileReference[] = [
    { path: '资料 2026/合同.pdf', kind: 'file', insert: '@"资料 2026/合同.pdf"' },
  ];

  it('进「工作文件夹」列出文件；选文件写进 @路径 并结束，选文件夹接着往下列，都不变成小标签', async () => {
    const list = vi.fn(async (query: string) => (query.startsWith('资料 2026/') ? INSIDE : FILES));
    const { input } = setup(undefined, undefined, list);
    await userEvent.type(input, '看看 @');
    await userEvent.click(within(menu()).getByRole('option', { name: /工作文件夹/ }));
    await userEvent.click(await within(menu()).findByRole('option', { name: '文件 brief.docx' }));
    expect(input).toHaveValue('看看 @brief.docx ');
    expect(screen.queryByRole('list', { name: '这一问 @ 点名的内容' })).not.toBeInTheDocument();

    // 输入框在下一帧把光标放到插入的文字后面（浏览器里早就过了这一帧），等它一下再接着打字
    await act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));
    await userEvent.type(input, '和 @');
    await userEvent.click(within(menu()).getByRole('option', { name: /工作文件夹/ }));
    await userEvent.click(await within(menu()).findByRole('option', { name: '文件夹 资料 2026' }));
    expect(input).toHaveValue('看看 @brief.docx 和 @"资料 2026/');
    await userEvent.click(await within(menu()).findByRole('option', { name: '文件 资料 2026/合同.pdf' }));
    expect(input).toHaveValue('看看 @brief.docx 和 @"资料 2026/合同.pdf" ');
    expect(list).toHaveBeenCalledWith('资料 2026/');
  });

  it('没给工作文件夹（云端对话）时菜单里没有这一组', async () => {
    const { input } = setup();
    await userEvent.type(input, '@');
    expect(within(menu()).queryByRole('option', { name: /工作文件夹/ })).not.toBeInTheDocument();
  });
});

const slashMenu = () => screen.getByRole('listbox', { name: '/ 技能与命令' });

describe('输入框 /', () => {
  const GOAL = {
    name: 'goal',
    description: 'Set or view the goal for a long-running task',
    hint: '[<objective>|clear|edit <objective>|pause|resume]',
    definitionId: '@deepseek-ai/dsh-command-goal',
  };

  function setupWithCommands(listed: readonly ConversationCommand[] = [GOAL]) {
    const onSend = vi.fn(async () => undefined);
    const run = vi.fn(async () => undefined);
    const list = vi.fn(async () => listed);
    routeFetch({
      'GET /api/workspaces/default/conversations/mention-options': jsonResponse(OPTIONS),
      'GET /api/workspaces/default/me/plugins': jsonResponse({
        plugins: [
          {
            key: 'goal',
            name: '长任务目标',
            description: '',
            source: 'builtin',
            enabled: true,
            locked: false,
          },
          {
            key: 'plan',
            name: '规划模式',
            description: '',
            source: 'builtin',
            enabled: false,
            locked: false,
          },
        ],
      }),
    });
    renderWithApp(<Composer running={false} onSend={onSend} commands={{ key: 'c1', list, run }} />);
    return { onSend, run, list, input: screen.getByRole('textbox', { name: '消息' }) };
  }

  it('开头打 / 列技能和命令；@ 里不再有技能，打技能名时提示到 / 里找', async () => {
    const { input, list } = setupWithCommands();
    expect(list).not.toHaveBeenCalled();
    await userEvent.type(input, '/');
    expect(
      await within(slashMenu()).findByRole('option', { name: '技能 weekly-report' }),
    ).toBeInTheDocument();
    // 官方内置命令照官方命令菜单显示：中文标题、命令名、官方的中文说明
    expect(await within(slashMenu()).findByRole('option', { name: '命令 /goal' })).toHaveTextContent(
      /目标\s*\/goal\s*设置或查看长期任务目标/,
    );
    expect(list).toHaveBeenCalledTimes(1);
    // 管理员设为可选、自己还没打开的插件：提示去插件页打开
    expect(await within(slashMenu()).findByText(/市场里的插件「规划模式」你还没装/)).toBeInTheDocument();
    expect(within(slashMenu()).getByRole('link', { name: '插件页' })).toHaveAttribute('href', '/plugins');
    await userEvent.clear(input);
    await userEvent.type(input, '看看 /');
    expect(screen.queryByRole('listbox', { name: '/ 技能与命令' })).toBeNull();
    await userEvent.clear(input);
    await userEvent.type(input, '@weekly');
    expect(await screen.findByText('技能改到 / 里了：在输入框开头打 / 选技能')).toBeInTheDocument();
  });

  it('上下键移动高亮时，高亮的那一行滚进可见区', async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    try {
      const { input } = setupWithCommands();
      await userEvent.type(input, '/');
      await within(slashMenu()).findByRole('option', { name: '命令 /goal' });
      scrolled.mockClear();
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      await waitFor(() => expect(scrolled).toHaveBeenCalledWith({ block: 'nearest' }));
      expect(scrolled.mock.contexts.at(-1)).toBe(
        within(slashMenu()).getByRole('option', { name: '命令 /goal' }),
      );
      // 往上：回到技能那一行，它也滚进可见区
      scrolled.mockClear();
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      await waitFor(() =>
        expect(scrolled.mock.contexts.at(-1)).toBe(
          within(slashMenu()).getByRole('option', { name: '技能 weekly-report' }),
        ),
      );
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('按键让列表滚到鼠标底下时不改高亮；鼠标真的动了才跟着鼠标', async () => {
    const { input } = setupWithCommands();
    await userEvent.type(input, '/');
    const skill = await within(slashMenu()).findByRole('option', { name: '技能 weekly-report' });
    const goal = await within(slashMenu()).findByRole('option', { name: '命令 /goal' });
    fireEvent.mouseMove(goal, { clientX: 10, clientY: 50 });
    expect(goal).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(skill).toHaveAttribute('aria-selected', 'true');
    // 列表滚动后浏览器对鼠标底下的行补发的事件，鼠标位置没变：高亮留在键盘选的那一行
    fireEvent.mouseEnter(goal, { clientX: 10, clientY: 50 });
    fireEvent.mouseMove(goal, { clientX: 10, clientY: 50 });
    expect(skill).toHaveAttribute('aria-selected', 'true');
    fireEvent.mouseMove(goal, { clientX: 12, clientY: 52 });
    expect(goal).toHaveAttribute('aria-selected', 'true');
  });

  it('扩展登记的类型单独成组：组名和小标签写类型名、行上写给人看的名字，按这个名字也能找到，选中后小标签也写它', async () => {
    const onSend = vi.fn(async () => undefined);
    routeFetch({
      'GET /api/workspaces/default/conversations/mention-options': jsonResponse({
        ...OPTIONS,
        skills: [
          { name: 'auto-1a2b3c4d', description: '逐份审采购合同', kindLabel: '流程', title: '合同初审' },
          { name: 'weekly-report', description: '写周报' },
        ],
      }),
      'GET /api/workspaces/default/me/plugins': jsonResponse({ plugins: [] }),
    });
    renderWithApp(<Composer running={false} onSend={onSend} />);
    const input = screen.getByRole('textbox', { name: '消息' });
    await userEvent.type(input, '/');
    await within(slashMenu()).findByRole('option', { name: '流程 合同初审' });
    // 普通技能在前，类型那一组在后，各有组名
    expect(
      within(slashMenu())
        .getAllByRole('option')
        .map((o) => o.getAttribute('aria-label')),
    ).toEqual(['技能 weekly-report', '流程 合同初审']);
    expect(within(slashMenu()).getByText(/^流程 · /)).toBeInTheDocument();
    await userEvent.type(input, '合同');
    expect(
      within(slashMenu())
        .getAllByRole('option')
        .map((o) => o.getAttribute('aria-label')),
    ).toEqual(['流程 合同初审']);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(
      within(await screen.findByRole('list', { name: '这一问 @ 点名的内容' })).getByText('合同初审'),
    ).toBeInTheDocument();
    await userEvent.type(input, '审这批合同');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        '审这批合同',
        'followup',
        [],
        [{ type: 'skill', id: 'auto-1a2b3c4d', name: '合同初审' }],
      ),
    );
  });

  it('选技能变成小标签，后面的话照常发出去', async () => {
    const { input, onSend } = setupWithCommands();
    await userEvent.type(input, '/wee');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(
      within(await screen.findByRole('list', { name: '这一问 @ 点名的内容' })).getByText('weekly-report'),
    ).toBeInTheDocument();
    expect(input).toHaveValue('');
    await userEvent.type(input, '写本周的周报');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        '写本周的周报',
        'followup',
        [],
        [{ type: 'skill', id: 'weekly-report', name: 'weekly-report' }],
      ),
    );
  });

  /** 输入框里 @ 那一行的小标签（选中的命令排在最前面） */
  const chips = () => screen.queryByRole('list', { name: '这一问 @ 点名的内容' });
  const removeCommand = (name: string) => screen.queryByRole('button', { name: `去掉命令「${name}」` });

  it('选带参数的命令变成带 × 的小标签（同 ChatGPT 选中的工具），接着写参数，回车执行、不发消息；直接打出来的命令也认', async () => {
    const { input, onSend, run } = setupWithCommands();
    await userEvent.type(input, '/go');
    await userEvent.click(await within(slashMenu()).findByRole('option', { name: '命令 /goal' }));
    expect(within(chips()!).getByText('目标')).toBeInTheDocument();
    expect(removeCommand('目标')).toBeInTheDocument();
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('placeholder', GOAL.hint);
    expect(screen.getByRole('button', { name: '发送' }), '只有命令不带参数也能执行').toBeEnabled();
    await userEvent.type(input, '把三季度的合同核对完');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(run).toHaveBeenCalledWith('/goal 把三季度的合同核对完'));
    expect(onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue('');
    expect(removeCommand('目标')).toBeNull();
    await userEvent.type(input, '/goal{Escape}');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(run).toHaveBeenLastCalledWith('/goal'));
  });

  it('官方命令的中文写法：打 /目 能找到，标签写中文名，发出时换成 /goal；直接打 /目标 也认', async () => {
    const { input, onSend, run } = setupWithCommands();
    await userEvent.type(input, '/目');
    await userEvent.click(await within(slashMenu()).findByRole('option', { name: '命令 /goal' }));
    expect(removeCommand('目标')).toBeInTheDocument();
    await userEvent.type(input, '写周报');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(run).toHaveBeenCalledWith('/goal 写周报'));
    await userEvent.type(input, '/目标 核对合同{Escape}');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(run).toHaveBeenLastCalledWith('/goal 核对合同'));
    expect(onSend).not.toHaveBeenCalled();
    // 别的中文开头照常当普通消息发
    await userEvent.type(input, '/你好 在吗');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('/你好 在吗', 'followup', [], expect.anything()));
  });

  it('打完命令名按空格也变成标签；点 × 去掉，打过的参数留成普通文字；输入框空着时退格也能去掉', async () => {
    const { input, run } = setupWithCommands();
    await userEvent.type(input, '/go');
    await within(slashMenu()).findByRole('option', { name: '命令 /goal' });
    await userEvent.type(input, 'al 核对合同');
    expect(removeCommand('目标')).toBeInTheDocument();
    expect(input).toHaveValue('核对合同');
    (input as HTMLTextAreaElement).setSelectionRange(0, 0);
    fireEvent.keyDown(input, { key: 'Backspace' });
    expect(removeCommand('目标'), '框里还有字时退格不动标签').toBeInTheDocument();
    await userEvent.click(removeCommand('目标')!);
    expect(removeCommand('目标')).toBeNull();
    expect(input).toHaveValue('核对合同');
    await userEvent.clear(input);
    await userEvent.type(input, '/goal ');
    expect(removeCommand('目标')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Backspace' });
    expect(removeCommand('目标')).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it('执行失败：标签和参数都放回去；不带参数的命令选中就执行', async () => {
    const compact = {
      name: 'compact',
      description: 'Compact the conversation',
      definitionId: '@deepseek-ai/dsh-command-compact',
    };
    const { input, run } = setupWithCommands([GOAL, compact]);
    run.mockRejectedValueOnce(new Error('目标没有设成'));
    await userEvent.type(input, '/go');
    await userEvent.click(await within(slashMenu()).findByRole('option', { name: '命令 /goal' }));
    await userEvent.type(input, '核对合同');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('目标没有设成')).toBeInTheDocument();
    expect(removeCommand('目标')).toBeInTheDocument();
    expect(input).toHaveValue('核对合同');
    await userEvent.click(removeCommand('目标')!);
    await userEvent.clear(input);
    await userEvent.type(input, '/comp');
    await userEvent.click(await within(slashMenu()).findByRole('option', { name: '命令 /compact' }));
    await waitFor(() => expect(run).toHaveBeenLastCalledWith('/compact'));
    expect(removeCommand('压缩')).toBeNull();
  });

  it('/ 开头但不是认得的命令或技能：提示，不当提问发出去；直接打出来的技能名照技能处理', async () => {
    const { input, onSend, run } = setupWithCommands([]);
    await userEvent.type(input, '/plan 先想想{Escape}');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText(/没有 \/plan 这个命令或技能/)).toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    await userEvent.clear(input);
    await userEvent.type(input, '/weekly-report 写周报{Escape}');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        '写周报',
        'followup',
        [],
        [{ type: 'skill', id: 'weekly-report', name: 'weekly-report' }],
      ),
    );
    await userEvent.clear(input);
    await userEvent.type(input, '/data/report 这个路径怎么写');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(onSend).toHaveBeenLastCalledWith(
        '/data/report 这个路径怎么写',
        'followup',
        [],
        expect.anything(),
      ),
    );
  });
});

describe('@ 插件', () => {
  const PLUGINS = [
    { id: 'pi_ledger', name: 'ledger', title: '报销台账', tools: ['ledger_add'] },
    { id: 'pi_desk', name: 'desk', title: '合同审查台', tools: ['desk_status'] },
  ];

  it('@ 了是小标签，发出去带插件点名；有右侧标签的同时在右边打开', async () => {
    routeFetch({ 'GET /api/workspaces/default/conversations/mention-options': jsonResponse(OPTIONS) });
    const onSend = vi.fn(async () => undefined);
    const open = vi.fn();
    const paneOpener = (id: string) => (id === 'pi_desk' ? open : undefined);
    renderWithApp(<Composer running={false} onSend={onSend} plugins={{ plugins: PLUGINS, paneOpener }} />);
    const input = screen.getByRole('textbox', { name: '消息' });
    await userEvent.type(input, '@');
    await userEvent.click(await screen.findByRole('option', { name: /插件/ }));
    expect(await screen.findByRole('option', { name: '插件 报销台账' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('option', { name: '插件 报销台账' }));
    expect(within(chips()).getByText('报销台账')).toBeInTheDocument();
    expect(open).not.toHaveBeenCalled();
    // 选中后输入框在下一帧把光标放回原处：等这一帧过去再接着打（真人打字跟不上这一帧）
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    await userEvent.type(input, '@审查');
    await userEvent.click(await screen.findByRole('option', { name: '插件 合同审查台' }));
    expect(open).toHaveBeenCalledTimes(1);
    await userEvent.type(input, '录一笔打车费');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        '录一笔打车费',
        'followup',
        [],
        [
          { type: 'plugin', id: 'pi_ledger', name: '报销台账' },
          { type: 'plugin', id: 'pi_desk', name: '合同审查台' },
        ],
      ),
    );
    // 「+」只管添加文件
    expect(screen.queryByRole('button', { name: '添加文件或打开插件' })).not.toBeInTheDocument();
  });

  it('预置插件由候选接口给：没有上传的插件时照样能 @；嵌入页的访客不列', async () => {
    routeFetch({
      'GET /api/workspaces/default/conversations/mention-options': jsonResponse({
        ...OPTIONS,
        plugins: [{ id: 'web-search', title: '联网搜索', tools: ['web_search', 'web_fetch'] }],
      }),
    });
    const onSend = vi.fn(async () => undefined);
    const page = renderWithApp(<Composer running={false} onSend={onSend} />);
    const input = screen.getByRole('textbox', { name: '消息' });
    await userEvent.type(input, '@联网');
    await userEvent.click(await screen.findByRole('option', { name: '插件 联网搜索' }));
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    await userEvent.type(input, '今天的新闻');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        '今天的新闻',
        'followup',
        [],
        [{ type: 'plugin', id: 'web-search', name: '联网搜索' }],
      ),
    );
    page.unmount();
    renderWithApp(
      <EmbedModeContext.Provider value={VISITOR}>
        <Composer running={false} onSend={onSend} />
      </EmbedModeContext.Provider>,
    );
    await userEvent.type(screen.getByRole('textbox', { name: '消息' }), '@联网');
    await waitFor(() => expect(screen.getByRole('listbox', { name: '@ 点名' })).toBeInTheDocument());
    expect(screen.queryByRole('option', { name: /联网搜索/ })).not.toBeInTheDocument();
  });

  it('快速问答用不了插件的工具：@ 里不列插件', async () => {
    routeFetch({ 'GET /api/workspaces/default/conversations/mention-options': jsonResponse(OPTIONS) });
    act(() => useAnswerMode.setState({ mode: 'quick', options: BUILT_IN_ANSWER_MODES }));
    renderWithApp(<Composer running={false} onSend={vi.fn()} plugins={{ plugins: PLUGINS }} />);
    await userEvent.type(screen.getByRole('textbox', { name: '消息' }), '@报销');
    await waitFor(() => expect(screen.getByRole('listbox', { name: '@ 点名' })).toBeInTheDocument());
    expect(screen.queryByRole('option', { name: /插件/ })).not.toBeInTheDocument();
    act(() => useAnswerMode.setState({ mode: 'agent', options: BUILT_IN_ANSWER_MODES }));
  });
});

describe('@ 菜单给别的页面用（例如扩展的编辑页）', () => {
  function Harness({ onPick }: { readonly onPick: (mention: Mention) => void }) {
    const [value, setValue] = useState('');
    const [caret, setCaret] = useState(0);
    const trigger = activeTrigger(value, caret);
    const menu = useMentionMenu(
      trigger,
      onPick,
      () => undefined,
      true,
      { narrowing: NARROWING },
      undefined,
      undefined,
      EXTRA,
    );
    return (
      <div style={{ position: 'relative' }}>
        <MentionMenu menu={menu} title="引用对象" />
        <textarea
          aria-label="要求"
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            setCaret(event.target.selectionStart);
          }}
          onKeyDown={(event) => {
            if (menu.onKey(event)) event.preventDefault();
          }}
        />
      </div>
    );
  }
  const EXTRA = [
    {
      kind: 'local_output',
      label: '上游产出',
      effect: '用前面步骤的产出',
      items: [{ id: 's1', name: '合同全文', description: '' }],
    },
  ];
  const NARROWING = { groups: (group: string) => group !== 'tags' };

  it('补的本地分组和服务端的一起列，选中给出扩展类型的 @；只列指定的几组；顶上的提示换成调用方的', async () => {
    routeFetch({ 'GET /api/workspaces/default/conversations/mention-options': jsonResponse(OPTIONS) });
    const onPick = vi.fn();
    renderWithApp(<Harness onPick={onPick} />);
    await userEvent.type(screen.getByRole('textbox', { name: '要求' }), '@');
    await waitFor(() => expect(within(menu()).getByText('用前面步骤的产出')).toBeInTheDocument());
    expect(screen.getByText('引用对象')).toBeInTheDocument();
    expect(within(menu()).getByText('只在选中的知识库或目录里找')).toBeInTheDocument();
    expect(within(menu()).queryByText('只在带这个标签的文件里找')).toBeNull();
    await userEvent.type(screen.getByRole('textbox', { name: '要求' }), '合同');
    await userEvent.click(await screen.findByRole('option', { name: '上游产出 合同全文' }));
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'extension', kind: 'local_output', id: 's1', name: '合同全文' }),
    );
  });
});
describe('对话点名多个知识库', () => {
  async function picker(count = 3) {
    const onSend = vi.fn(async () => undefined);
    const bases = Array.from({ length: count }, (_, i) => ({
      ...OPTIONS.bases[0]!,
      id: 'kb' + i,
      name: ['报销制度', '出差政策', '员工手册'][i] ?? '知识库' + i,
      description: '',
      path: i < 2 ? ['财务'] : ['人事'],
    }));
    routeFetch({
      'GET /api/workspaces/default/conversations/mention-options': jsonResponse({ ...OPTIONS, bases }),
    });
    renderWithApp(<Composer running={false} onSend={onSend} />);
    const input = screen.getByRole('textbox', { name: '消息' });
    await userEvent.type(input, '这周入职 @');
    await userEvent.click(await screen.findByText('只在选中的知识库或目录里找'));
    const search = await screen.findByRole('combobox', { name: '搜索知识库或目录' });
    return { input, onSend, search };
  }

  it('知识库搜索框为空时按左键返回点名菜单，有搜索词或正在输入中文时保留焦点', async () => {
    const { input, search } = await picker(1);
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, { key: 'ArrowLeft', isComposing: true });
    expect(search).toHaveFocus();
    await userEvent.type(search, '报销{ArrowLeft}');
    expect(search).toHaveFocus();
    expect(search).toHaveProperty('selectionStart', 1);
    await userEvent.clear(search);
    await userEvent.keyboard('{ArrowLeft}');
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toHaveValue('这周入职 @');
    expect(within(menu()).getByText('只在选中的知识库或目录里找')).toBeInTheDocument();
  });

  it('目录可部分选中，跨目录搜索选择后只发送一次，每份库只出现一次', async () => {
    const { input, onSend, search } = await picker();
    await userEvent.click(screen.getByRole('checkbox', { name: '勾选知识库 报销制度' }));
    expect(screen.getByRole('checkbox', { name: '勾选目录 财务' })).toHaveAttribute('aria-checked', 'mixed');
    await userEvent.click(screen.getByRole('checkbox', { name: '勾选目录 财务' }));
    await userEvent.type(search, '员工');
    await userEvent.click(screen.getByRole('button', { name: '全选搜索结果' }));
    expect(screen.getByText('已选 3 个')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '确认添加' }));
    expect(input).toHaveValue('这周入职 ');
    expect(within(chips()).getAllByRole('listitem')).toHaveLength(3);
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith(
      '这周入职 ',
      'followup',
      [],
      [
        { type: 'knowledge_base', id: 'kb0', name: '报销制度' },
        { type: 'knowledge_base', id: 'kb1', name: '出差政策' },
        { type: 'knowledge_base', id: 'kb2', name: '员工手册' },
      ],
    );
  });

  it('再次点名时可修改，取消保留已提交的标签', async () => {
    const { input } = await picker();
    await userEvent.click(screen.getByRole('checkbox', { name: '勾选目录 财务' }));
    await userEvent.click(screen.getByRole('button', { name: '确认添加' }));
    await userEvent.click(screen.getByRole('button', { name: '@ 点名' }));
    await userEvent.click(await screen.findByText('只在选中的知识库或目录里找'));
    await userEvent.click(screen.getByRole('checkbox', { name: '勾选知识库 报销制度' }));
    fireEvent.keyDown(screen.getByRole('combobox', { name: '搜索知识库或目录' }), { key: 'Escape' });
    expect(within(chips()).getAllByRole('listitem')).toHaveLength(2);
    expect(input).toHaveValue('这周入职 ');
  });

  it('全选超出上限不截断，也不改变原选择', async () => {
    await picker(31);
    await userEvent.click(screen.getByRole('button', { name: '全选' }));
    expect(screen.getByRole('alert')).toHaveTextContent('30');
    expect(screen.getByText('已选 0 个')).toBeInTheDocument();
  });
});

describe('@ 分组搜索框', () => {
  it.each([
    ['标签', '简报', '简报'],
    ['MCP', 'text7', 'Context7'],
    ['插件', '日历', '项目日历'],
    ['数据源', '第 3 版', '销售库'],
  ])('%s 进组后搜索并回车选中，搜索词不进入消息', async (label, query, title) => {
    routeFetch({
      'GET /api/workspaces/default/conversations/mention-options': jsonResponse({
        ...OPTIONS,
        plugins: [{ id: 'calendar', title: '项目日历', tools: [] }],
        extensions: [
          {
            kind: 'dataset',
            label: '数据源',
            effect: '用于查询',
            items: [{ id: 'sales', name: '销售库', description: '第 3 版' }],
          },
        ],
      }),
    });
    renderWithApp(<Composer running={false} onSend={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: '消息' });
    await userEvent.type(input, '找一下 @');
    await userEvent.click(await screen.findByRole('option', { name: new RegExp('^' + label + ' ') }));
    const search = screen.getByRole('combobox', { name: '搜索' + label });
    expect(search).toHaveFocus();
    await userEvent.type(search, '没有这个名字');
    expect(within(menu()).getByText('没有匹配的内容')).toBeInTheDocument();
    await userEvent.clear(search);
    await userEvent.type(search, query);
    expect(input).toHaveValue('找一下 @');
    expect(within(menu()).getByText(title)).toBeInTheDocument();
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true });
    expect(search).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(within(chips()).getByText(title)).toBeInTheDocument();
    expect(input).toHaveValue('找一下 ');
    await waitFor(() => expect(input).toHaveFocus());
  });

  it('组内 Esc 回到原来的跨组搜索词并恢复正文光标', async () => {
    const services = Array.from({ length: 6 }, (_, i) => ({
      name: 'srv' + i,
      title: '查询' + i,
      tools: 1,
      status: 'ready',
    }));
    routeFetch({
      'GET /api/workspaces/default/conversations/mention-options': jsonResponse({ ...OPTIONS, services }),
    });
    renderWithApp(<Composer running={false} onSend={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: '消息' });
    await userEvent.type(input, '说明 @查询');
    await userEvent.click(await screen.findByText('查看全部 6 项'));
    const search = screen.getByRole('combobox', { name: '搜索MCP' });
    expect(search).toHaveValue('查询');
    await userEvent.type(search, '3');
    expect(within(menu()).getAllByRole('option')).toHaveLength(1);
    await userEvent.keyboard('{ArrowLeft}{Escape}');
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toHaveValue('说明 @查询');
    expect(within(menu()).getByText('查看全部 6 项')).toBeInTheDocument();
  });

  it('文件搜索等待新结果时，回车不会误选之前的文件', async () => {
    routeFetch({
      'GET /api/workspaces/default/conversations/mention-options': jsonResponse(OPTIONS),
      'GET /api/workspaces/default/conversations/mention-options/documents': ({ query }) =>
        jsonResponse({
          documents: [{ id: '1', title: query.get('q') || '最近文件', base: 'builtin.kb1' }],
        }),
    });
    renderWithApp(<Composer running={false} onSend={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: '消息' });
    await userEvent.type(input, '帮我看 @');
    await userEvent.click(await screen.findByText('只在选中的文件里找'));
    await screen.findByText('最近文件');
    const search = screen.getByRole('combobox', { name: '搜索文件' });
    await userEvent.type(search, '项目 简报{Enter}');
    expect(search).toHaveFocus();
    await screen.findByText('项目 简报');
    await userEvent.keyboard('{Enter}');
    expect(within(chips()).getByText('项目 简报')).toBeInTheDocument();
    expect(input).toHaveValue('帮我看 ');
  });

  it('工作文件夹按路径查找，选择后仅插入完整文件路径', async () => {
    const list = vi.fn(async (query: string): Promise<readonly FileReference[]> =>
      query === '合同' ? [{ path: '资料/合同.pdf', kind: 'file', insert: '@资料/合同.pdf' }] : [],
    );
    const { input } = setup(undefined, undefined, list);
    await userEvent.type(input, '查 @');
    await userEvent.click(await screen.findByRole('option', { name: /工作文件夹/ }));
    await userEvent.type(screen.getByRole('combobox', { name: '搜索文件或路径' }), '合同');
    await userEvent.click(await screen.findByRole('option', { name: '文件 资料/合同.pdf' }));
    expect(input).toHaveValue('查 @资料/合同.pdf ');
  });
});
