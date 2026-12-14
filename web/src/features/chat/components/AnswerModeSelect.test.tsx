import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { pickOption } from '../../../test/user';
import { jsonResponse, renderWithApp } from '../../../test/render';
import { BUILT_IN_ANSWER_MODES } from '../../../api/conversations';
import { currentAnswerMode, useAnswerMode } from '../../../stores/answerMode';
import { AnswerModeSelect } from './AnswerModeSelect';

let modes: unknown = { items: [] };

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url === '/api/workspaces/default/answer-modes' ? jsonResponse(modes) : jsonResponse({}, 404),
    ),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  useAnswerMode.setState({ mode: 'agent', options: BUILT_IN_ANSWER_MODES });
});

describe('回答方式下拉', () => {
  it('扩展登记的回答方式用扩展给的图标（插槽 chat.answerModes），不再和插件一个图标', async () => {
    const { register } = await import('../../../slots/registry');
    register('chat.answerModes', { id: 'ext_icon', Icon: () => <svg data-testid="ext-mode-icon" /> });
    modes = { items: [{ id: 'ext_icon', label: '扩展方式', description: '扩展登记的一种' }] };
    useAnswerMode.setState({ mode: 'ext_icon' });
    renderWithApp(<AnswerModeSelect />);
    await waitFor(() =>
      expect(screen.getByRole('group', { name: '回答方式' })).toHaveTextContent('扩展方式'),
    );
    expect(screen.getByTestId('ext-mode-icon')).toBeInTheDocument();
    // 打开下拉，每一项名字前面也有图标
    await userEvent.click(within(screen.getByRole('group', { name: '回答方式' })).getByRole('button'));
    const option = await screen.findByRole('option', { name: /扩展方式/ });
    expect(within(option).getByTestId('ext-mode-icon')).toBeInTheDocument();
    // 选中的那项在名字这一行的最右边打勾（组件库左边那一格藏掉）
    expect(option.querySelector('.kw-answer-mode-check')).not.toBeNull();
  });

  it('列出服务端给的方式（含扩展登记的），选中后发消息带它', async () => {
    modes = {
      items: [
        { id: 'agent', label: '智能体', description: '能用技能' },
        { id: 'quick', label: '快速问答', description: '只查知识库' },
        { id: 'ext_mode', label: '扩展方式', description: '扩展登记的一种' },
      ],
    };
    renderWithApp(<AnswerModeSelect />);
    await waitFor(() => expect(useAnswerMode.getState().options).toHaveLength(3));
    await pickOption(document.body, '回答方式', /扩展方式/);
    expect(currentAnswerMode()).toBe('ext_mode');
    expect(screen.getByRole('group', { name: '回答方式' })).toHaveTextContent('扩展方式');
  });

  it('服务端没给可用的方式时用内置两种；记住的方式不在里面就按智能体', async () => {
    modes = { items: [] };
    useAnswerMode.setState({ mode: 'ext_mode' });
    renderWithApp(<AnswerModeSelect />);
    await waitFor(() => expect(screen.getByRole('group', { name: '回答方式' })).toHaveTextContent('智能体'));
    expect(currentAnswerMode()).toBe('agent');
  });

  it('会话预设（例如创造模式）是下拉里的一项：选了按智能体答、把键交给页面；选回别的方式就清掉', async () => {
    modes = { items: [] };
    useAnswerMode.setState({ mode: 'quick' });
    const chosen: (string | undefined)[] = [];
    const items = [{ key: 'kw-test-mode', label: '测试模式', description: '当面一步步做' }];
    function Page() {
      const [value, setValue] = useState<string>();
      return (
        <AnswerModeSelect
          preset={{
            items,
            ...(value ? { value } : {}),
            onChange: (key) => {
              chosen.push(key);
              setValue(key);
            },
          }}
        />
      );
    }
    renderWithApp(<Page />);
    await pickOption(document.body, '回答方式', /测试模式/);
    expect(chosen).toEqual(['kw-test-mode']);
    expect(currentAnswerMode()).toBe('agent');
    expect(screen.getByRole('group', { name: '回答方式' })).toHaveTextContent('测试模式');
    await pickOption(document.body, '回答方式', /快速问答/);
    expect(chosen).toEqual(['kw-test-mode', undefined]);
    expect(currentAnswerMode()).toBe('quick');
  });

  it('已有的预设对话：固定显示它、不能换', () => {
    const items = [{ key: 'kw-test-mode', label: '测试模式' }];
    renderWithApp(<AnswerModeSelect preset={{ items, value: 'kw-test-mode' }} />);
    const group = screen.getByRole('group', { name: '回答方式' });
    expect(group).toHaveTextContent('测试模式');
    expect(group.querySelector('[aria-disabled="true"]')).not.toBeNull();
  });
});
