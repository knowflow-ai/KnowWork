/**
 * 侧栏里的一条会话：点击进入；悬停出现「更多」，可标已读或未读、改名、删除（删除需确认）。照 ChatGPT 只写标题、不带图标。
 * 标题后面是会话状态（2026-12-11 设计稿，数据见服务端 conversations/states.py）：在跑转圈，停下来等人写「待确认」「待回答」，
 * 有没看过的回答标题加粗、后面一个点，最近一轮失败了是红点。
 */
import { useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { CheckCircle, DotsHorizontal, EditPencil, Mail, Trash } from '@openai/apps-sdk-ui/components/Icon';
import { Input } from '@openai/apps-sdk-ui/components/Input';
import { Menu } from '@openai/apps-sdk-ui/components/Menu';
import { NavLink, useMatch, useNavigate } from 'react-router';
import {
  DEVICE_SOURCE,
  MAX_TITLE_LENGTH,
  validateTitle,
  type ConversationSummary,
} from '../../api/conversations';
import { readableError } from '../../api/http';
import { slotItems } from '../../slots/registry';
import { confirm } from '../../ui/confirmStore';
import { Dialog, DialogActions } from '../../ui/Dialog';
import { Field } from '../../ui/Field';
import { toast } from '../../ui/toastStore';
import { useDeleteConversation, useMarkConversation, useRenameConversation } from './queries';

const linkClass =
  (unread: boolean) =>
  ({ isActive }: { isActive: boolean }) =>
    `kw-sidebar-link${isActive ? ' is-active' : ''}${unread ? ' is-unread' : ''}`;

const WAITING_TEXT = { approval: '待确认', input: '待回答' } as const;

/** 标题后面的状态：等人优先于在跑，失败优先于没看过 */
function StatusMark({ item }: { readonly item: ConversationSummary }) {
  if (item.waiting) return <span className="kw-conversation-waiting">{WAITING_TEXT[item.waiting]}</span>;
  if (item.running) {
    return (
      <svg className="kw-conversation-spinner" viewBox="0 0 24 24" role="img" aria-label="正在运行">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 3a9 9 0 0 1 9 9" />
      </svg>
    );
  }
  if (item.failed) return <span className="kw-conversation-dot is-failed" role="img" aria-label="执行出错" />;
  if (item.unread) return <span className="kw-conversation-dot" role="img" aria-label="有新结果" />;
  return null;
}

function RenameDialog({
  item,
  onClose,
}: {
  readonly item: ConversationSummary;
  readonly onClose: () => void;
}) {
  const rename = useRenameConversation();
  const [title, setTitle] = useState(item.title);
  const [problem, setProblem] = useState<string>();
  const submit = async () => {
    const invalid = validateTitle(title);
    setProblem(invalid ?? undefined);
    if (invalid) return;
    try {
      await rename.mutateAsync({ id: item.id, title });
      onClose();
    } catch (error) {
      toast.error(readableError(error, '没能改名，请稍后重试'));
    }
  };
  return (
    <Dialog
      title="重命名对话"
      onClose={onClose}
      onSubmit={() => void submit()}
      footer={<DialogActions okText="保存" loading={rename.isPending} onCancel={onClose} />}
    >
      <Field label="名称" error={problem}>
        {(id) => (
          <Input
            id={id}
            value={title}
            maxLength={MAX_TITLE_LENGTH}
            invalid={Boolean(problem)}
            onChange={(e) => setTitle(e.target.value)}
            autoFocus
          />
        )}
      </Field>
    </Dialog>
  );
}

/** 标题后面的来源标记：IM 机器人里私聊来的对话标平台（IM 认人，会话记在本人名下）；在用户设备上执行的标「本机」 */
const SOURCES: Readonly<Record<string, string>> = {
  wecom: '企业微信',
  feishu: '飞书',
  dingtalk: '钉钉',
  [DEVICE_SOURCE]: '本机',
};

/**
 * showSource：标题后面写来源小字（「本机」「企业微信」），带会话预设的写预设的名字（例如「创造模式」，扩展在 chat.presets 登记的）；
 * 分组里已经说明了来源的（例如桌面端的工作区）不写
 */
export function ConversationItem({
  item,
  showSource = true,
}: {
  readonly item: ConversationSummary;
  readonly showSource?: boolean;
}) {
  const navigate = useNavigate();
  const remove = useDeleteConversation();
  const mark = useMarkConversation();
  const [renaming, setRenaming] = useState(false);
  const to = `/chat/${encodeURIComponent(item.id)}`;
  const isCurrent = useMatch(to) !== null;
  const title = item.title || '未命名对话';

  const confirmDelete = async () => {
    const ok = await confirm({
      title: `删除对话「${title}」？`,
      description: '删除后对话内容与执行记录都无法恢复。',
      okText: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await remove.mutateAsync(item.id);
      if (isCurrent) navigate('/chat', { replace: true });
    } catch (error) {
      toast.error(readableError(error, '没能删除，请稍后重试'));
    }
  };

  const sourceMark =
    SOURCES[item.source] ??
    (item.preset ? slotItems('chat.presets').find((preset) => preset.key === item.preset)?.label : undefined);
  return (
    <div className="kw-conversation-item">
      <NavLink to={to} className={linkClass(item.unread)} title={title}>
        <span className="kw-ellipsis">{title}</span>
        {showSource && sourceMark ? <span className="kw-conversation-source">{sourceMark}</span> : null}
        <StatusMark item={item} />
      </NavLink>
      <Menu>
        <Menu.Trigger>
          <Button
            color="secondary"
            variant="ghost"
            size="sm"
            uniform
            className="kw-conversation-more"
            aria-label={`更多操作：${title}`}
          >
            <DotsHorizontal />
          </Button>
        </Menu.Trigger>
        <Menu.Content align="start" minWidth={160}>
          <Menu.Item onSelect={() => mark.mutate({ id: item.id, unread: !item.unread })}>
            {item.unread ? <CheckCircle /> : <Mail />}
            {item.unread ? '标为已读' : '标为未读'}
          </Menu.Item>
          <Menu.Item onSelect={() => setRenaming(true)}>
            <EditPencil />
            重命名
          </Menu.Item>
          <Menu.Item className="kw-menu-danger" onSelect={() => void confirmDelete()}>
            <Trash />
            删除
          </Menu.Item>
        </Menu.Content>
      </Menu>
      {renaming ? <RenameDialog item={item} onClose={() => setRenaming(false)} /> : null}
    </div>
  );
}
