import { describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../../test/user';
import { renderWithApp } from '../../../test/render';
import { FileLinks } from './Markdown';
import { QuestionCard } from './QuestionCard';
import { answerText, displayLabel, submittedLabel } from './questionText';
import { TodoList } from './TodoList';
import type { QuestionItemView, QuestionView } from '../events/types';

const FORMAT: QuestionItemView = {
  id: 'fmt',
  question: '导出成什么格式？',
  header: '格式',
  options: [{ label: 'Excel (Recommended)', description: '方便继续编辑' }, { label: 'PDF' }],
  multiSelect: false,
};

const COLUMNS: QuestionItemView = {
  id: 'cols',
  question: '要哪些列？',
  options: [{ label: '金额' }, { label: '日期' }, { label: '客户' }],
  multiSelect: true,
};

const NOTE: QuestionItemView = { id: 'note', question: '还有什么要求？', options: [], multiSelect: false };

function pending(questions: readonly QuestionItemView[], patch: Partial<QuestionView> = {}): QuestionView {
  return { id: 'call_1', runId: 'run-1', questions, status: 'pending', continued: false, ...patch };
}

const submitButton = () => screen.getByRole('button', { name: /提交回答/ });

describe('QuestionCard', () => {
  it('题目里的 [文字](路径) 指到文件的点开在右侧预览，网址照原文', async () => {
    const open = vi.fn();
    const review: QuestionItemView = {
      id: 'confirm',
      header: '确认',
      question:
        '请确认“风险审核”的结果，点文件名看全文：[风险审核清单.md](flow/r1/t1/风险审核清单.md)。另见 [说明](https://example.com/a)',
      options: [{ label: '通过' }, { label: '退回修改' }],
      multiSelect: false,
    };
    renderWithApp(
      <FileLinks opener={{ open }}>
        <QuestionCard question={pending([review])} onAnswer={vi.fn(async () => true)} />
      </FileLinks>,
    );
    await userEvent.click(screen.getByRole('button', { name: '风险审核清单.md' }));
    expect(open).toHaveBeenCalledWith({ path: 'flow/r1/t1/风险审核清单.md' });
    expect(screen.getByText(/另见 \[说明\]\(https:\/\/example\.com\/a\)/)).toBeInTheDocument();
  });

  it('单选：推荐选项显示「推荐」标记，选了才能提交，提交的是去掉推荐标记的标签', async () => {
    const onAnswer = vi.fn(async () => true);
    renderWithApp(<QuestionCard question={pending([FORMAT])} onAnswer={onAnswer} />);
    expect(screen.getByRole('region', { name: '需要你回答的问题' })).toBeInTheDocument();
    expect(screen.getByText('格式')).toBeInTheDocument();
    expect(screen.getByText('推荐')).toBeInTheDocument();
    expect(screen.queryByText(/Recommended/)).toBeNull();
    expect(screen.getByText('回答后智能体接着执行')).toBeInTheDocument();
    expect(submitButton()).toBeDisabled();
    await userEvent.click(screen.getByRole('radio', { name: /Excel/ }));
    await userEvent.click(submitButton());
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith([{ id: 'fmt', selected: ['Excel'] }]));
  });

  it('单选填了文字就以文字为准：选项被清掉，再选选项则清掉文字', async () => {
    const onAnswer = vi.fn(async () => true);
    renderWithApp(<QuestionCard question={pending([FORMAT])} onAnswer={onAnswer} />);
    await userEvent.click(screen.getByRole('radio', { name: 'PDF' }));
    const input = screen.getByRole('textbox', { name: '回答：导出成什么格式？' });
    await userEvent.type(input, 'CSV');
    expect(screen.getByRole('radio', { name: 'PDF' })).not.toBeChecked();
    await userEvent.click(screen.getByRole('radio', { name: 'PDF' }));
    expect(input).toHaveValue('');
    await userEvent.type(input, 'CSV');
    await userEvent.click(submitButton());
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith([{ id: 'fmt', selected: [], custom: 'CSV' }]));
  });

  it('几题一起提交：多选可再补文字，没有选项的题要填文字，都答了才能提交', async () => {
    const onAnswer = vi.fn(async () => true);
    renderWithApp(<QuestionCard question={pending([COLUMNS, NOTE])} onAnswer={onAnswer} />);
    await userEvent.click(screen.getByRole('checkbox', { name: '金额' }));
    await userEvent.click(screen.getByRole('checkbox', { name: '客户' }));
    await userEvent.type(screen.getByRole('textbox', { name: '回答：要哪些列？' }), '备注');
    expect(submitButton()).toBeDisabled();
    await userEvent.type(screen.getByRole('textbox', { name: '回答：还有什么要求？' }), '按月汇总');
    await userEvent.click(submitButton());
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith([
        { id: 'cols', selected: ['金额', '客户'], custom: '备注' },
        { id: 'note', selected: [], custom: '按月汇总' },
      ]),
    );
  });

  it('每题都能跳过（照官方网页客户端）：答了或跳过了就能提交，跳过的发 selected 为空；跳过后再填就算答了', async () => {
    const onAnswer = vi.fn(async () => true);
    renderWithApp(<QuestionCard question={pending([FORMAT, NOTE])} onAnswer={onAnswer} />);
    await userEvent.click(screen.getByRole('radio', { name: 'PDF' }));
    expect(submitButton()).toBeDisabled();
    // 答了的题不再给跳过
    expect(screen.getAllByRole('button', { name: '跳过' })).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: '跳过' }));
    expect(screen.getByText('这题跳过了，提交时不回答它')).toBeInTheDocument();
    expect(submitButton()).toBeEnabled();
    await userEvent.click(submitButton());
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith([
        { id: 'fmt', selected: ['PDF'] },
        { id: 'note', selected: [] },
      ]),
    );
  });

  it('跳过了又改主意：点「不跳过」或直接填，都回到要回答', async () => {
    const onAnswer = vi.fn(async () => true);
    renderWithApp(<QuestionCard question={pending([NOTE])} onAnswer={onAnswer} />);
    await userEvent.click(screen.getByRole('button', { name: '跳过' }));
    await userEvent.click(screen.getByRole('button', { name: '不跳过' }));
    expect(submitButton()).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: '跳过' }));
    await userEvent.type(screen.getByRole('textbox', { name: '回答：还有什么要求？' }), '按月');
    await userEvent.click(submitButton());
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith([{ id: 'note', selected: [], custom: '按月' }]),
    );
  });

  it('提交中与提交成功后锁住卡片，等事件流里的回答；提交失败则恢复可提交', async () => {
    let finish: (ok: boolean) => void = () => undefined;
    const onAnswer = vi.fn(() => new Promise<boolean>((resolve) => (finish = resolve)));
    renderWithApp(<QuestionCard question={pending([FORMAT])} onAnswer={onAnswer} />);
    await userEvent.click(screen.getByRole('radio', { name: 'PDF' }));
    await userEvent.click(submitButton());
    expect(screen.getByRole('radio', { name: 'PDF' })).toBeDisabled();
    await userEvent.click(submitButton());
    expect(onAnswer).toHaveBeenCalledTimes(1);
    finish(false);
    await waitFor(() => expect(submitButton()).not.toHaveAttribute('data-loading'));
    await userEvent.click(submitButton());
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
    finish(true);
    expect(await screen.findByText('已提交，等智能体接收')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /提交回答/ })).toBeNull();
    expect(screen.getByRole('radio', { name: 'PDF' })).toBeDisabled();
  });

  it('前台等待已结束时说明智能体先继续了', () => {
    renderWithApp(<QuestionCard question={pending([FORMAT], { continued: true })} onAnswer={vi.fn()} />);
    expect(screen.getByText('智能体先继续做别的了，你回答后会接着处理')).toBeInTheDocument();
  });

  it('已回答：显示问题与回答，没有输入与提交', () => {
    const question = pending([FORMAT, NOTE], {
      status: 'answered',
      answers: [
        { id: 'fmt', selected: ['Excel (Recommended)'] },
        { id: 'note', selected: [] },
      ],
    });
    renderWithApp(<QuestionCard question={question} onAnswer={vi.fn()} />);
    expect(screen.getByText('你的回答：Excel')).toBeInTheDocument();
    expect(screen.getByText('你的回答：（跳过）')).toBeInTheDocument();
    expect(screen.getByText('已回答')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '提交回答' })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it.each([
    ['timeout', '等待超时，这个问题已失效'],
    ['interrupted', '运行时重启过，这个问题没等到回答，请在输入框里直接回复'],
    ['expired', '这个问题已经结束，请在输入框里直接回复'],
    ['cancelled', '已失效'],
  ] as const)('关闭（%s）时说明原因，不能再答', (closedReason, text) => {
    renderWithApp(
      <QuestionCard question={pending([FORMAT], { status: 'closed', closedReason })} onAnswer={vi.fn()} />,
    );
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '提交回答' })).toBeNull();
  });

  it('推荐标记兼容中文括号；回答写成一句话', () => {
    expect(displayLabel('PDF（推荐）')).toEqual({ text: 'PDF', recommended: true });
    expect(displayLabel('(Recommended)')).toEqual({ text: '(Recommended)', recommended: true });
    expect(displayLabel('PDF')).toEqual({ text: 'PDF', recommended: false });
    expect(answerText({ id: 'x', selected: ['甲 (Recommended)', '乙'], custom: '丙' })).toBe('甲、乙、丙');
    expect(answerText(undefined)).toBe('');
  });

  it('提交的值照官方：去掉推荐标记；去掉后和别的选项重名、或去掉后什么都不剩时用原标签', () => {
    const options = [
      { label: 'Excel (Recommended)' },
      { label: 'PDF（推荐）' },
      { label: 'PDF' },
      { label: '(Recommended)' },
    ];
    expect(submittedLabel(options, 'Excel (Recommended)')).toBe('Excel');
    expect(submittedLabel(options, 'PDF（推荐）')).toBe('PDF（推荐）');
    expect(submittedLabel(options, 'PDF')).toBe('PDF');
    expect(submittedLabel(options, '(Recommended)')).toBe('(Recommended)');
  });
});

describe('TodoList', () => {
  const todos = [
    { content: '读取合同', status: 'completed' as const },
    { content: '抽取条款', status: 'in_progress' as const },
    { content: '生成台账', status: 'pending' as const },
  ];

  it('执行中默认展开：计划几步、做到第几步、已用多久、进度条，列出每项与状态（2026-12-11 设计稿）', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date(100_000));
    renderWithApp(<TodoList todos={todos} running startedAt={52_000} />);
    const toggle = screen.getByRole('button', { name: /计划 · 3 步/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(toggle).getByText('做到第 2 步 · 已用 48 秒')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: '完成了几步' })).toHaveAttribute('aria-valuenow', '1');
    expect(screen.getByRole('listitem', { name: '抽取条款（进行中）' })).toBeInTheDocument();
    expect(screen.getByRole('listitem', { name: '生成台账（未开始）' })).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(within(toggle).getByText('做到第 2 步 · 已用 50 秒')).toBeInTheDocument();
    vi.useRealTimers();
  });

  it('结束后收成一行（做完了几步、用时），点开再看；空清单不显示', async () => {
    const all = todos.map((todo) => ({ ...todo, status: 'completed' as const }));
    const { rerender } = renderWithApp(
      <TodoList todos={all} running={false} startedAt={0} endedAt={72_000} />,
    );
    const toggle = screen.getByRole('button', { name: /计划 · 3 步/ });
    expect(within(toggle).getByText('已完成 3 步 · 用时 1 分 12 秒')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: '计划' })).toBeNull();
    await userEvent.click(toggle);
    expect(screen.getByRole('list', { name: '计划' })).toBeInTheDocument();
    rerender(<TodoList todos={todos} running={false} startedAt={0} endedAt={30_000} />);
    expect(screen.getByText('完成 1/3 步 · 用时 30 秒')).toBeInTheDocument();
    rerender(<TodoList todos={[]} running={false} />);
    expect(screen.queryByRole('button', { name: /计划/ })).toBeNull();
  });
});
