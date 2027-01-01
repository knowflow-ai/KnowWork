/**
 * 成员插件：提交上来等审核的排最前（通过并上架，或写明原因退回，提交人在插件页看得到），下面是成员自己装的，再下面是规则。
 * 自己装的只有本人用，管理员不替他开关；不想让某个插件生效就把包名加进禁用清单。
 */
import { useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Switch } from '@openai/apps-sdk-ui/components/Switch';
import { savePluginSettings, type PluginSettings, type UploadedPlugin } from '../../../api/plugins';
import { memberLabel } from '../../../api/workspace';
import { currentWorkspaceId } from '../../../stores/workspace';
import { CapabilitySection } from '../../../ui/CapabilityCard';
import { SettingList, SettingRow } from '../../../ui/SettingRow';
import { Table, type Column } from '../../../ui/Table';
import { pluginTitle } from '../../plugins/title';
import { RowActions } from '../common';
import { useMembers } from '../queries';
import { useAction } from '../useAction';
import { ApproveDialog } from './ApproveDialog';
import { BlockedDialog } from './BlockedDialog';
import { uploadDetailView } from './detailView';
import { capabilitiesText, pageFacts } from './labels';
import { CapabilityCell } from '../../capabilities/CapabilityCell';
import { PluginDetail } from './PluginDetail';
import { uploadsKey } from './queries';
import { RejectDialog } from './RejectDialog';
import { TrialNote } from './TrialNote';

const titleOf = (plugin: UploadedPlugin) => pluginTitle(plugin);

/** 名字下面写明的管理员处理结果 */
function handledText(plugin: UploadedPlugin): string | undefined {
  if (plugin.blocked) return '已停用';
  return plugin.rejection && !plugin.submitted ? '提交已退回' : undefined;
}

function Rules({
  settings,
  pending,
  onSave,
}: {
  readonly settings: PluginSettings;
  readonly pending: boolean;
  readonly onSave: (next: PluginSettings) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  return (
    <section className="kw-cap-section" aria-label="规则">
      <h2>规则</h2>
      <SettingList className="kw-plugin-settings">
        <SettingRow
          title="允许成员自己安装插件"
          description="仅本人在桌面端使用。插件能读写本机文件、执行命令，没有容器隔离。关掉以后已经装的也停用。"
        >
          {(id) => (
            <Switch
              id={id}
              checked={settings.allowPersonal}
              disabled={pending}
              onCheckedChange={(allowPersonal) => void onSave({ ...settings, allowPersonal })}
            />
          )}
        </SettingRow>
        <SettingRow title="禁用清单" description="写包名，成员装不上，装着的停用。">
          <Button color="secondary" variant="outline" size="sm" onClick={() => setEditing(true)}>
            编辑（{settings.blocked.length}）
          </Button>
        </SettingRow>
      </SettingList>
      {editing ? (
        <BlockedDialog
          blocked={settings.blocked}
          pending={pending}
          onSave={(blocked) => onSave({ ...settings, blocked })}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </section>
  );
}

export function MemberPlugins({
  review,
  cloudAvailable,
  plugins,
  shared,
  settings,
  loading,
}: {
  readonly review: boolean;
  readonly cloudAvailable: boolean;
  readonly plugins: readonly UploadedPlugin[];
  /** 空间插件：审核时看有没有同名的（有就是升级） */
  readonly shared: readonly UploadedPlugin[];
  readonly settings: PluginSettings;
  readonly loading: boolean;
}) {
  const members = useMembers();
  const invalidate = [uploadsKey(currentWorkspaceId())];
  const save = useAction((next: PluginSettings) => savePluginSettings(next), {
    invalidate,
    success: '已保存',
    failure: '没能保存，请稍后重试',
  });
  const [viewing, setViewing] = useState<UploadedPlugin>();
  const [approving, setApproving] = useState<UploadedPlugin>();
  const [rejecting, setRejecting] = useState<UploadedPlugin>();
  const nameOf = (userId: string) => {
    const member = members.data?.find((m) => m.userId === userId);
    return member ? memberLabel(member) : userId;
  };
  const block = (name: string, on: boolean) => {
    const others = settings.blocked.filter((item) => item !== name);
    void save.run({ ...settings, blocked: on ? [...others, name] : others });
  };
  const columns = (
    who: string,
    width: number,
    actions: Column<UploadedPlugin>['render'],
  ): readonly Column<UploadedPlugin>[] => [
    {
      key: 'name',
      title: '插件',
      render: (p) => (
        <CapabilityCell
          title={titleOf(p)}
          facts={[p.version, handledText(p)]}
          description={p.description}
          note={<TrialNote plugin={p} />}
          onOpen={() => setViewing(p)}
        />
      ),
    },
    { key: 'owner', title: who, width: 160, ellipsis: true, render: (p) => nameOf(p.owner) },
    {
      key: 'capabilities',
      title: '用到的能力',
      width: 240,
      // 还在下载的没检查过，不能写成「没有发现」
      render: (p) => (p.fetching ? '下载后检查' : capabilitiesText(p.capabilities)),
    },
    { key: 'actions', title: '操作', width, render: actions },
  ];
  const waiting = plugins.filter((plugin) => plugin.submitted);
  const own = plugins.filter((plugin) => !plugin.submitted);
  return (
    <>
      {review ? (
        <CapabilitySection title="待审核" count={waiting.length}>
          <Table<UploadedPlugin>
            rowKey={(p) => p.id}
            columns={columns('提交人', 200, (p) => (
              <span className="kw-row-actions">
                <Button color="primary" size="sm" onClick={() => setApproving(p)}>
                  通过并上架
                </Button>
                <Button color="secondary" variant="outline" size="sm" onClick={() => setRejecting(p)}>
                  退回
                </Button>
              </span>
            ))}
            rows={waiting}
            empty="暂时没有待审核的插件"
            minWidth={900}
            loading={loading}
          />
        </CapabilitySection>
      ) : (
        <>
          <Rules settings={settings} pending={save.pending} onSave={save.run} />
          <CapabilitySection title="成员自己装的" count={own.length}>
            <Table<UploadedPlugin>
              rowKey={(p) => p.id}
              columns={columns('成员', 150, (p) => (
                <RowActions
                  actions={[
                    p.blocked && settings.blocked.includes(p.name)
                      ? { key: 'unblock', label: '移出禁用清单', onClick: () => block(p.name, false) }
                      : {
                          key: 'block',
                          label: '加进禁用清单',
                          danger: true,
                          confirm: `把「${titleOf(p)}」加进禁用清单？所有成员自己装的这个插件都停用`,
                          onClick: () => block(p.name, true),
                        },
                  ]}
                />
              ))}
              rows={own}
              minWidth={900}
              loading={loading}
              empty="还没有成员自己装插件"
            />
          </CapabilitySection>
        </>
      )}
      {approving ? (
        <ApproveDialog
          plugin={approving}
          cloudAvailable={cloudAvailable}
          current={shared.find((plugin) => plugin.name === approving.name)}
          onClose={() => setApproving(undefined)}
        />
      ) : null}
      {rejecting ? <RejectDialog plugin={rejecting} onClose={() => setRejecting(undefined)} /> : null}
      {viewing ? (
        <PluginDetail
          view={uploadDetailView(
            viewing,
            [
              { key: 'source', label: '来源', value: `${nameOf(viewing.owner)} 自己装的` },
              {
                key: 'capabilities',
                label: '用到的能力',
                value: capabilitiesText(viewing.capabilities),
              },
              // 个人插件只给本机对话用，在他自己的电脑上跑，服务端不试装
              { key: 'trial', label: '试装', value: '个人安装的插件只在自己的电脑上运行，不在服务端试装' },
              ...pageFacts(viewing),
            ],
            true,
          )}
          onClose={() => setViewing(undefined)}
        />
      ) : null}
    </>
  );
}
