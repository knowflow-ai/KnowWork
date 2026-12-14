import { describe, expect, it } from 'vitest';
import { hueOf, IDENTITY_HUES } from './identity';

describe('识别色按名字取', () => {
  it('同一个名字永远同一种颜色，只从识别色里取，不取知识库专用的靛蓝', () => {
    expect(hueOf('weekly-dept-report')).toBe(hueOf('weekly-dept-report'));
    expect(hueOf('报销预审')).toBe(hueOf('报销预审'));
    const names = [
      'chengyu-3',
      'doc-outline',
      'docx-word-count',
      'tangsui-poem',
      '长任务目标',
      '报销预审',
      'tetst',
      '',
    ];
    for (const name of names) expect(IDENTITY_HUES).toContain(hueOf(name));
    expect(IDENTITY_HUES).not.toContain('indigo');
  });

  it('不同的名字分散开：一列卡片相邻的不容易撞色', () => {
    const names = Array.from({ length: 40 }, (_, i) => `技能-${i}`);
    expect(new Set(names.map(hueOf)).size).toBeGreaterThanOrEqual(7);
  });
});
