/**
 * 系统设置：整套部署的系统信息（版本、授权、扩展模块）。只有系统管理员（初始化时建的账号）能进，服务端同样逐个接口判定。
 * 品牌不在这里：它是系统级插件「品牌定制」（features/admin/plugins/BrandingSettings.tsx）。
 */
import { Lock } from '@openai/apps-sdk-ui/components/Icon';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { readableError } from '../../../api/http';
import { getSystemInfo } from '../../../api/system';
import { DescriptionList } from '../../../ui/DescriptionList';
import { Empty } from '../../../ui/Empty';
import { Skeleton } from '../../../ui/Skeleton';
import { useIsSystemAdmin } from '../../brand/queries';
import { AdminPage } from '../AdminPage';

const UNKNOWN = '未知';

function SystemInfoList() {
  const info = useQuery({ queryKey: ['system', 'info'], queryFn: getSystemInfo });
  if (info.isPending) return <Skeleton rows={3} />;
  if (info.isError)
    return <p className="kw-secondary-text">{readableError(info.error, '系统信息没有加载出来')}</p>;
  return (
    <DescriptionList
      items={[
        { label: '平台版本', value: info.data.knowwork },
        { label: 'DSH 版本', value: info.data.dsh ?? UNKNOWN },
        { label: '数据库版本', value: info.data.database ?? UNKNOWN },
        ...(info.data.license ? [{ label: '授权', value: info.data.license }] : []),
        ...info.data.extensions.map((item) => ({
          label: `扩展模块 ${item.name}`,
          value: item.enabled ? '已启用' : `未启用：${item.reason ?? '原因未知'}`,
        })),
      ]}
    />
  );
}

export default function SystemPage() {
  const systemAdmin = useIsSystemAdmin();
  if (systemAdmin.isPending) return <Skeleton rows={6} className="kw-page-state" />;
  if (!systemAdmin.data) {
    return (
      <Empty
        area
        icon={<Lock />}
        title="没有权限"
        description="只有系统管理员（初始化时创建的账号）能看系统设置"
      />
    );
  }
  return (
    <AdminPage title="系统设置" description="整套部署的版本、授权和扩展模块。">
      <section className="kw-system-section" aria-label="系统信息">
        <h2>系统信息</h2>
        <SystemInfoList />
      </section>
      <p className="kw-secondary-text">
        名称、Logo、主题色在{' '}
        <Link className="kw-link" to="/admin/plugins">
          插件
        </Link>{' '}
        的「品牌定制」里配置。
      </p>
    </AdminPage>
  );
}
