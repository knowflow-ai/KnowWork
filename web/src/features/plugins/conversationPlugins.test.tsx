/**
 * 一段对话里能用的插件：刚装好、执行的一方还没换上的（本机对话）先等着，回答下方写「正在装上」；换上了就能打开，
 * 右侧标签优先、没有才去整页；改了技能的说明让技能的缓存失效一次。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import type { ReactNode } from 'react';
import { jsonResponse, routeFetch, testClient } from '../../test/render';
import type { ChatState } from '../chat/events/types';
import { AnswerNotices } from '../chat/components/AnswerNotices';
import { EMPTY as NO_PAGES, usePluginPages } from '../plugin-pages/store';
import { surfaceOf, tabs } from '../workspace-pane/pane';
import {
  ConversationPluginsContext,
  useConversationPlugins,
  type ConversationPlugins,
} from './conversationPlugins';
import { recentPluginConversation } from './recent';

const PLUGIN = { id: 'pi_1', name: 'kw-made-1234abcd', title: '客户台账', tools: ['ledger_add'] };
const EMPTY = { runOrder: [], runs: {} } as unknown as ChatState;
const LISTING = 'GET /api/workspaces/default/conversations/c1/plugins';

afterEach(() => {
  usePluginPages.setState(NO_PAGES);
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

function wrapper() {
  const client = testClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );
}

describe('这段对话里的插件', () => {
  it('来源说还没换上的先不列，记在 waiting 里、打不开；换上了照常列，在右边打开并记住这段对话', async () => {
    routeFetch({ [LISTING]: () => jsonResponse({ plugins: [PLUGIN] }) });
    usePluginPages.setState({ views: { pi_1: { page: 'ledger', pane: 'ledger-tab' } } });
    tabs.register({ id: 'ledger-tab', kind: 'ledger', title: () => '台账' });
    let loaded: readonly string[] = [];
    const actions = { pluginsReady: async () => loaded };
    const { result } = renderHook(() => useConversationPlugins('c1', actions, EMPTY, true), {
      wrapper: wrapper(),
    });
    await waitFor(() => expect(result.current?.waiting).toEqual(['pi_1']));
    expect(result.current?.plugins).toEqual([]);
    expect(result.current?.opener('pi_1')).toBeUndefined();
    loaded = [PLUGIN.name];
    await waitFor(() => expect(result.current?.plugins).toEqual([PLUGIN]), { timeout: 4000 });
    expect(result.current?.waiting).toEqual([]);
    act(() => result.current?.opener('pi_1')?.());
    expect(recentPluginConversation('pi_1')).toBe('c1');
    expect(JSON.stringify(surfaceOf('c1').getSnapshot())).toContain('ledger');
  });

  it('云端列出来的都能用：只有整页的没有右侧那份；每一轮结束重新取一次；这里不能操作的对话不问', async () => {
    const calls = routeFetch({ [LISTING]: () => jsonResponse({ plugins: [PLUGIN] }) });
    usePluginPages.setState({ views: { pi_1: { page: 'ledger' } } });
    const done = { runOrder: ['r1'], runs: { r1: { endedAt: 1 } } } as unknown as ChatState;
    const { result, rerender } = renderHook(
      ({ state, here }) => useConversationPlugins('c1', {}, state, here),
      { wrapper: wrapper(), initialProps: { state: EMPTY, here: true } },
    );
    await waitFor(() => expect(result.current?.plugins).toEqual([PLUGIN]));
    expect(result.current?.paneOpener('pi_1')).toBeUndefined();
    expect(result.current?.opener('pi_1')).toBeDefined();
    rerender({ state: done, here: true });
    await waitFor(() => expect(calls.find('GET', LISTING.slice(4))).toHaveLength(2));
    rerender({ state: done, here: false });
    expect(result.current).toBeUndefined();
  });
});

describe('回答下方的说明', () => {
  const NOTICE = { key: 'n1', text: '已装好「客户台账」', plugin: 'pi_1' };
  const show = (here: Partial<ConversationPlugins>) =>
    render(
      <ConversationPluginsContext.Provider
        value={{ plugins: [], waiting: [], opener: () => undefined, paneOpener: () => undefined, ...here }}
      >
        <AnswerNotices notices={[NOTICE]} />
      </ConversationPluginsContext.Provider>,
      { wrapper: wrapper() },
    );

  it('还没换上时写「正在装上」、点不了；换上了能「打开」；没有界面的只有说明', async () => {
    const waiting = show({ waiting: ['pi_1'] });
    expect(screen.getByText(/正在装上/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '打开' })).toBeDisabled();
    waiting.unmount();
    const open = vi.fn();
    const ready = show({ opener: () => open });
    act(() => screen.getByRole('button', { name: '打开' }).click());
    expect(open).toHaveBeenCalledTimes(1);
    ready.unmount();
    show({});
    expect(screen.queryByRole('button', { name: '打开' })).not.toBeInTheDocument();
  });

  it('改了技能的说明（创造模式刚装了技能）：第一次出现时让 @ 与 / 菜单、技能页的缓存失效；同一条再渲染不重复', async () => {
    const client = testClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const notice = { key: 'n-skill', text: '已装好技能「doc-outline」，下一句起能用', changedSkills: true };
    const view = render(
      <QueryClientProvider client={client}>
        <AnswerNotices notices={[notice]} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2));
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
      ['mention-options'],
      ['me', 'skills'],
    ]);
    view.rerender(
      <QueryClientProvider client={client}>
        <AnswerNotices notices={[notice, { key: 'n-other', text: '别的说明' }]} />
      </QueryClientProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(invalidate).toHaveBeenCalledTimes(2);
  });
});
