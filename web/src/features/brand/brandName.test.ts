import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');
// 默认品牌本身；网页嵌入给接入方用的接口名（window.KnowWork）
const ALLOWED = ['src/api/system.ts', 'src/embed/widget.ts'];
const COMMENTS = /\/\*[\s\S]*?\*\/|\/\/.*$|<!--[\s\S]*?-->/gm;
const API_NAMES = /window\.KnowWork|KnowWorkSettings/g;

const sources = (): readonly string[] =>
  readdirSync(join(ROOT, 'src'), { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile() && /\.tsx?$/.test(file.name) && !/\.test\.tsx?$/.test(file.name))
    .map((file) => join(file.parentPath, file.name));

describe('界面文字里不写死产品名', () => {
  it('要显示名称用 useBrand，其余写「平台」：换了品牌的客户不该看到 KnowWork', () => {
    const found = [join(ROOT, 'index.html'), ...sources()]
      .filter((path) => !path.includes('/test/'))
      .filter((path) => {
        const text = readFileSync(path, 'utf8').replace(COMMENTS, '').replace(API_NAMES, '');
        return text.includes('KnowWork');
      })
      .map((path) => relative(ROOT, path))
      .filter((path) => !ALLOWED.includes(path));
    expect(found).toEqual([]);
  });
});
