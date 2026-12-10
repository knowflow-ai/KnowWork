/**
 * 机器人的就绪检查：齐了、还缺什么（每条带去处理的链接）、查不出来。渠道（server 的 channels/readiness.py）和个人助理
 * （assistant/，官方飞书连接器的检查换成同样的话）共用：调用方给查询键和查法（ReadinessCheck）。
 * 照 DSH 官方机器人页的「检查配置」：建好机器人以后自动查一次（ChannelDialog 的最后一步、接到飞书的最后一步），列表上也能随时再查。
 * 正在连接（retry）时每隔几秒自动再查。
 */
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { useQuery } from '@tanstack/react-query';
import { type Readiness, type ReadinessIssue } from '../../../api/channels';
import { Dialog, DialogActions } from '../../../ui/Dialog';
import { Skeleton } from '../../../ui/Skeleton';
import { StatusDot } from '../../../ui/StatusDot';
import type { ReadinessCheck } from './readinessCheck';

const RETRY_MS = 3000;

function useReadiness({ queryKey, check }: ReadinessCheck) {
  return useQuery({
    queryKey,
    queryFn: check,
    refetchInterval: (query) => (query.state.data?.retry ? RETRY_MS : false),
    gcTime: 0,
  });
}

function IssueItem({ issue }: { readonly issue: ReadinessIssue }) {
  return (
    <li className="kw-readiness-issue">
      <span>{issue.message}</span>
      {issue.items.length > 0 ? <code className="kw-readiness-items">{issue.items.join('、')}</code> : null}
      {issue.url ? (
        <a href={issue.url} target="_blank" rel="noreferrer">
          去处理
        </a>
      ) : null}
    </li>
  );
}

function Result({ result }: { readonly result: Readiness }) {
  if (result.state === 'ready') return <StatusDot tone="success">配置齐了，可以用了</StatusDot>;
  if (result.state === 'unknown')
    return (
      <StatusDot tone={result.retry ? 'processing' : 'default'}>{result.reason || '查不出来'}</StatusDot>
    );
  return (
    <>
      <StatusDot tone="warning">还缺 {result.issues.length} 项，改好以后再查一次</StatusDot>
      <ul className="kw-readiness-list">
        {result.issues.map((issue) => (
          <IssueItem key={issue.code} issue={issue} />
        ))}
      </ul>
    </>
  );
}

/** 检查结果和「再查一次」 */
export function ReadinessView({ source }: { readonly source: ReadinessCheck }) {
  const check = useReadiness(source);
  return (
    <div className="kw-readiness" aria-live="polite">
      {check.isPending ? (
        <Skeleton rows={2} />
      ) : check.isError ? (
        <StatusDot tone="error">没能检查，请稍后再查一次</StatusDot>
      ) : (
        <Result result={check.data} />
      )}
      <div>
        <Button
          color="secondary"
          variant="outline"
          size="sm"
          loading={check.isFetching}
          onClick={() => void check.refetch()}
        >
          再查一次
        </Button>
      </div>
    </div>
  );
}

/** 列表上的「检查配置」 */
export function ReadinessDialog({
  source,
  name,
  onClose,
}: {
  readonly source: ReadinessCheck;
  readonly name: string;
  readonly onClose: () => void;
}) {
  return (
    <Dialog
      title={`检查配置 · ${name}`}
      size="md"
      onClose={onClose}
      footer={<DialogActions okText="完成" onOk={onClose} />}
    >
      <ReadinessView source={source} />
    </Dialog>
  );
}
