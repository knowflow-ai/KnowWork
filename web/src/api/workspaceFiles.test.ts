import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse, routeFetch } from '../test/render';
import { listWorkspace, searchWorkspace } from './workspaceFiles';

const BASE = '/api/workspaces/default/conversations/c1/files';

afterEach(() => vi.unstubAllGlobals());

describe('云端对话的文件页接口', () => {
  it('列目录：路径放查询参数；条目照官方结构取，认不得的类型算 other，容器没起时 started 为假', async () => {
    const { calls } = routeFetch({
      [`GET ${BASE}/list`]: jsonResponse({
        path: 'out',
        truncated: true,
        started: true,
        entries: [{ name: 'a.md', type: 'file', size: 3 }, { name: 'x', type: 'socket' }, { type: 'file' }],
      }),
    });
    expect(await listWorkspace('c1', 'out')).toEqual({
      path: 'out',
      truncated: true,
      started: true,
      entries: [
        { name: 'a.md', type: 'file', size: 3 },
        { name: 'x', type: 'other' },
      ],
    });
    expect(calls[0]?.query.get('path')).toBe('out');
  });

  it('搜索：照官方的字段名发，结果是相对路径', async () => {
    const { calls } = routeFetch({
      [`POST ${BASE}/search`]: jsonResponse({
        matches: [{ path: 'out/a.md', type: 'file' }],
        truncated: false,
        incomplete: true,
        started: true,
      }),
    });
    const request = {
      query: 'a',
      excludedPaths: ['node_modules'],
      includeHidden: false,
      respectGitignore: true,
    };
    expect(await searchWorkspace('c1', request)).toEqual({
      matches: [{ path: 'out/a.md', type: 'file' }],
      truncated: false,
      incomplete: true,
    });
    expect(calls[0]?.body).toEqual(request);
  });
});
