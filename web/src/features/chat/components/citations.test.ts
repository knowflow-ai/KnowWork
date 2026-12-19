import { describe, expect, it } from 'vitest';
import { CITE_PREFIX, citationOf, citedFiles, citedNumbers, markCitations, withoutImages } from './citations';

describe('引用标记', () => {
  it('认 [n]、[ID:n]、[^n]，连写也行；编号前面那句话放在链接地址里（官方渲染不留链接标题）', () => {
    const claim = encodeURIComponent('期限 30 天');
    expect(markCitations('期限 30 天[1][3]。')).toBe(
      `期限 30 天[1](${CITE_PREFIX}1?claim=${claim})[3](${CITE_PREFIX}3?claim=${claim})。`,
    );
    expect(markCitations('a[ID:2] b[^4]')).toBe(
      `a[2](${CITE_PREFIX}2?claim=a) b[4](${CITE_PREFIX}4?claim=a%20b)`,
    );
    expect(markCitations('[1]')).toBe(`[1](${CITE_PREFIX}1)`);
    // 括号也转掉，链接地址不会提前结束；解回来还是原话
    const marked = markCitations('他说(可以)[2]');
    expect(marked).toBe(`他说(可以)[2](${CITE_PREFIX}2?claim=%E4%BB%96%E8%AF%B4%28%E5%8F%AF%E4%BB%A5%29)`);
    expect(citationOf(`${CITE_PREFIX}2?claim=%E4%BB%96%E8%AF%B4%28%E5%8F%AF%E4%BB%A5%29`)).toEqual({
      index: 2,
      claim: '他说(可以)',
    });
  });

  it('引用目录拉到后，目录里没有的编号去掉', () => {
    const sources = { 1: { title: '制度' } };
    expect(markCitations('a[1] b[9]', sources)).toBe(`a[1](${CITE_PREFIX}1?claim=a) b`);
  });

  it('不碰 Markdown 链接与脚注定义', () => {
    expect(markCitations('[1](http://x)')).toBe('[1](http://x)');
    expect(markCitations('[1]: http://x')).toBe('[1]: http://x');
  });

  it('回答里的图 [IMG:n:j] 改写成写着绝对地址的图片（说明取出处里的图注）；照抄的整段图片标记归一成编号；找不到这张图先不显示', () => {
    const sources = {
      1: { title: '报销制度', images: [{ url: '/i/1-0.png', caption: '报销流程' }] },
      3: {
        title: '说明书',
        images: [
          { url: '/i/3-0.png', caption: '' },
          { url: '/i/3-1.png', caption: '' },
          { url: '/i/3-2.png', caption: '流程[图]' },
        ],
      },
    };
    const absolute = (url: string) => `https://kw.test${url}`;
    expect(markCitations('报销分三步[1]。\n[IMG:1:0]', sources, absolute)).toBe(
      `报销分三步[1](${CITE_PREFIX}1?claim=${encodeURIComponent('报销分三步')})。\n![报销流程](<https://kw.test/i/1-0.png>)`,
    );
    expect(markCitations('<image id="IMG:3:2"><caption>流程图</caption></image>', sources, absolute)).toBe(
      '![流程 图](<https://kw.test/i/3-2.png>)',
    );
    expect(markCitations('[IMG:1:5]', sources)).toBe('');
    expect(markCitations('[IMG:1:0]')).toBe('');
  });

  it('流式输出到一半的图片编号先不显示', () => {
    expect(markCitations('见下图\n[IMG:3')).toBe('见下图\n');
    expect(markCitations('见下图\n[IM')).toBe('见下图\n');
    expect(markCitations('数组 a[I')).toBe('数组 a');
  });

  it('复制回答时去掉图片编号和照抄的图片标记', () => {
    expect(
      withoutImages('第一步。\n\n[IMG:1:0]\n\n第二步<image id="IMG:1:1"><caption>x</caption></image>。'),
    ).toBe('第一步。\n\n第二步。');
  });

  it('列出回答里引用的编号（去重、按出现顺序）', () => {
    expect(citedNumbers('a[2] b[1][2] c[ID:5] [9](http://x)')).toEqual([2, 1, 5]);
  });
});

describe('citedFiles', () => {
  it('同一份文档的几处引用合成一项，文件按首次引用排，编号与页码从小到大；目录里没有的编号不算', () => {
    const sources = {
      1: { title: '差旅办法.pdf', sourceId: 'b', docRef: 'kb1/d1', page: 3 },
      2: { title: '采购合同.docx', sourceId: 'b', docRef: 'kb1/d2' },
      3: { title: '差旅办法.pdf', sourceId: 'b', docRef: 'kb1/d1', page: 5 },
      4: { title: '外部制度', url: 'http://kf/doc' },
    };
    const files = citedFiles('先看[2]，再看[3][1]，外部[4]，没有的[9]，重复[2]。', sources);
    expect(files.map((f) => [f.title, f.numbers, f.pages])).toEqual([
      ['采购合同.docx', [2], []],
      ['差旅办法.pdf', [1, 3], [3, 5]],
      ['外部制度', [4], []],
    ]);
    expect(files[1]?.first.page).toBe(5);
    expect(citedFiles('没有引用', sources)).toEqual([]);
  });
});
