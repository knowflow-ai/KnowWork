import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen } from '@testing-library/react';
import userEvent from '../../../test/user';
import { renderWithApp } from '../../../test/render';
import { useComposerInbox } from '../editRequest';
import { Composer } from './Composer';
import { Markdown } from './Markdown';
import { QuoteSelection } from './QuoteSelection';
import { UserText } from './UserText';

const input = () => screen.getByRole('textbox', { name: '消息' });

/** 选中整个元素的文字，照浏览器松开鼠标那样通知 */
function select(node: Node) {
  const range = document.createRange();
  range.selectNodeContents(node);
  // jsdom 没有排版：选区的位置给个假的
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect(10, 10, 50, 20);
  act(() => {
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);
    fireEvent(document, new Event('selectionchange'));
  });
}

describe('选中回答引用追问', () => {
  it('选中写完的回答浮出按钮，点了交出保留格式的 Markdown', async () => {
    const onQuote = vi.fn();
    renderWithApp(
      <QuoteSelection onQuote={onQuote}>
        <Markdown text="营收**增长** 12%" />
      </QuoteSelection>,
    );
    select(screen.getByText('增长').closest('p') as HTMLElement);
    fireEvent.click(await screen.findByText('引用文本'));
    expect(onQuote).toHaveBeenCalledWith('营收**增长** 12%');
    expect(screen.queryByText('引用文本')).toBeNull();
  });

  it('还在写的回答、这里不能继续的对话，选中了也不浮出来', () => {
    const { unmount } = renderWithApp(
      <QuoteSelection onQuote={vi.fn()}>
        <Markdown text="还在写" streaming />
      </QuoteSelection>,
    );
    select(screen.getByText('还在写'));
    expect(screen.queryByText('引用文本')).toBeNull();
    unmount();
    renderWithApp(
      <QuoteSelection>
        <Markdown text="只能看" />
      </QuoteSelection>,
    );
    select(screen.getByText('只能看'));
    expect(screen.queryByText('引用文本')).toBeNull();
  });

  it('引用摆在输入框里，能去掉；发送时拼在消息开头，发失败了放回来', async () => {
    const onSend = vi.fn().mockRejectedValueOnce(new Error('断网')).mockResolvedValue(undefined);
    renderWithApp(<Composer running={false} onSend={onSend} conversationId="c_1" />);
    act(() => useComposerInbox.getState().quote('c_1', '第一段'));
    act(() => useComposerInbox.getState().quote('c_1', '第二段'));
    const quotes = screen.getByRole('group', { name: '引用的回答' });
    expect(quotes).toHaveTextContent('第一段');
    await userEvent.click(screen.getAllByRole('button', { name: '去掉这条引用' })[1] as HTMLElement);
    await userEvent.type(input(), '为什么{Enter}');
    expect(onSend.mock.calls[0]?.[0]).toBe('> 第一段\n\n为什么');
    expect(await screen.findByRole('group', { name: '引用的回答' })).toHaveTextContent('第一段');
    expect(input()).toHaveValue('为什么');
    await userEvent.type(input(), '{Enter}');
    expect(onSend.mock.calls[1]?.[0]).toBe('> 第一段\n\n为什么');
    expect(screen.queryByRole('group', { name: '引用的回答' })).toBeNull();
  });

  it('发出去的消息里，引用单独显示，不露出 >', () => {
    renderWithApp(<UserText text={'> 第一段\n\n为什么'} />);
    expect(screen.getByText('第一段')).toBeInTheDocument();
    expect(screen.getByText('为什么')).toBeInTheDocument();
    expect(screen.queryByText(/>/)).toBeNull();
  });
});

function Recall() {
  const [prompts, setPrompts] = useState(['第一句', '第二句']);
  return (
    <>
      <Composer running={false} onSend={vi.fn()} prompts={prompts} />
      <button onClick={() => setPrompts((all) => [...all, '第三句'])}>来新的</button>
    </>
  );
}

describe('按 ↑ 找回发过的话', () => {
  it('从空输入框往前翻、往回翻，翻过最新一条回到空的；翻的时候来了新的，位置不乱', async () => {
    renderWithApp(<Recall />);
    await userEvent.click(input());
    await userEvent.keyboard('{ArrowUp}');
    expect(input()).toHaveValue('第二句');
    fireEvent.click(screen.getByText('来新的'));
    await userEvent.keyboard('{ArrowUp}');
    expect(input()).toHaveValue('第一句');
    await userEvent.keyboard('{ArrowUp}');
    expect(input()).toHaveValue('第一句');
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    expect(input()).toHaveValue('第三句');
    await userEvent.keyboard('{ArrowDown}');
    expect(input()).toHaveValue('');
  });

  it('自己打了字、或找回来又改过的，不接着翻', async () => {
    renderWithApp(<Recall />);
    await userEvent.type(input(), '草稿{ArrowUp}');
    expect(input()).toHaveValue('草稿');
    await userEvent.clear(input());
    await userEvent.keyboard('{ArrowUp}改{ArrowUp}');
    expect(input()).toHaveValue('第二句改');
  });
});
