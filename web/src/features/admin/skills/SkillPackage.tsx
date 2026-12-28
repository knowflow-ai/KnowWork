/**
 * 技能包里的东西：SKILL.md 正文与文件清单。审核抽屉拿它和空间里那份对比；技能详情（自己的、管理后台的空间技能）
 * 用 SkillPackage 直接看现在这一版的全文，要看脚本就下载整个包。
 */
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { ButtonLink } from '@openai/apps-sdk-ui/components/Button';
import { Download } from '@openai/apps-sdk-ui/components/Icon';
import {
  getSkillContent,
  skillArchiveUrl,
  type Skill,
  type SkillFile,
  type SkillManifest,
  type SkillScope,
} from '../../../api/skills';
import { readableError } from '../../../api/http';
import { formatBytes } from '../../../utils/format';
import { Skeleton } from '../../../ui/Skeleton';
import { Table } from '../../../ui/Table';
import { cx } from '../../../ui/cx';
import { fileChanges, lineDiff, type DiffLine, type FileChange, type FileRow } from './diff';

const CHANGE_TEXT: Record<FileChange, string> = {
  added: '新增',
  removed: '删除',
  changed: '改动',
  same: '未变',
};
const MARK = { same: ' ', add: '+', del: '-' } as const;

/** 正文。空间里还没有这个技能（before 为 null）时只列全文，不标加减号。 */
export function SkillText({ before, after }: { readonly before: string | null; readonly after: string }) {
  const lines: readonly DiffLine[] =
    before === null ? after.split('\n').map((text) => ({ kind: 'same', text })) : lineDiff(before, after);
  return (
    <pre className="kw-skill-text" aria-label="SKILL.md 正文">
      {lines.map((line, index) => (
        <div key={index} className={cx(line.kind === 'add' && 'is-add', line.kind === 'del' && 'is-del')}>
          {before === null ? '' : `${MARK[line.kind]} `}
          {line.text || ' '}
        </div>
      ))}
    </pre>
  );
}

export function SkillFiles({
  before,
  after,
}: {
  /** 和哪一份比；不给就只列文件，没有「变化」一列 */
  readonly before?: readonly SkillFile[] | null;
  readonly after: readonly SkillFile[];
}) {
  return (
    <Table
      rowKey={(row) => row.path}
      pageSize={false}
      rows={fileChanges(before ?? null, after)}
      columns={[
        { key: 'path', title: '文件', ellipsis: true, render: (row) => row.path },
        {
          key: 'size',
          title: '大小',
          width: 100,
          render: (row) => <span className="kw-num">{formatBytes(row.size)}</span>,
        },
        ...(before === undefined
          ? []
          : [
              {
                key: 'change',
                title: '变化',
                width: 80,
                render: (row: FileRow) =>
                  row.change === 'same' ? (
                    <span className="kw-secondary-text">未变</span>
                  ) : (
                    CHANGE_TEXT[row.change]
                  ),
              },
            ]),
      ]}
    />
  );
}

/** 详情里的「SKILL.md 正文」一节：正文取回来之前、取不回来时各有交代 */
export function SkillTextSection({ content }: { readonly content: UseQueryResult<string> }) {
  return (
    <section className="kw-detail-section">
      <h3>SKILL.md 正文</h3>
      {content.isPending ? <Skeleton rows={6} /> : null}
      {content.isError ? (
        <p className="kw-secondary-text" role="alert">
          {readableError(content.error, '正文没有加载出来')}
        </p>
      ) : null}
      {content.data !== undefined ? <SkillText before={null} after={content.data} /> : null}
    </section>
  );
}

/** 一个技能现在这一版的全部内容 */
export function SkillPackage({
  skill,
  scope,
  manifest,
}: {
  readonly skill: Skill;
  readonly scope: SkillScope;
  readonly manifest: SkillManifest;
}) {
  // 按版本取：传了新的一版就重新取，同一版不重复取
  const content = useQuery({
    queryKey: ['skill-content', scope, skill.id, skill.draftRevision],
    queryFn: () => getSkillContent(skill.id, scope),
  });
  return (
    <>
      <SkillTextSection content={content} />
      <section className="kw-detail-section">
        <div className="kw-detail-section-head">
          <h3>技能包里的文件</h3>
          <ButtonLink
            as="a"
            href={skillArchiveUrl(skill.id, scope)}
            download
            color="secondary"
            variant="outline"
            size="sm"
          >
            <Download />
            下载技能包
          </ButtonLink>
        </div>
        <SkillFiles after={manifest.files} />
      </section>
    </>
  );
}
