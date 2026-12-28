import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '../../test/user';
import { jsonResponse, renderWithApp, routeFetch } from '../../test/render';
import { CodeView } from './CodeView';
import type { PreviewFile } from './FilePreview';
import { fillsFrame, showsCode } from './previewFile';
import { previewKindOf } from './previewKind';

const file = (name: string) => ({ id: name, name }) as unknown as PreviewFile;

describe('代码查看器', () => {
  it('哪些文件用它：认得后缀的代码文件，和选了「代码」看原文的 Markdown、网页；纯文本、带引用定位的不用', () => {
    expect(['a.tsx', 'b.go', 'c.java', 'd.log', 'e.bin'].map(previewKindOf)).toEqual([
      'text',
      'text',
      'text',
      'text',
      'none',
    ]);
    expect(showsCode(file('a.py'))).toBe(true);
    expect(showsCode(file('说明.md'))).toBe(false);
    expect(showsCode(file('说明.md'), true)).toBe(true);
    expect(showsCode(file('纪要.txt'), true)).toBe(false);
    expect(showsCode(file('a.py'), false, { type: 'text', quote: '付款' })).toBe(false);
    expect([fillsFrame(file('a.py')), fillsFrame(file('a.pdf')), fillsFrame(file('a.txt'))]).toEqual([
      true,
      true,
      false,
    ]);
  });

  it('显示行号与语言，焦点在代码里按 Ctrl+F 打开查找条，Esc 只关查找条', async () => {
    routeFetch({ 'GET /api/auth/me': jsonResponse({}, 401) });
    const outer: string[] = [];
    const view = renderWithApp(
      <div onKeyDown={(event) => outer.push(event.key)}>
        <CodeView text={'const a = 1;\nconst b = 2;\n'} name="main.ts" />
      </div>,
    );
    const code = await screen.findByRole('textbox', { name: '代码' });
    expect(code).toHaveTextContent('const a = 1;');
    expect(view.container.querySelector('.cm-lineNumbers')).toHaveTextContent('1');
    fireEvent.keyDown(code, { code: 'KeyF', key: 'f', ctrlKey: true });
    const field = await waitFor(() => {
      const found = view.container.querySelector<HTMLInputElement>('.cm-search [main-field]');
      if (!found) throw new Error('查找条没打开');
      return found;
    });
    await userEvent.type(field, 'const');
    outer.length = 0;
    fireEvent.keyDown(field, { code: 'Escape', key: 'Escape' });
    await waitFor(() => expect(view.container.querySelector('.cm-search')).toBeNull());
    expect(outer).toEqual([]);
  });
});
