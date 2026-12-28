/** 插件的整页、右侧标签画不出来时：还在加载的先占位；停用了、没能起来的说明原因。 */
import { Plugin } from '@openai/apps-sdk-ui/components/Icon';
import { Empty } from '../../ui/Empty';
import { Skeleton } from '../../ui/Skeleton';
import { usePluginPages } from './store';

export function PluginGone() {
  const { loading, failures } = usePluginPages();
  if (loading) return <Skeleton rows={6} className="kw-page-state" />;
  return (
    <Empty
      area
      icon={<Plugin />}
      title="这个页面现在打不开"
      description={
        failures.length > 0
          ? failures.map(({ title, reason }) => `「${title}」${reason}`).join('；')
          : '它所在的插件停用了，或没有对你开放'
      }
    />
  );
}
