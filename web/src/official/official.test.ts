import { readFileSync } from 'node:fs';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createWorkspaceViewStore } from '@deepseek-ai/dsh-client-ui-workspace/src/client/stores.ts';
import { zh as workspaceZh } from '@deepseek-ai/dsh-client-ui-workspace/src/client/locales.ts';
import { translator } from './locale';
import { bindStore, valueHook } from './store';
import * as primitives from './primitives';

const readJson = (path: string) =>
  JSON.parse(
    readFileSync(new URL(path, import.meta.url), 'utf8')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/,(\s*[}\]])/g, '$1'),
  ) as Record<string, unknown>;

describe('官方客户端包的接线', () => {
  it('每个官方包在 tsconfig 里都有源码到声明的映射', () => {
    const dependencies = Object.keys(
      readJson('../../package.json')['dependencies'] as Record<string, string>,
    ).filter((name) => name.startsWith('@deepseek-ai/'));
    const paths = (
      readJson('../../tsconfig.app.json')['compilerOptions'] as { paths: Record<string, string[]> }
    ).paths;
    for (const name of dependencies) {
      expect(paths[`${name}/src/*`], name).toEqual([`./node_modules/${name}/lib/types/*`]);
    }
  });

  it('官方包都锁在同一个版本（同宿主锁定的 DSH）', () => {
    const versions = new Set(
      // cordis 和它的加载器有自己的版本号，下面和宿主锁文件里的比
      Object.entries(readJson('../../package.json')['dependencies'] as Record<string, string>)
        .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
        .map(([, version]) => version),
    );
    const host = (readJson('../../../runtime-host/package.json')['dependencies'] as Record<string, string>)[
      '@deepseek-ai/dsh'
    ];
    expect([...versions]).toEqual([host]);
  });

  it('cordis 和它的加载器跟宿主装的是同一版', () => {
    const ours = readJson('../../package.json')['dependencies'] as Record<string, string>;
    const locked = readJson('../../../runtime-host/package-lock.json')['packages'] as Record<
      string,
      { readonly version: string }
    >;
    for (const name of ['@deepseek-ai/cordis', '@deepseek-ai/cordis-plugin-loader']) {
      expect(ours[name], name).toBe(locked[`node_modules/${name}`]?.version);
    }
  });

  it('文案先查包自己的词典，再回落到官方公共词典，占位符照官方', () => {
    const t = translator(workspaceZh as Record<string, string>, { 'workspace.defaultName': '云端对话' });
    expect(t('workspace.defaultName')).toBe('云端对话');
    expect(t('submit')).not.toBe('submit');
    expect(t('没有这个键')).toBe('没有这个键');
    const withParam = translator({ greet: '你好，{name}' });
    expect(withParam('greet', { name: '小王' })).toBe('你好，小王');
    expect(withParam('greet')).toBe('你好，{name}');
  });

  it('官方 store 接到 React：动作改了状态，钩子跟着变', () => {
    const view = bindStore(createWorkspaceViewStore(), 'official-test');
    const { result } = renderHook(() => view.useStore((state) => state.groupBy));
    act(() => view.actions.setGroupBy('flat'));
    expect(result.current).toBe('flat');
    act(() => view.actions.setGroupBy('workspace'));
    expect(result.current).toBe('workspace');
  });

  it('值钩子按 selector 取一段', () => {
    expect(valueHook({ items: [1, 2, 3] })((value) => value.items.length)).toBe(3);
  });

  it('控件库转接出官方组件要的控件', () => {
    expect(typeof primitives.Button).not.toBe('undefined');
    expect(typeof primitives.Menu).not.toBe('undefined');
    expect(Object.keys(primitives.ICON_SYMBOLS).length).toBeGreaterThan(10);
  });
});
