/**
 * 插件页「我的插件」：自己装的个人插件（上传的、创造模式做的），只有自己能用，只给桌面端的本机对话用（在他自己的电脑上跑；
 * 只有一个共享宿主，云端对话里没有个人插件）。上沿「上传插件」，扩展加的「创建插件」（插槽 plugins.actions，开一段创造模式的
 * 对话）；卡片上「修改」也是扩展加的（plugins.item.actions）。这里开不了本机对话（网页、手机），或空间不让给本机对话装，
 * 就没有上传入口，写明原因；在桌面端装过的照样列出来。
 */
import { Fragment, useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { readableError } from '../../api/http';
import { uploadMyPlugin, type PluginTarget } from '../../api/plugins';
import { slotItems } from '../../slots/registry';
import { CapabilityGrid } from '../../ui/CapabilityCard';
import { Empty } from '../../ui/Empty';
import { SearchInput } from '../../ui/SearchInput';
import { Skeleton } from '../../ui/Skeleton';
import { toast } from '../../ui/toastStore';
import { Toolbar } from '../admin/AdminPage';
import { UploadDialog } from '../admin/plugins/UploadDialog';
import { PluginCard } from './PluginCard';
import { matches, usePluginRows } from './rows';

export function MyPlugins() {
  const { pending, error, rows, uploads, refresh } = usePluginRows();
  const [keyword, setKeyword] = useState('');
  const [uploading, setUploading] = useState(false);
  if (pending || !uploads) return <Skeleton rows={4} />;
  if (error)
    return <p className="kw-secondary-text">{readableError(error, '插件没有加载出来，请稍后刷新')}</p>;
  // 只装给本机对话：这里要能开本机对话（桌面端登记了在用户电脑上执行的来源），空间也要允许
  const onDevice = slotItems('chat.sources').some((source) => !source.server);
  const offered: readonly PluginTarget[] = uploads.canInstallDevice && onDevice ? ['device'] : [];
  const canInstall = uploads.canInstall && offered.length > 0;
  const mine = rows.filter((row) => row.source === 'personal');
  const shown = mine.filter((row) => matches(row, keyword));
  return (
    <>
      <Toolbar
        left={<SearchInput placeholder="搜索我的插件" value={keyword} onChange={setKeyword} />}
        right={
          canInstall ? (
            <>
              <Button color="secondary" variant="outline" onClick={() => setUploading(true)}>
                上传插件
              </Button>
              {/* 扩展的按钮（例如「创建插件」）：在哪能用（云端、本机）由扩展自己判断 */}
              {slotItems('plugins.actions').map((item, index) => (
                <Fragment key={index}>{item.children}</Fragment>
              ))}
            </>
          ) : undefined
        }
      />
      {shown.length > 0 ? (
        <CapabilityGrid>
          {shown.map((row) => (
            <PluginCard key={row.id} row={row} mine onChanged={refresh} />
          ))}
        </CapabilityGrid>
      ) : (
        <Empty
          title={mine.length > 0 ? '没有找到匹配的插件' : '还没有自己的插件'}
          description={
            mine.length > 0
              ? undefined
              : canInstall
                ? '上传一个插件包，或者让智能体做一个；只有你自己能用，好用的话可以提交到空间。'
                : !onDevice
                  ? '个人插件在桌面端的本机对话里用，请在桌面端安装。'
                  : '这个空间没有开放成员自己安装插件。'
          }
        />
      )}
      {uploading ? (
        <UploadDialog
          title="上传个人插件"
          targets={offered}
          onUpload={async (archive, targets) => {
            await uploadMyPlugin(archive, targets);
            await refresh();
            toast.success('已上传并开启，本机对话里新开的对话生效');
          }}
          onClose={() => setUploading(false)}
        />
      ) : null}
    </>
  );
}
