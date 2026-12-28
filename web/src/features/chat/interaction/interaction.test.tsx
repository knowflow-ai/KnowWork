import { useEffect, useState, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../../test/user';
import { renderWithApp } from '../../../test/render';
import { initialChatState } from '../events/reducer';
import type { ApprovalView, ChatState, QuestionView } from '../events/types';
import { useComposerInbox } from '../editRequest';
import { ComposerSeat } from './ComposerSeat';
import { InteractionProvider } from './context';
import { electPending, PRECEDENCE } from './elect';
import { QuestionInStream } from './QuestionInStream';
import type { QuestionCountdown } from '../sources';

const question = (id: string, patch: Partial<QuestionView> = {}): QuestionView => ({
  id,
  runId: 'run-1',
  status: 'pending',
  continued: false,
  questions: [
    {
      id: 'fmt',
      question: '导出成什么格式？',
      header: '格式',
      options: [{ label: 'Excel (Recommended)' }, { label: 'PDF' }],
      multiSelect: false,
    },
  ],
  ...patch,
});

const approval = (id: string, patch: Partial<ApprovalView> = {}): ApprovalView => ({
  id,
  toolName: 'write_file',
  reason: '需要写入文件',
  status: 'pending',
  ...patch,
});

// 换一份对话状态重画：外面包着路由等一整层，直接 rerender 会把它们丢掉，所以状态放在里面
let setSeat: (state: Partial<ChatState>) => void = () => undefined;
function Seat({
  tree,
  state,
}: {
  readonly tree: (full: ChatState) => ReactElement;
  readonly state: Partial<ChatState>;
}) {
  const [current, setCurrent] = useState(state);
  useEffect(() => {
    setSeat = setCurrent;
  }, []);
  return tree({ ...initialChatState, ...current });
}

function seat(
  conversationId: string,
  state: Partial<ChatState>,
  options: {
    interactive?: boolean;
    rememberable?: boolean;
    answer?: () => Promise<boolean>;
    countdown?: QuestionCountdown;
  } = {},
) {
  const onAnswer = vi.fn(options.answer ?? (async () => true));
  const decide = vi.fn(async () => undefined);
  const tree = (full: ChatState) => (
    <InteractionProvider value={{ conversationId, interactive: options.interactive ?? true }}>
      {full.questions.map((item) => (
        <QuestionInStream key={item.id} question={item} />
      ))}
      <ComposerSeat
        conversationId={conversationId}
        state={full}
        interactive={options.interactive ?? true}
        rememberable={options.rememberable ?? true}
        onAnswer={onAnswer}
        decide={decide}
        countdown={options.countdown}
      >
        <textarea aria-label="消息" />
      </ComposerSeat>
    </InteractionProvider>
  );
  const view = renderWithApp(<Seat tree={tree} state={state} />);
  const rerender = (next: Partial<ChatState>) => act(() => setSeat(next));
  return { onAnswer, decide, view, rerender };
}

const REMEMBER = '允许后，本对话内不再询问同类操作';

describe('输入框位置上的待交互（照官方选出规则与接管）', () => {
  it('选出规则同官方：优先级高的接管，同级时后来的接管', () => {
    const a = { name: '审批', precedence: PRECEDENCE.approval };
    const q1 = { name: '提问一', precedence: PRECEDENCE.question };
    const q2 = { name: '提问二', precedence: PRECEDENCE.question };
    expect(electPending([q1, a])?.name).toBe('提问一');
    expect(electPending([q1, q2, a])?.name).toBe('提问二');
    expect(electPending([])).toBeUndefined();
  });

  it('提问接管输入框：输入框藏起来不卸载，推荐项预选；提交走作答接口', async () => {
    const { onAnswer } = seat('ia-1', { questions: [question('q1')] });
    expect(screen.queryByRole('textbox', { name: '消息' })).toBeNull();
    expect(document.querySelector('textarea[aria-label="消息"]')).not.toBeNull();
    expect(screen.getByRole('radio', { name: 'Excel' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith('q1', [{ id: 'fmt', selected: ['Excel'] }]));
  });

  it('键盘当列表选择框：翻到一题先停在已选项（没有就第一个），上下键移动焦点不选中，左右键前后翻题，Enter 单选选中并进下一题、多选只勾选', async () => {
    const two = question('q9', {
      questions: [
        ...question('q9').questions,
        {
          id: 'parts',
          question: '包含哪些部分？',
          options: [{ label: '摘要' }, { label: '结论' }],
          multiSelect: true,
        },
      ],
    });
    const { onAnswer } = seat('ia-9', { questions: [two] });
    // 第一题：停在推荐（已选）的 Excel 上
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Excel' })).toHaveFocus());
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('radio', { name: 'PDF' })).toHaveFocus();
    expect(screen.getByRole('radio', { name: 'Excel' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByPlaceholderText('输入你的答案')).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');
    expect(screen.getByRole('radio', { name: 'PDF' })).toHaveFocus();
    // 左右键前后翻题：→ 到第二题再 ← 回来，回来时停在已选的 Excel 上
    await userEvent.keyboard('{ArrowRight}');
    await waitFor(() => expect(screen.getByRole('checkbox', { name: '摘要' })).toHaveFocus());
    await userEvent.keyboard('{ArrowLeft}');
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Excel' })).toHaveFocus());
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('radio', { name: 'PDF' })).toHaveFocus();
    // Enter 选 PDF、翻到第二题（多选，没有已选，停在第一个）
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('checkbox', { name: '摘要' })).toHaveFocus());
    await userEvent.keyboard('{ArrowDown}');
    // 多选题的 Enter 只勾选、取消，不翻页不提交，能接着勾别的
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('checkbox', { name: '结论' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.keyboard('{ArrowUp}{Enter}');
    expect(screen.getByRole('checkbox', { name: '摘要' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('checkbox', { name: '结论' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('checkbox', { name: '摘要' })).toHaveAttribute('aria-checked', 'false');
    await userEvent.keyboard('{Enter}');
    // 等过一拍：之前是延后一拍才按主按钮的
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onAnswer).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith('q9', [
        { id: 'fmt', selected: ['PDF'] },
        { id: 'parts', selected: expect.arrayContaining(['摘要', '结论']) },
      ]),
    );
  });

  it('左右键在填写栏里：光标在最前面按左、在最后面按右才翻题（空的直接翻），文字中间照常移动光标', async () => {
    const view = question('q10', {
      questions: [
        ...question('q10').questions,
        { id: 'title', question: '报告标题？', options: [], multiSelect: false },
      ],
    });
    seat('ia-10', { questions: [view] });
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Excel' })).toHaveFocus());
    const titleField = async () => {
      await screen.findByText('报告标题？');
      const field = screen.getByPlaceholderText('输入你的答案');
      await waitFor(() => expect(field).toHaveFocus());
      return field;
    };
    await userEvent.keyboard('{ArrowRight}');
    // 纯填写题：官方把焦点放进填写栏，空的时候 ← 直接回上一题
    await titleField();
    await userEvent.keyboard('{ArrowLeft}');
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Excel' })).toHaveFocus());
    await userEvent.keyboard('{ArrowRight}');
    const again = await titleField();
    await userEvent.type(again, '年度报告');
    // 光标在末尾、按 ← 只是往前移一格，不翻页
    await userEvent.keyboard('{ArrowLeft}');
    expect(screen.getByPlaceholderText('输入你的答案')).toHaveFocus();
    expect(screen.queryByRole('radio', { name: 'Excel' })).toBeNull();
  });

  it('收起提问：输入框回来，对话里那一行上「查看问题」重新打开；只能看的对话不接管', async () => {
    seat('ia-2', { questions: [question('q2')] });
    await userEvent.click(screen.getByRole('button', { name: '收起问题面板，可在对话里重新打开' }));
    expect(screen.getByRole('textbox', { name: '消息' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '查看问题' }));
    expect(await screen.findByRole('radio', { name: 'PDF' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看问题' })).toBeNull();
  });

  it('只能看的对话：不接管输入框，对话里只留「等待你回答」', () => {
    seat('ia-3', { questions: [question('q3')] }, { interactive: false });
    expect(screen.getByText('等待你回答')).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'PDF' })).toBeNull();
    expect(screen.getByRole('textbox', { name: '消息' })).toBeInTheDocument();
  });

  it('提交失败：卡片按原草稿回到可提交，再交一次', async () => {
    let attempt = 0;
    const { onAnswer } = seat(
      'ia-4',
      { questions: [question('q4')] },
      {
        answer: async () => (attempt += 1) > 1,
      },
    );
    await userEvent.click(screen.getByRole('radio', { name: 'PDF' }));
    await userEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(1));
    await userEvent.click(await screen.findByRole('button', { name: '提交' }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
    expect(onAnswer).toHaveBeenLastCalledWith('q4', [{ id: 'fmt', selected: ['PDF'] }]);
  });

  it('限时的题：按执行的一方报的剩余时长倒计时，一出现就认领；倒数到零时报到时', async () => {
    const countdown = {
      remaining: vi.fn(async () => new Map([['qt1', 1500]])),
      hold: vi.fn(async () => undefined),
      timeout: vi.fn(async () => undefined),
    };
    seat('ia-timed', { questions: [question('qt1')] }, { countdown });
    expect(await screen.findByText(/秒后继续工作/)).toBeInTheDocument();
    expect(countdown.remaining).toHaveBeenCalledWith('ia-timed');
    await waitFor(() => expect(countdown.hold).toHaveBeenCalledWith('ia-timed', 'qt1'));
    await waitFor(() => expect(countdown.timeout).toHaveBeenCalledWith('ia-timed', 'qt1'), { timeout: 4000 });
  });

  it('不限时的题（执行的一方没报剩余时长）：不倒计时、不认领', async () => {
    const countdown = {
      remaining: vi.fn(async () => new Map<string, number>()),
      hold: vi.fn(async () => undefined),
      timeout: vi.fn(async () => undefined),
    };
    seat('ia-untimed', { questions: [question('qt2')] }, { countdown });
    await waitFor(() => expect(countdown.remaining).toHaveBeenCalled());
    expect(screen.queryByText(/秒后继续工作/)).toBeNull();
    expect(countdown.hold).not.toHaveBeenCalled();
  });

  it('模型已先继续的提问：卡片写明仍可回答，回答经作答接口送回', async () => {
    const { onAnswer } = seat('ia-5', { questions: [question('q5', { continued: true })] });
    expect(screen.getByText('已继续工作，仍可回答')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith('q5', [{ id: 'fmt', selected: ['Excel'] }]));
  });

  it('审批卡片：提问优先；只有审批时它接管，勾了「本对话内不再询问」再允许才记授权，勾了再拒绝只拒绝这一次', async () => {
    const both = seat('ia-6', { questions: [question('q6')], approvals: [approval('ap1')] });
    expect(screen.queryByText('需要写入文件')).toBeNull();
    both.view.unmount();
    const { decide } = seat('ia-7', { approvals: [approval('ap2')] });
    expect(screen.getByText('需要写入文件')).toBeInTheDocument();
    expect(screen.getByText(/^工具：/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: REMEMBER }));
    await userEvent.click(screen.getByRole('button', { name: '允许' }));
    expect(decide).toHaveBeenCalledWith('ap2', true, true);
    const again = seat('ia-7b', { approvals: [approval('ap4')] });
    const card = within(again.view.container);
    await userEvent.click(card.getByRole('checkbox', { name: REMEMBER }));
    await userEvent.click(card.getByRole('button', { name: '拒绝' }));
    expect(again.decide).toHaveBeenCalledWith('ap4', false, false);
  });

  it('题没提交就结束了（停止了回答）：选好填好的退回输入框；本页提交后结束的不退', async () => {
    const gone = seat('ia-11', { questions: [question('q11')] });
    await userEvent.click(screen.getByRole('radio', { name: 'PDF' }));
    gone.rerender({ questions: [question('q11', { status: 'closed' })] });
    await waitFor(() =>
      expect(useComposerInbox.getState().request).toMatchObject({ conversationId: 'ia-11', send: false }),
    );
    expect(useComposerInbox.getState().request?.text).toContain('PDF');
    useComposerInbox.setState({ request: null });
    gone.view.unmount();

    const done = seat('ia-12', { questions: [question('q12')] });
    await userEvent.click(screen.getByRole('button', { name: '提交' }));
    done.rerender({ questions: [question('q12', { status: 'answered' })] });
    await waitFor(() => expect(screen.queryByRole('button', { name: '提交' })).toBeNull());
    expect(useComposerInbox.getState().request).toBeNull();
  });

  it('审批卡片的键盘：详情区里 Enter 允许一次；执行方记不住授权时没有勾选框', async () => {
    const { decide } = seat('ia-8', { approvals: [approval('ap3')] }, { rememberable: false });
    expect(screen.queryByRole('checkbox', { name: REMEMBER })).toBeNull();
    const detail = screen.getByRole('group', { name: '审批详情' });
    detail.focus();
    fireEvent.keyDown(detail, { key: 'Enter' });
    expect(decide).toHaveBeenCalledWith('ap3', true, false);
  });
});
