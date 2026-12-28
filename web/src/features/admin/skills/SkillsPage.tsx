/**
 * 智能体与能力 → 技能：
 * - 技能：到达这个空间的都在一个列表里（SpaceSkills），管理员给每个定上不上架、给谁用、要不要默认安装；
 * - 待审核：成员从「技能 → 已安装」提交上来的，通过就是上架到市场；
 * - 企业技能：管企业技能本身（内容、发给哪些空间），扩展经插槽 admin.skills.enterprise 给，只给系统管理员；
 * - 扩展自己的页签（admin.skills.tabs）。
 * 网址里的 tab 指定打开哪一页（待办、使用端的提醒直接打开「待审核」），不认识的打开第一页。
 */
import { useSearchParams } from 'react-router';
import { slotItems } from '../../../slots/registry';
import { Tabs } from '../../../ui/Tabs';
import { useIsSystemAdmin } from '../../brand/queries';
import { AdminPage } from '../AdminPage';
import { PendingSubmissions } from './PendingSubmissions';
import { usePendingSubmissions } from './queries';
import { SpaceSkills } from './SpaceSkills';

export default function SkillsPage() {
  const [params, setParams] = useSearchParams();
  const count = usePendingSubmissions().data?.length ?? 0;
  const isSystemAdmin = useIsSystemAdmin().data === true;
  const [enterprise] = slotItems('admin.skills.enterprise');
  const items = [
    { key: 'skills', label: '技能', children: <SpaceSkills /> },
    {
      key: 'pending',
      label: count > 0 ? `待审核（${count}）` : '待审核',
      children: <PendingSubmissions />,
    },
    ...(isSystemAdmin && enterprise
      ? [{ key: 'enterprise', label: '企业技能', children: enterprise.children }]
      : []),
    ...slotItems('admin.skills.tabs'),
  ];
  const value = items.find((item) => item.key === params.get('tab'))?.key ?? 'skills';
  return (
    <AdminPage title="技能" description="决定市场里有哪些技能、给谁用，哪些默认装好。">
      <Tabs items={items} value={value} onChange={(tab) => setParams({ tab }, { replace: true })} />
    </AdminPage>
  );
}
