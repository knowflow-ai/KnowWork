import { describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import { register } from '../../slots/registry';
import { useGoalOwned } from './goalOwner';

describe('长任务目标面板藏不藏', () => {
  it('扩展经插槽 chat.goal 说这段对话的进度归它管时藏，别的对话照常显示', () => {
    register('chat.goal', { useOwns: (conversationId) => conversationId === 'c_sop' });
    expect(renderHook(() => useGoalOwned('c_sop')).result.current).toBe(true);
    expect(renderHook(() => useGoalOwned('c_other')).result.current).toBe(false);
  });
});
