import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../test/user';
import { jsonResponse, renderWithApp, routeFetch } from '../../test/render';
import { describeRule, formatWhen, zoneOf } from './describe';
import SchedulesPage from './SchedulesPage';
import { SidebarMenu } from '../../layout/SidebarMenu';

afterEach(() => vi.unstubAllGlobals());

const URL = '/api/workspaces/default/me/schedules';
const task = (id: string, patch: Record<string, unknown> = {}) => ({
  id,
  title: '部门周报汇总',
  prompt: '把销售各组交的周报合成一份部门周报',
  kind: 'rrule',
  status: 'active',
  scheduled_at: '2026-12-14T01:00:00.000Z',
  every_seconds: null,
  time: null,
  time_zone: null,
  weekdays: [],
  expression: null,
  rrule: 'DTSTART;TZID=Asia/Shanghai:20261214T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO',
  conversation_id: 'c1',
  conversation_title: '部门周报',
  conversation_gone: false,
  last_delivered_at: '2026-12-07T01:00:05.000Z',
  running: false,
  run_blocked_until: null,
  ...patch,
});

describe('定时任务的时间规则写成人话', () => {
  it('常见的几种照写，认不出的写「自定义」', () => {
    const rule = (patch: Record<string, unknown>) =>
      describeRule({
        kind: 'rrule',
        everySeconds: null,
        time: null,
        timeZone: null,
        weekdays: [],
        expression: null,
        rrule: null,
        ...patch,
      });
    expect(rule({ rrule: 'DTSTART;TZID=Asia/Shanghai:20261214T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE' })).toBe(
      '每周一、三 09:00',
    );
    expect(rule({ rrule: 'DTSTART;TZID=Asia/Shanghai:20261214T083000\nRRULE:FREQ=DAILY' })).toBe(
      '每天 08:30',
    );
    expect(rule({ rrule: 'DTSTART;TZID=Asia/Shanghai:20261214T090000\nRRULE:FREQ=DAILY;INTERVAL=2' })).toBe(
      '每 2 天 09:00',
    );
    expect(
      rule({ rrule: 'DTSTART;TZID=Asia/Shanghai:20270101T090000\nRRULE:FREQ=MONTHLY;BYMONTHDAY=1' }),
    ).toBe('每月 1 日 09:00');
    expect(rule({ rrule: 'DTSTART;TZID=Asia/Shanghai:20261214T090000\nRRULE:FREQ=DAILY;COUNT=1' })).toBe(
      '一次',
    );
    expect(rule({ rrule: 'DTSTART;TZID=Asia/Shanghai:20261214T090000\nRRULE:FREQ=YEARLY;BYWEEKNO=20' })).toBe(
      '自定义',
    );
    expect(rule({ kind: 'every', everySeconds: 3600 })).toBe('每 1 小时');
    expect(rule({ kind: 'every', everySeconds: 900 })).toBe('每 15 分钟');
    expect(rule({ kind: 'daily', time: '08:30' })).toBe('每天 08:30');
    expect(rule({ kind: 'weekly', time: '09:00', weekdays: [1, 5] })).toBe('每周一、五 09:00');
    expect(rule({ kind: 'cron', expression: '0 9 * * 1' })).toBe('自定义（0 9 * * 1）');
    expect(rule({ kind: 'at' })).toBe('一次');
  });
});

describe('时刻按任务自己的时区写', () => {
  it('和「多久一次」同一个时区：RRULE 取 TZID，别的种类取 time_zone，都没有用浏览器的', () => {
    const now = new Date('2026-12-11T00:00:00Z');
    const weekly = {
      kind: 'rrule',
      rrule: 'DTSTART;TZID=Asia/Shanghai:20261214T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO',
    };
    expect(formatWhen('2026-12-14T01:00:00.000Z', zoneOf(weekly), now)).toBe('12-14 周一 09:00');
    expect(
      formatWhen('2027-01-01T01:00:00.000Z', zoneOf({ kind: 'daily', timeZone: 'Asia/Shanghai' }), now),
    ).toBe('2027-01-01 周五 09:00');
    expect(zoneOf({ kind: 'every' })).toBeUndefined();
    expect(formatWhen(null, undefined, now)).toBe('—');
  });
});

describe('定时任务页', () => {
  it('按状态分开列，写下次几点、上次结果、结果发到哪；立即运行、暂停、删除交给服务端', async () => {
    const calls = routeFetch({
      [`GET ${URL}`]: jsonResponse({
        items: [
          task('t1'),
          task('t2', {
            title: '合同到期检查',
            status: 'paused',
            conversation_id: 'c_gone',
            conversation_title: null,
            conversation_gone: true,
            last_delivered_at: null,
          }),
          task('t3', { title: '差旅标准变化提醒', running: true }),
        ],
      }),
      [`POST ${URL}/t1/run`]: jsonResponse(task('t1')),
      [`POST ${URL}/t1/pause`]: jsonResponse(task('t1', { status: 'paused' })),
      [`DELETE ${URL}/t1`]: new Response(null, { status: 204 }),
    });
    renderWithApp(<SchedulesPage />);
    const row = (await screen.findByText('部门周报汇总')).closest('tr') as HTMLElement;
    expect(within(row).getByText('每周一 09:00')).toBeInTheDocument();
    expect(within(row).getByRole('link', { name: '对话「部门周报」' })).toHaveAttribute('href', '/chat/c1');
    expect(screen.getByRole('radio', { name: '进行中 2' })).toBeInTheDocument();
    const busy = screen.getByText('差旅标准变化提醒').closest('tr') as HTMLElement;
    expect(within(busy).getByText('正在执行')).toBeInTheDocument();
    expect(within(busy).getByRole('button', { name: '立即运行' })).toBeDisabled();

    await userEvent.click(within(row).getByRole('button', { name: '立即运行' }));
    await waitFor(() => expect(calls.find('POST', `${URL}/t1/run`)).toHaveLength(1));
    await userEvent.click(within(row).getByRole('button', { name: '暂停' }));
    await waitFor(() => expect(calls.find('POST', `${URL}/t1/pause`)).toHaveLength(1));
    await userEvent.click(within(row).getByRole('button', { name: /更多操作/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
    const confirm = await screen.findByRole('dialog');
    await userEvent.click(within(confirm).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(calls.find('DELETE', `${URL}/t1`)).toHaveLength(1));

    await userEvent.click(screen.getByRole('radio', { name: '已暂停 1' }));
    const gone = (await screen.findByText('合同到期检查')).closest('tr') as HTMLElement;
    expect(within(gone).getByText('发起的对话已删除，到点投不出去，可以删掉')).toBeInTheDocument();
  });

  it('侧栏入口：建过任务的人才有', async () => {
    routeFetch({ [`GET ${URL}`]: jsonResponse({ items: [] }) });
    const empty = renderWithApp(<SidebarMenu collapsed={false} />);
    expect(await screen.findByRole('link', { name: '技能' })).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByRole('link', { name: /定时任务/ })).toBeNull();
    empty.unmount();
    vi.unstubAllGlobals();
    routeFetch({ [`GET ${URL}`]: jsonResponse({ items: [task('t1')] }) });
    renderWithApp(<SidebarMenu collapsed={false} />);
    expect(await screen.findByRole('link', { name: /定时任务/ })).toHaveAttribute('href', '/schedules');
  });
});
