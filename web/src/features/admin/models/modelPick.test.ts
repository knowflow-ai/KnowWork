import { describe, expect, it } from 'vitest';
import { afterProviderChange } from './modelPick';

const values = { name: 'org/big', alias: 'big', contextLength: 8, maxOutputTokens: 4 };

describe('换厂商', () => {
  it('上一家的模型名清掉，自动填的别名和长度一起清', () => {
    expect(afterProviderChange(values)).toEqual({
      name: '',
      alias: '',
      contextLength: null,
      maxOutputTokens: null,
    });
  });

  it('自己起的别名和填的长度留着', () => {
    expect(afterProviderChange({ ...values, alias: 'chat' })).toEqual({ ...values, name: '', alias: 'chat' });
  });
});
