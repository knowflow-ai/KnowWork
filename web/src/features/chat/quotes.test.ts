import { describe, expect, it } from 'vitest';
import { messageParts, quotable, typedText, withQuotes } from './quotes';

describe('引用追问', () => {
  it('引用拼在消息前面，每行带 >，再从消息里认回来是同样的几段', () => {
    const message = withQuotes(['第一段\n\n- 列表', '**第二段**'], '这是什么意思？');
    expect(message).toBe('> 第一段\n> \n> - 列表\n\n> **第二段**\n\n这是什么意思？');
    expect(messageParts(message)).toEqual([
      { quote: '第一段\n\n- 列表' },
      { quote: '**第二段**' },
      { text: '这是什么意思？' },
    ]);
  });

  it('没有引用时消息原样，换行和句子里的 > 都不动', () => {
    expect(withQuotes([], 'a > b\n\n第二行')).toBe('a > b\n\n第二行');
    expect(messageParts('\na > b\n\n第二行')).toEqual([{ text: '\na > b\n\n第二行' }]);
  });

  it('选中的回答里，出处编号还原成 [n]，会过期的图片地址不留', () => {
    expect(quotable('营收增长[3](kw-cite:3?claim=%E8%90%A5)。\n\n![图](https://x/a.png?sig=1)\n\n完')).toBe(
      '营收增长[3]。\n\n完',
    );
  });

  it('轮次预览只留自己打的字；光有引用时用引用的内容', () => {
    expect(typedText('> 引用\n\n为什么')).toBe('为什么');
    expect(typedText('> 引用')).toBe('引用');
  });
});
