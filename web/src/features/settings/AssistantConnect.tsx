/**
 * 个人助理「接到飞书」的两种方式（AssistantTab.tsx 打开）：
 * - 扫码创建新应用（推荐）：同渠道的扫码步骤 ScanSteps，扫码的人就是主人，建好后自动检查配置；
 * - 填已有应用的凭据：照 DSH 官方机器人页的「使用已有凭据」填 App ID 和 App Secret。官方这样建的机器人不知道主人是谁，
 *   所以先待绑定、谁的消息都不理，页面给一个 6 位绑定码，主人在飞书里私聊机器人发这个码认领（宿主 multi-user/im-binding.mjs）。
 *   等认领时轮询列表，认好了就换成「已绑定」；同时显示检查配置，应用没发布、收不到私聊消息这类问题一眼能看到。
 * 列表里待绑定的那一行也能打开绑定这一步（BindDialog），重新生成绑定码。使用端的状态只写文字不上色（界面规范 2.11）。
 */
import { useEffect, useMemo, useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Input } from '@openai/apps-sdk-ui/components/Input';
import { RadioGroup } from '@openai/apps-sdk-ui/components/RadioGroup';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  cancelAssistantScan,
  connectExistingAssistant,
  fetchMyAssistants,
  getAssistantScan,
  renewAssistantBinding,
  startAssistantScan,
  type AssistantBinding,
  type AssistantBot,
  type AssistantScan,
} from '../../api/assistant';
import { readableError } from '../../api/http';
import { Dialog, DialogActions } from '../../ui/Dialog';
import { Field } from '../../ui/Field';
import { StatusDot } from '../../ui/StatusDot';
import { toast } from '../../ui/toastStore';
import { ScanSteps, VisibilityHint } from '../admin/channels/FeishuScan';
import { SCAN_ENDED, type ScanProgress, type ScanSource } from '../admin/channels/scan';
import { ReadinessView } from '../admin/channels/Readiness';
import { MY_ASSISTANTS, myCheck } from './assistantQueries';

const POLL_MS = 2000;

function scanProgress(scan: AssistantScan): ScanProgress {
  return {
    id: scan.id,
    phase: scan.state === 'done' ? 'done' : scan.state === 'waiting' ? 'waiting' : 'ended',
    url: scan.url,
    code: scan.code,
    result: scan.botId,
    // 官方的原因是英文，按错误码说给人听；放弃的不再提示
    ended:
      scan.state === 'cancelled'
        ? '已放弃这次扫码'
        : (SCAN_ENDED[scan.errorCode] ?? '飞书注册出错了，请重试'),
  };
}

/** 绑定码到期时翻一次（不用每秒刷新）；换了新码自然不算过期 */
function useExpired(binding: AssistantBinding | null): boolean {
  const [expiredOne, setExpiredOne] = useState<AssistantBinding | null>(null);
  useEffect(() => {
    if (binding === null) return undefined;
    const timer = setTimeout(() => setExpiredOne(binding), Math.max(0, binding.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [binding]);
  return binding !== null && expiredOne === binding;
}

/**
 * 认主人这一步：显示绑定码，等主人在飞书里私聊发过来；认好了说一声。没有码（从列表打开）时先点「生成绑定码」。
 * 检查配置一直显示在下面：应用没发布、没订阅消息事件时，私聊根本发不到机器人。
 */
export function BindingSteps({
  bot,
  initial,
}: {
  readonly bot: Pick<AssistantBot, 'id' | 'label' | 'appId'>;
  readonly initial: AssistantBinding | null;
}) {
  const [binding, setBinding] = useState<AssistantBinding | null>(initial);
  const [renewing, setRenewing] = useState(false);
  const expired = useExpired(binding);
  const mine = useQuery({
    queryKey: MY_ASSISTANTS,
    queryFn: fetchMyAssistants,
    refetchInterval: (query) =>
      query.state.data?.bots.find((item) => item.id === bot.id)?.bound ? false : POLL_MS,
  });
  const bound = mine.data?.bots.find((item) => item.id === bot.id)?.bound ?? false;
  const renew = async () => {
    setRenewing(true);
    try {
      setBinding(await renewAssistantBinding(bot.id));
    } catch (error) {
      toast.error(readableError(error, '没能生成绑定码，请稍后再试'));
    } finally {
      setRenewing(false);
    }
  };
  return (
    <div className="kw-feishu-scan-done">
      {bound ? (
        <p>已绑定好了，以后它只听你的。去飞书里给它发一句话试试。</p>
      ) : (
        <>
          <p>
            最后一步，让它认你当主人：在飞书里找到「{bot.label}」对应的机器人，私聊发下面这 6 位数字。
            发之前它谁的消息都不理。
          </p>
          {binding && !expired ? (
            <>
              <div className="kw-assistant-code kw-num" aria-label="绑定码">
                {binding.code}
              </div>
              <p className="kw-secondary-text">10 分钟内有效，输错 5 次作废。等你在飞书里发过来……</p>
            </>
          ) : (
            <p className="kw-secondary-text">
              {binding ? '绑定码过期了，重新生成一个。' : '先生成一个绑定码。'}
            </p>
          )}
          <Button
            color="secondary"
            variant="outline"
            size="sm"
            loading={renewing}
            onClick={() => void renew()}
          >
            {binding ? '重新生成绑定码' : '生成绑定码'}
          </Button>
        </>
      )}
      <ReadinessView source={myCheck(bot.id)} />
    </div>
  );
}

interface Credentials {
  readonly appId: string;
  readonly appSecret: string;
}

/** 填已有应用的凭据（提交按钮在对话框底部） */
function ExistingApp({
  value,
  onChange,
}: {
  readonly value: Credentials;
  readonly onChange: (next: Credentials) => void;
}) {
  return (
    <>
      <p className="kw-secondary-text">
        在飞书开发者后台打开这个应用，「凭证与基础信息」里复制 App ID 和 App
        Secret。接好后要你在飞书里私聊它发一个绑定码， 它才认你当主人。
      </p>
      <Field label="App ID">
        {(id) => (
          <Input
            id={id}
            value={value.appId}
            maxLength={128}
            placeholder="cli_ 开头"
            onChange={(event) => onChange({ ...value, appId: event.target.value })}
          />
        )}
      </Field>
      <Field label="App Secret" help="只用来连飞书，保存后不再显示">
        {(id) => (
          <Input
            id={id}
            type="password"
            autoComplete="new-password"
            value={value.appSecret}
            onChange={(event) => onChange({ ...value, appSecret: event.target.value })}
          />
        )}
      </Field>
    </>
  );
}

type Mode = 'scan' | 'existing';

export function ConnectDialog({
  label,
  bots,
  onClose,
}: {
  readonly label: string;
  readonly bots: readonly AssistantBot[];
  readonly onClose: () => void;
}) {
  const client = useQueryClient();
  const [mode, setMode] = useState<Mode>('scan');
  const [credentials, setCredentials] = useState<Credentials>({ appId: '', appSecret: '' });
  const [saving, setSaving] = useState(false);
  const [created, setCreated] = useState<{ bot: AssistantBot; binding: AssistantBinding } | null>(null);
  const filling = mode === 'existing' && created === null;
  const connect = async () => {
    if (!credentials.appId.trim() || !credentials.appSecret.trim()) {
      toast.warning('请填 App ID 和 App Secret');
      return;
    }
    setSaving(true);
    try {
      const { bot, binding } = await connectExistingAssistant({
        label,
        appId: credentials.appId.trim(),
        appSecret: credentials.appSecret,
      });
      await client.invalidateQueries({ queryKey: MY_ASSISTANTS });
      if (bot) setCreated({ bot, binding });
    } catch (error) {
      toast.error(readableError(error, '没能接入，请检查后重试'));
    } finally {
      setSaving(false);
    }
  };
  const source = useMemo<ScanSource>(
    () => ({
      queryKey: [...MY_ASSISTANTS, 'scan'],
      start: async () => scanProgress(await startAssistantScan(label)),
      poll: async (id) => scanProgress(await getAssistantScan(id)),
      cancel: cancelAssistantScan,
    }),
    [label],
  );
  return (
    <Dialog
      title="接到飞书"
      size="md"
      onClose={onClose}
      onSubmit={filling ? () => void connect() : undefined}
      footer={
        filling ? (
          <DialogActions okText="接入" loading={saving} onCancel={onClose} />
        ) : (
          <DialogActions okText="完成" onOk={onClose} />
        )
      }
    >
      <p className="kw-secondary-text">
        把「{label}」接进飞书。它只听你的：在飞书里私聊它，或在群里 @
        它吩咐事，它用你的权限去做，做过的事都在网页上的「个人助理（飞书）」对话里。群里别人 @ 它，它不理。
      </p>
      {created ? (
        <BindingSteps bot={created.bot} initial={created.binding} />
      ) : (
        <>
          <Field label="接入方式">
            <RadioGroup<Mode> aria-label="接入方式" direction="row" value={mode} onChange={setMode}>
              <RadioGroup.Item value="scan">扫码创建新应用（推荐）</RadioGroup.Item>
              <RadioGroup.Item value="existing">填已有应用的凭据</RadioGroup.Item>
            </RadioGroup>
          </Field>
          {mode === 'scan' ? (
            <ScanSteps
              source={source}
              onDone={() => void client.invalidateQueries({ queryKey: MY_ASSISTANTS })}
              done={(item) => {
                const appId = bots.find((bot) => bot.id === item.result)?.appId;
                return (
                  <div className="kw-feishu-scan-done">
                    <StatusDot tone="success">已接好，去飞书里给它发一句话试试</StatusDot>
                    {appId ? (
                      <VisibilityHint
                        appId={appId}
                        after="把可用范围改成要拉它进的群里的人（或全员），再发布一个版本，才能把它拉进群。"
                      />
                    ) : null}
                    <ReadinessView source={myCheck(item.result)} />
                  </div>
                );
              }}
            />
          ) : (
            <ExistingApp value={credentials} onChange={setCredentials} />
          )}
        </>
      )}
    </Dialog>
  );
}

/** 列表里待绑定的那一行：打开绑定这一步，先生成绑定码 */
export function BindDialog({ bot, onClose }: { readonly bot: AssistantBot; readonly onClose: () => void }) {
  return (
    <Dialog
      title={`绑定「${bot.label}」`}
      size="md"
      onClose={onClose}
      footer={<DialogActions okText="完成" onOk={onClose} />}
    >
      <BindingSteps bot={bot} initial={null} />
    </Dialog>
  );
}
