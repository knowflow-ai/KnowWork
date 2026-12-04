/**
 * 构建里没带插件界面运行时（开源构建：运行时由扩展提供，runtime.ts）：插件照常能装、能用工具，页面上不出插件界面的入口——
 * 对话里不去问这段对话有哪些界面（右侧标签、回答下方的「打开」、输入框「+」都从这里取），插件页没有「打开」，
 * 新对话页「+」不列插件。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { jsonResponse, testClient } from '../../test/render';
import type { MyUpload } from '../../api/plugins';
import type { ChatState } from '../chat/events/types';
import type { ConversationActions } from '../chat/sources';
import { useNewChatPluginMenu } from '../plugins/newChatMenu';
import { openableInCloud } from '../plugins/rows';
import { PLUGIN_RUNTIME_BUILT } from './runtime';
import { usePluginSurface } from './surface';

vi.mock('virtual:knowwork-plugin-runtime', () => ({ default: '' }));

const UI = { id: 'ledger', title: '台账', placement: 'panel', app: 'ui/app.jsx' };
const EMPTY = { runOrder: [], runs: {} } as unknown as ChatState;

function wrapper() {
  const client = testClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

const actions: ConversationActions = {
  check: async () => null,
  send: async () => undefined,
  cancel: async () => undefined,
  decide: async () => undefined,
  answer: async () => undefined,
  pluginTool: async () => ({ content: [], isError: false }),
};

afterEach(() => vi.unstubAllGlobals());

describe('构建里没带插件界面运行时', () => {
  it('对话里不问有哪些插件界面，页面上的入口都不出', async () => {
    const fetch = vi.fn(async () =>
      jsonResponse({
        onDevice: false,
        plugins: [{ id: 'pi_1', name: 'kw-desk', title: '台账', version: '1.0.0', tools: [], ui: [UI] }],
      }),
    );
    vi.stubGlobal('fetch', fetch);
    expect(PLUGIN_RUNTIME_BUILT).toBe(false);
    const { result } = renderHook(() => usePluginSurface('c1', actions, EMPTY, undefined, true), {
      wrapper: wrapper(),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(result.current).toBeUndefined();
    const menu = renderHook(() => useNewChatPluginMenu(async () => undefined), { wrapper: wrapper() });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(menu.result.current).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('插件页：带界面、试装通过、适用于云端的插件也没有「打开」', () => {
    const upload = {
      enabled: true,
      blocked: false,
      status: 'ready',
      ui: [UI],
      targets: ['cloud'],
    } as unknown as MyUpload;
    expect(openableInCloud(upload, true)).toBe(false);
  });
});
