/**
 * 执行插件的一方要重启才换上新装的插件时（本机对话：桌面端的本机宿主），刚装好的插件先等它换上：回答下方「已装好」那行的
 * 「打开」置灰、写「正在装上」，「+」和右侧不列它；换上了就能打开。来源不给 pluginsReady 的（云端）列出来的都能用。
 */
import { describe, expect, it, vi } from 'vitest';
import { render, renderHook, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { jsonResponse, testClient } from '../../test/render';
import type { ChatState } from '../chat/events/types';
import type { ConversationActions } from '../chat/sources';
import { AnswerNotices } from '../chat/components/AnswerNotices';
import { PluginSurfaceContext, usePluginSurface, type PluginSurface } from './surface';

const PLUGIN = {
  id: 'pi_1',
  name: 'kw-made-1234abcd',
  title: '客户台账',
  version: '1.0.0',
  tools: ['ledger_add'],
  ui: [{ id: 'ledger', title: '台账', placement: 'panel', app: 'ui/app.jsx' }],
};
const EMPTY = { runOrder: [], runs: {} } as unknown as ChatState;

function wrapper() {
  const client = testClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

function actions(ready?: () => Promise<readonly string[]>): ConversationActions {
  return {
    check: async () => null,
    send: async () => undefined,
    cancel: async () => undefined,
    decide: async () => undefined,
    answer: async () => undefined,
    pluginTool: async () => ({ content: [], isError: false }),
    ...(ready ? { pluginsReady: ready } : {}),
  };
}

describe('刚装好、执行的一方还没换上的插件', () => {
  it('来源说还没换上的先不列，记在 waiting 里；换上了照常列', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ available: true, onDevice: true, plugins: [PLUGIN] })),
    );
    let loaded: readonly string[] = [];
    const ready = vi.fn(async () => loaded);
    const { result } = renderHook(() => usePluginSurface('c1', actions(ready), EMPTY, undefined, true), {
      wrapper: wrapper(),
    });
    await waitFor(() => expect(result.current?.waiting).toEqual(['pi_1']));
    expect(result.current?.plugins).toEqual([]);
    loaded = ['kw-made-1234abcd'];
    await waitFor(() => expect(result.current?.plugins.map((plugin) => plugin.id)).toEqual(['pi_1']), {
      timeout: 4000,
    });
    expect(result.current?.waiting ?? []).toEqual([]);
    vi.unstubAllGlobals();
  });

  it('来源不给 pluginsReady（云端）：列出来的都能用', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ available: true, onDevice: false, plugins: [PLUGIN] })),
    );
    const { result } = renderHook(() => usePluginSurface('c1', actions(), EMPTY, undefined, true), {
      wrapper: wrapper(),
    });
    await waitFor(() => expect(result.current?.plugins.map((plugin) => plugin.id)).toEqual(['pi_1']));
    expect(result.current?.waiting ?? []).toEqual([]);
    vi.unstubAllGlobals();
  });

  it('回答下方「已装好」那行：还没换上时「打开」置灰、写「正在装上」', () => {
    const open = vi.fn();
    const surface: PluginSurface = {
      plugins: [],
      waiting: ['pi_1'],
      open,
      callTool: async () => ({ content: [], isError: false }),
      finished: {},
    };
    render(
      <QueryClientProvider client={testClient()}>
        <PluginSurfaceContext.Provider value={surface}>
          <AnswerNotices notices={[{ key: 'n1', text: '已装好「客户台账」', plugin: 'pi_1' }]} />
        </PluginSurfaceContext.Provider>
      </QueryClientProvider>,
    );
    expect(screen.getByText(/正在装上/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '打开' })).toBeDisabled();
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
