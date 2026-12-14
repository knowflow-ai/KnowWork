/**
 * 总览「运行状况」：模型、后台任务、文档解析各一行，有问题的标出来并指到去处理的页面。这几项都是全平台共用、
 * 只有系统管理员能配的（接口也只给系统管理员），所以整块只给系统管理员看。
 */
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { getDocumentParser, type DocumentParser } from '../../../api/documentParser';
import { getJobsOverview, type JobsOverview } from '../../../api/jobs';
import { listModels, type Model } from '../../../api/models';
import { StatusDot, type Tone } from '../../../ui/StatusDot';

/** 对话请求的模型别名（宿主固定要这个名字） */
const DEFAULT_ALIAS = 'default';

interface Line {
  readonly key: string;
  readonly label: string;
  readonly tone: Tone;
  readonly state: string;
  readonly detail: string;
  readonly to: string;
}

const LOADING = { tone: 'default' as Tone, state: '正在查看', detail: '' };
const FAILED = { tone: 'default' as Tone, state: '没能取到', detail: '刷新页面再试一次' };

function modelLine(models: readonly Model[]): Omit<Line, 'key' | 'label' | 'to'> {
  const enabled = models.filter((m) => m.enabled);
  const counts = `${enabled.length} 个在用、${models.length - enabled.length} 个停用`;
  const fallback = enabled.find((m) => m.alias === DEFAULT_ALIAS);
  return fallback
    ? { tone: 'success', state: '正常', detail: `${counts}；默认模型 ${fallback.name}` }
    : {
        tone: 'warning',
        state: '没有默认模型',
        detail: `${counts}；对话用的是别名为 default 的模型，去添加一个`,
      };
}

function jobsLine(overview: JobsOverview): Omit<Line, 'key' | 'label' | 'to'> {
  const alive = overview.workers.filter((w) => w.alive).length;
  if (alive === 0) {
    return { tone: 'error', state: '没有 worker 在线', detail: '后台任务没有人执行，会一直排着队' };
  }
  const queued = overview.pools.reduce((sum, pool) => sum + pool.queued + pool.retrying, 0);
  const failed = overview.pools.reduce((sum, pool) => sum + pool.failedRecent, 0);
  return {
    tone: failed > 0 ? 'warning' : 'success',
    state: failed > 0 ? '有失败' : '正常',
    detail: `${alive} 个 worker 在线；排队 ${queued} 个，最近 24 小时失败 ${failed} 个`,
  };
}

function parserLine(parser: DocumentParser): Omit<Line, 'key' | 'label' | 'to'> {
  if (parser.source === 'none' || !parser.enabled) {
    return { tone: 'warning', state: '没配置', detail: '还没有接入文档解析服务' };
  }
  const kind = parser.kinds.find((k) => k.kind === parser.kind)?.label ?? parser.kind;
  return { tone: 'success', state: '已接入', detail: kind };
}

function lineOf<T>(
  query: { readonly data?: T; readonly isError: boolean },
  describe: (data: T) => Omit<Line, 'key' | 'label' | 'to'>,
) {
  if (query.data !== undefined) return describe(query.data);
  return query.isError ? FAILED : LOADING;
}

export function Health() {
  const models = useQuery({ queryKey: ['admin', 'overview', 'models'], queryFn: listModels });
  const jobs = useQuery({ queryKey: ['admin', 'overview', 'jobs'], queryFn: getJobsOverview });
  const parser = useQuery({ queryKey: ['admin', 'overview', 'parser'], queryFn: getDocumentParser });
  const lines: readonly Line[] = [
    { key: 'models', label: '模型', to: '/admin/models', ...lineOf(models, modelLine) },
    { key: 'jobs', label: '后台任务', to: '/admin/jobs', ...lineOf(jobs, jobsLine) },
    { key: 'parser', label: '文档解析', to: '/admin/models?tab=parser', ...lineOf(parser, parserLine) },
  ];
  return (
    <section className="kw-overview-section">
      <h2>运行状况</h2>
      <ul className="kw-overview-list">
        {lines.map((line) => (
          <li key={line.key} className="kw-overview-health">
            <span className="kw-overview-health-name">{line.label}</span>
            <StatusDot tone={line.tone}>{line.state}</StatusDot>
            <span className="kw-secondary">{line.detail}</span>
            <Link to={line.to} aria-label={`去「${line.label}」`}>
              查看
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
