/** 技能管理。保留企业技能与扩展页签，旧审核链接继续直达发布审核。 */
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
    { key: 'skills', label: '技能列表', children: <SpaceSkills /> },
    {
      key: 'pending',
      label: count > 0 ? `发布审核（${count} 个待审核）` : '发布审核',
      children: <PendingSubmissions />,
    },
    ...(isSystemAdmin && enterprise
      ? [{ key: 'enterprise', label: '企业技能', children: enterprise.children }]
      : []),
    ...slotItems('admin.skills.tabs'),
  ];
  const value = items.find((item) => item.key === params.get('tab'))?.key ?? 'skills';
  return (
    <AdminPage title="技能管理" description="管理技能版本、成员使用范围和分发方式。">
      <Tabs items={items} value={value} onChange={(tab) => setParams({ tab }, { replace: true })} />
    </AdminPage>
  );
}
