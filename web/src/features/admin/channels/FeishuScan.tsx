/**
 * 飞书扫码建应用：照 DSH 官方机器人页的扫码步骤——飞书的创建页画成二维码，旁边给打开链接、复制链接（有验证码时一起给）；
 * 过期了能换一个新的；出错能重试；关掉对话框时没扫完的那次作废。渠道（server 的 channels/registrations.py，扫完只拿到 App ID，
 * 凭据留在服务端，保存渠道时带注册编号）和个人助理「接到飞书」（assistant/，宿主上的官方 IM 扫码，扫完直接建好机器人）
 * 用同一个步骤：调用方把各自的进度转成 ScanProgress，交给 ScanSteps；建好以后显示什么由调用方给。
 * 扫码建出的是飞书的「个人智能体」应用，可用范围默认只有扫码人：建好后提醒去开发者后台改（检查配置里也会提示）。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { useQuery } from '@tanstack/react-query';
import {
  cancelFeishuRegistration,
  getFeishuRegistration,
  startFeishuRegistration,
  type FeishuRegistration,
} from '../../../api/channels';
import { readableError } from '../../../api/http';
import { QrCode } from '../../../ui/QrCode';
import { StatusDot } from '../../../ui/StatusDot';
import { toast } from '../../../ui/toastStore';
import { KEYS } from '../queries';
import { SCAN_ENDED, type ScanProgress, type ScanSource } from './scan';

const POLL_MS = 2000;

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success('已复制');
  } catch {
    toast.error('没能复制，请手动选中复制');
  }
}

function Waiting({ item }: { readonly item: ScanProgress }) {
  return (
    <div className="kw-feishu-scan">
      <QrCode value={item.url} label="用飞书扫码创建应用" />
      <div className="kw-feishu-scan-side">
        <p>用飞书扫码，在飞书里确认创建。权限和事件随创建一起申请好。</p>
        {item.code ? <p className="kw-secondary-text">验证码 {item.code}</p> : null}
        <div className="kw-feishu-scan-links">
          <a href={item.url} target="_blank" rel="noreferrer">
            在浏览器里打开
          </a>
          <Button color="secondary" variant="ghost" size="sm" onClick={() => void copy(item.url)}>
            复制链接
          </Button>
        </div>
        <StatusDot tone="processing">等你扫码</StatusDot>
      </div>
    </div>
  );
}

/** 扫码这一步：建好以后调 onDone（每次扫码只调一次），并显示 done 给的内容 */
export function ScanSteps({
  source,
  onDone,
  done,
}: {
  readonly source: ScanSource;
  readonly onDone: (progress: ScanProgress) => void;
  readonly done: (progress: ScanProgress) => ReactNode;
}) {
  const [started, setStarted] = useState<ScanProgress | null>(null);
  const [starting, setStarting] = useState(false);
  const reported = useRef<string | null>(null);
  const progress = useQuery({
    queryKey: [...source.queryKey, started?.id],
    queryFn: () => source.poll(started!.id),
    enabled: started !== null,
    refetchInterval: (query) => ((query.state.data?.phase ?? 'waiting') === 'waiting' ? POLL_MS : false),
    gcTime: 0,
  });
  const item = progress.data ?? started;
  useEffect(() => {
    if (item?.phase === 'done' && reported.current !== item.id) {
      reported.current = item.id;
      onDone(item);
    }
  }, [item, onDone]);
  // 关掉对话框时没扫完的那次作废
  const open = useRef<string | null>(null);
  const waiting = item?.phase === 'waiting' ? item.id : null;
  const cancel = source.cancel;
  useEffect(() => {
    open.current = waiting;
  }, [waiting]);
  useEffect(
    () => () => {
      if (open.current) cancel(open.current).catch(() => undefined);
    },
    [cancel],
  );
  const start = async () => {
    setStarting(true);
    try {
      setStarted(await source.start());
    } catch (error) {
      toast.error(readableError(error, '没能开始扫码，请稍后再试'));
    } finally {
      setStarting(false);
    }
  };
  if (item?.phase === 'done') return <>{done(item)}</>;
  if (item?.phase === 'waiting' && item.url) return <Waiting item={item} />;
  const ended = item?.phase === 'ended' ? item.ended || '飞书注册出错了，请重试' : null;
  return (
    <div className="kw-feishu-scan-start">
      {ended ? <StatusDot tone="warning">{ended}</StatusDot> : null}
      <Button color="secondary" variant="outline" loading={starting} onClick={() => void start()}>
        {ended ? '重新扫码' : '开始扫码'}
      </Button>
    </div>
  );
}

function registrationProgress(item: FeishuRegistration): ScanProgress {
  return {
    id: item.id,
    phase: item.status === 'created' ? 'done' : item.status === 'waiting' ? 'waiting' : 'ended',
    url: item.url,
    code: '',
    result: item.appId,
    ended: SCAN_ENDED[item.status] ?? (item.error || '飞书注册出错了，请重试'),
  };
}

/** 建好后提醒改可用范围（扫码建出的个人智能体默认只有扫码人能用） */
export function VisibilityHint({ appId, after }: { readonly appId: string; readonly after: string }) {
  return (
    <p className="kw-secondary-text">
      默认只有你能用：到
      <a
        href={`https://open.feishu.cn/app/${encodeURIComponent(appId)}/version`}
        target="_blank"
        rel="noreferrer"
      >
        开发者后台
      </a>
      {after}
    </p>
  );
}

/** 渠道的扫码：onCreated 带回注册编号与 App ID */
export function FeishuScan({
  name,
  onCreated,
}: {
  readonly name: string;
  readonly onCreated: (registration: string, appId: string) => void;
}) {
  const source = useMemo<ScanSource>(
    () => ({
      queryKey: [...KEYS.channels, 'feishu-registration'],
      start: async () => registrationProgress(await startFeishuRegistration(name.trim())),
      poll: async (id) => registrationProgress(await getFeishuRegistration(id)),
      cancel: cancelFeishuRegistration,
    }),
    [name],
  );
  return (
    <ScanSteps
      source={source}
      onDone={(item) => onCreated(item.id, item.result)}
      done={(item) => (
        <div className="kw-feishu-scan-done">
          <StatusDot tone="success">已创建飞书应用 {item.result}</StatusDot>
          <VisibilityHint
            appId={item.result}
            after="把可用范围改成要用它的人或部门，再发布一个版本。保存后检查配置时也会提示。"
          />
        </div>
      )}
    />
  );
}
