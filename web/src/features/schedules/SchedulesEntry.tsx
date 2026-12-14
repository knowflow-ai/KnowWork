/** 使用端侧栏的「定时任务」：建过任务的人才有这一项（在对话里让智能体建）；正在看这一页时也留着 */
import { Clock } from '@openai/apps-sdk-ui/components/Icon';
import { useMatch } from 'react-router';
import { Entry } from '../../layout/SidebarEntry';
import { useMySchedules } from './queries';

export function SchedulesEntry({ collapsed }: { readonly collapsed: boolean }) {
  const here = useMatch('/schedules') !== null;
  const tasks = useMySchedules();
  if (!here && !tasks.data?.length) return null;
  return <Entry to="/schedules" icon={<Clock />} label="定时任务" collapsed={collapsed} />;
}
