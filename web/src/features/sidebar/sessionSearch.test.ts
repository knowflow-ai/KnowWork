import { describe, expect, it } from 'vitest';
import type { ConversationHit } from '../../api/conversations';
import { highlightsOf, searchFrames } from './sessionSearch';

const hit = (id: string, title: string, snippet: string, field = 'title') =>
  ({ id, title, snippet, field }) as unknown as ConversationHit;

describe('左栏搜索结果', () => {
  it('一批命中加一帧完成；命中在哪里照业务服务说的标', async () => {
    const frames = [];
    for await (const frame of searchFrames(
      async () => [hit('a', '季度报告', ''), hit('b', '别的', '写一份 Report 给我', 'response')],
      'report',
      new AbortController().signal,
    ))
      frames.push(frame);
    expect(frames).toEqual([
      {
        type: 'matches',
        items: [
          { sessionId: 'a', title: '季度报告', field: 'title', snippet: '', highlights: [] },
          {
            sessionId: 'b',
            title: '别的',
            field: 'response',
            snippet: '写一份 Report 给我',
            highlights: [{ start: 4, end: 10 }],
          },
        ],
      },
      { type: 'done', hasMore: false, available: true, complete: true },
    ]);
  });

  it('搜的时候换了词：旧的不再交出结果', async () => {
    const abort = new AbortController();
    const frames = searchFrames(
      async () => {
        abort.abort();
        return [hit('a', '甲', '')];
      },
      '甲',
      abort.signal,
    );
    await expect(frames.next()).rejects.toThrow();
  });

  it('查找词里的符号照字面找，重复出现的都标', () => {
    expect(highlightsOf('a.b axb a.b', 'a.b')).toEqual([
      { start: 0, end: 3 },
      { start: 8, end: 11 },
    ]);
  });
});
