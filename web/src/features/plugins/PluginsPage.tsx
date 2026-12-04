/**
 * 「插件」页（使用端，从侧栏主菜单进来，和「技能」并列；原来在个人设置的「我的插件」）：
 * 「可以用的」列出管理员给的和自己装的、各自开关；「我的插件」管理自己装的（上传、创建、修改、提交到空间、删除）。
 * 卡片式照设计稿（ui/CapabilityCard，技能页同一套）。网址里的 tab 指定打开哪一页，切换时跟着改；不认识的打开第一页。
 */
import { useSearchParams } from 'react-router';
import { Tabs } from '../../ui/Tabs';
import { AdminPage } from '../admin/AdminPage';
import { AvailablePlugins } from './AvailablePlugins';
import { MyPlugins } from './MyPlugins';

export default function PluginsPage() {
  const [params, setParams] = useSearchParams();
  const items = [
    { key: 'available', label: '可以用的', children: <AvailablePlugins /> },
    { key: 'mine', label: '我的插件', children: <MyPlugins /> },
  ];
  const value = items.find((item) => item.key === params.get('tab'))?.key ?? 'available';
  return (
    <AdminPage
      title="插件"
      description="插件给智能体添上新的工具，有的还带自己的界面。在对话里点输入框的「+」打开插件的界面。"
    >
      <Tabs items={items} value={value} onChange={(tab) => setParams({ tab }, { replace: true })} />
    </AdminPage>
  );
}
