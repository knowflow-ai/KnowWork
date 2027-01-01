/**
 * 技能接口（server/src/knowwork_server/skills/api.py、submissions_api.py）：空间技能 /skills 与个人技能 /me/skills。
 * 安装与更新草稿直接发 ZIP 原始字节；更新草稿与发布带 If-Match（草稿修订号）做乐观并发。
 * 个人技能上传即发布；可以提交到空间，空间管理员在 /skill-submissions 审核。
 */
import { request, seg } from './http';
import { bool, isRecord, listOf, num, str, strings, text } from './parse';
import { workspacePath } from './workspace';

export type SkillScope = 'workspace' | 'personal';

const base = (scope: SkillScope, path = '') =>
  workspacePath(`${scope === 'personal' ? '/me/skills' : '/skills'}${path}`);

export interface SkillEnv {
  readonly name: string;
  readonly required: boolean;
  readonly description: string;
  /** 技能作者写的允许发往的域名（出网代理只往这些域名代填，管理员可改） */
  readonly hosts: readonly string[];
  /** proxy：容器里只有占位符、出网代理代填；env：只能进环境变量（数据库密码这类），真值注入命令环境、输出不打码 */
  readonly inject: 'proxy' | 'env';
}

/** 保存环境变量：值（null 是清掉）与允许发往的域名（null 是清掉、回到作者写的）；没列出的不变 */
export interface EnvChanges {
  readonly values: Readonly<Record<string, string | null>>;
  readonly hosts: Readonly<Record<string, readonly string[] | null>>;
}

export interface SkillFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

export interface SkillManifest {
  readonly userInvocable?: boolean;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly allowedTools: readonly string[];
  readonly completionTools: readonly string[];
  readonly unlocks: readonly string[];
  readonly env: readonly SkillEnv[];
  readonly files: readonly SkillFile[];
  /** 扩展登记的技能类型与它冻结的定义（审核页按它找扩展的预览）；普通技能没有 */
  readonly kind?: string;
  readonly kindDefinition?: Readonly<Record<string, unknown>>;
}

export type SubmissionStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn';

/** 个人技能提交到空间的一次：版本与清单是提交那一刻的快照。 */
export interface SkillSubmission {
  readonly id: string;
  readonly skillId: string;
  readonly name: string;
  readonly version: string;
  readonly manifest: SkillManifest | null;
  readonly note: string;
  readonly submittedBy: string;
  readonly status: SubmissionStatus;
  readonly reviewNote: string;
  readonly reviewedAt: string | null;
  readonly targetSkillId: string | null;
  readonly createdAt: string | null;
  /** 扩展登记的、带类型名的技能：类型名和给人看的名字（审核页标出是哪一种、显示这个名字）；普通技能没有 */
  readonly kindLabel?: string;
  readonly title?: string;
}

/** 提交的技能给人看的名字 */
export const submissionTitle = (submission: SkillSubmission): string => submission.title || submission.name;

/** 我的技能在对话里没生效的原因。 */
export type InactiveReason = 'name_taken' | 'tool_claimed' | 'limit' | 'invalid';

export interface Skill {
  readonly id: string;
  readonly scope: SkillScope;
  readonly name: string;
  readonly description: string;
  readonly status: 'draft' | 'published';
  readonly enabled: boolean;
  readonly draftRevision: number;
  readonly hasUnpublishedChanges: boolean;
  readonly publishedVersion: string | null;
  readonly draft: SkillManifest | null;
  readonly published: SkillManifest | null;
  readonly updatedAt: string | null;
  /** 已经填了值的环境变量（只有名字，值只写不读） */
  readonly envFilled: readonly string[];
  /** 管理员填的允许发往的域名（不是机密）：名字 → 域名 */
  readonly envHosts: Readonly<Record<string, readonly string[]>>;
  /** 只有「我的技能」列表带：最近一次提交与没生效的原因 */
  readonly submission?: SkillSubmission | null;
  readonly inactive?: InactiveReason | null;
  /** 空间技能：上架后替成员装好；市场里的分类，没填为空 */
  readonly defaultInstall: boolean;
  readonly category: string;
  /** 扩展登记的、带类型名的技能：类型名（列表里标出来）和给人看的名字；普通技能没有 */
  readonly kindLabel?: string;
  readonly title?: string;
}

/** 技能给人看的名字 */
export const skillTitle = (skill: { readonly name: string; readonly title?: string }): string =>
  skill.title || skill.name;

/** 技能是哪种（扩展登记的类型）；普通技能是 undefined */
export const skillKind = (skill: Pick<Skill, 'draft' | 'published'>): string | undefined =>
  (skill.draft ?? skill.published)?.kind;

export interface SkillRelease {
  readonly id: string;
  readonly version: string;
  readonly releasedBy: string;
  readonly releasedAt: string | null;
}

function parseManifest(value: unknown): SkillManifest | null {
  if (!isRecord(value)) return null;
  return {
    name: str(value.name) ?? '',
    description: str(value.description) ?? '',
    version: str(value.version) ?? '',
    userInvocable: value.userInvocable !== false,
    allowedTools: strings(value.allowedTools),
    completionTools: strings(value.completionTools),
    unlocks: strings(value.unlocks),
    env: listOf(value.env, (item) =>
      isRecord(item) && text(item.name)
        ? {
            name: text(item.name)!,
            required: bool(item.required),
            description: str(item.description) ?? '',
            hosts: strings(item.hosts),
            inject: item.inject === 'env' ? ('env' as const) : ('proxy' as const),
          }
        : undefined,
    ),
    files: listOf(value.files, (item) =>
      isRecord(item) && text(item.path)
        ? { path: text(item.path)!, size: num(item.size) ?? 0, sha256: str(item.sha256) ?? '' }
        : undefined,
    ),
    ...(text(value.kind) ? { kind: text(value.kind) } : {}),
    ...(isRecord(value.kindDefinition) ? { kindDefinition: value.kindDefinition } : {}),
  };
}

const SUBMISSION_STATUS: readonly SubmissionStatus[] = ['pending', 'approved', 'rejected', 'withdrawn'];
const INACTIVE: readonly InactiveReason[] = ['name_taken', 'tool_claimed', 'limit', 'invalid'];

export function parseSubmission(value: unknown): SkillSubmission | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  if (!id) return undefined;
  const status = SUBMISSION_STATUS.find((s) => s === value.status) ?? 'pending';
  return {
    id,
    skillId: str(value.skillId) ?? '',
    name: str(value.name) ?? '',
    version: str(value.version) ?? '',
    manifest: parseManifest(value.manifest),
    note: str(value.note) ?? '',
    submittedBy: str(value.submittedBy) ?? '',
    status,
    reviewNote: str(value.reviewNote) ?? '',
    reviewedAt: text(value.reviewedAt) ?? null,
    targetSkillId: text(value.targetSkillId) ?? null,
    createdAt: text(value.createdAt) ?? null,
    ...(text(value.kindLabel) ? { kindLabel: text(value.kindLabel) } : {}),
    ...(text(value.title) ? { title: text(value.title) } : {}),
  };
}

export function parseSkill(value: unknown): Skill | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  if (!id) return undefined;
  return {
    id,
    scope: value.scope === 'personal' ? 'personal' : 'workspace',
    name: str(value.name) ?? id,
    description: str(value.description) ?? '',
    status: value.status === 'published' ? 'published' : 'draft',
    enabled: bool(value.enabled),
    draftRevision: num(value.draftRevision) ?? 0,
    hasUnpublishedChanges: bool(value.hasUnpublishedChanges),
    publishedVersion: text(value.publishedVersion) ?? null,
    draft: parseManifest(value.draft),
    published: parseManifest(value.published),
    updatedAt: text(value.updatedAt) ?? null,
    envFilled: strings(value.envFilled),
    envHosts: hostsMap(value.envHosts),
    submission: parseSubmission(value.submission) ?? null,
    inactive: INACTIVE.find((r) => r === value.inactive) ?? null,
    defaultInstall: value.defaultInstall !== false,
    category: str(value.category) ?? '',
    ...(text(value.kindLabel) ? { kindLabel: text(value.kindLabel) } : {}),
    ...(text(value.title) ? { title: text(value.title) } : {}),
  };
}

function parseRelease(value: unknown): SkillRelease | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  const version = text(value.version);
  if (!id || !version) return undefined;
  return { id, version, releasedBy: str(value.releasedBy) ?? '', releasedAt: text(value.releasedAt) ?? null };
}

function required(value: unknown): Skill {
  const skill = parseSkill(value);
  if (!skill) throw new Error('技能数据格式不对');
  return skill;
}

export async function listSkills(scope: SkillScope = 'workspace'): Promise<readonly Skill[]> {
  const body = await request<unknown>(base(scope));
  return listOf(isRecord(body) ? body.skills : undefined, parseSkill);
}

export async function getSkill(id: string, scope: SkillScope = 'workspace') {
  const body = await request<unknown>(base(scope, `/${seg(id)}`));
  return {
    skill: required(body),
    releases: listOf(isRecord(body) ? body.releases : undefined, parseRelease),
  };
}

/** 现在这一版的 SKILL.md 正文，只有能改它的人取得到 */
export async function getSkillContent(id: string, scope: SkillScope): Promise<string> {
  const body = await request<unknown>(base(scope, `/${seg(id)}/content`));
  return isRecord(body) ? (str(body.content) ?? '') : '';
}

/** 技能包下载地址（同源 Cookie 会话，直接用链接下载） */
export const skillArchiveUrl = (id: string, scope: SkillScope): string => base(scope, `/${seg(id)}/archive`);

export async function installSkill(archive: Blob, scope: SkillScope = 'workspace'): Promise<Skill> {
  return required(
    await request<unknown>(base(scope), { method: 'POST', raw: archive, contentType: 'application/zip' }),
  );
}

export async function replaceDraft(skill: Skill, archive: Blob): Promise<Skill> {
  return required(
    await request<unknown>(base(skill.scope, `/${seg(skill.id)}/draft`), {
      method: 'PUT',
      raw: archive,
      contentType: 'application/zip',
      headers: { 'If-Match': String(skill.draftRevision) },
    }),
  );
}

export interface PublishInput {
  readonly version?: string;
  /** 给了就是一并上架：替成员装好，或只放进市场 */
  readonly defaultInstall?: boolean;
}

export async function publishSkill(
  skill: Skill,
  { version, defaultInstall }: PublishInput = {},
): Promise<SkillRelease | undefined> {
  const body = await request<unknown>(base(skill.scope, `/${seg(skill.id)}/publish`), {
    method: 'POST',
    body: {
      ...(version ? { version } : {}),
      ...(defaultInstall === undefined ? {} : { default_install: defaultInstall }),
    },
    headers: { 'If-Match': String(skill.draftRevision) },
  });
  return parseRelease(body);
}

/** 启停；空间技能就是上架、下架，上架时可以一起定要不要默认安装 */
export async function setSkillEnabled(
  skill: Skill,
  enabled: boolean,
  defaultInstall?: boolean,
): Promise<Skill> {
  return required(
    await request<unknown>(base(skill.scope, `/${seg(skill.id)}/${enabled ? 'enable' : 'disable'}`), {
      method: 'POST',
      ...(defaultInstall === undefined ? {} : { body: { default_install: defaultInstall } }),
    }),
  );
}

export async function setSkillCategory(skill: Skill, category: string): Promise<Skill> {
  return required(
    await request<unknown>(base(skill.scope, `/${seg(skill.id)}/category`), {
      method: 'PUT',
      body: { category },
    }),
  );
}

/** 填或清技能的环境变量与允许发往的域名。返回的技能只带已填了哪些名字（值只写不读）与域名。 */
export async function setSkillEnv(skill: Skill, changes: EnvChanges): Promise<Skill> {
  return required(
    await request<unknown>(base(skill.scope, `/${seg(skill.id)}/env`), {
      method: 'PUT',
      body: { values: changes.values, hosts: changes.hosts },
    }),
  );
}

function hostsMap(value: unknown): Record<string, readonly string[]> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).map(([name, hosts]) => [name, strings(hosts)]));
}

/** 技能声明为必填、还没填值的环境变量（看发布版本，没发布过看草稿）。 */
export function missingEnv(skill: Skill): readonly string[] {
  const manifest = skill.published ?? skill.draft;
  return (manifest?.env ?? [])
    .filter((e) => e.required && !skill.envFilled.includes(e.name))
    .map((e) => e.name);
}

export async function deleteSkill(skill: Skill): Promise<void> {
  await request<unknown>(base(skill.scope, `/${seg(skill.id)}`), { method: 'DELETE' });
}

// ---- 技能市场 ----

/** 管理员上架给我的一个技能（企业、空间、内置），和我装没装 */
export interface MarketSkill {
  /** platform:<id>、workspace:<id> 或 bundled:<名字> */
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly source: 'platform' | 'workspace' | 'bundled';
  readonly version: string;
  readonly category: string;
  readonly installed: boolean;
  /** 能不能在输入框里点名；不能的只由智能体按需要用 */
  readonly userInvocable: boolean;
  /** 装了却没生效的原因 */
  readonly inactive: InactiveReason | null;
  readonly kindLabel?: string;
  readonly title?: string;
}

function parseMarket(value: unknown): MarketSkill | undefined {
  if (!isRecord(value)) return undefined;
  const key = text(value.key);
  const name = text(value.name);
  if (!key || !name) return undefined;
  return {
    key,
    name,
    description: str(value.description) ?? '',
    source: (['platform', 'bundled'] as const).find((s) => s === value.source) ?? 'workspace',
    version: str(value.version) ?? '',
    category: str(value.category) ?? '',
    installed: bool(value.installed),
    userInvocable: value.userInvocable !== false,
    inactive: INACTIVE.find((r) => r === value.inactive) ?? null,
    ...(text(value.kindLabel) ? { kindLabel: text(value.kindLabel) } : {}),
    ...(text(value.title) ? { title: text(value.title) } : {}),
  };
}

export async function listMarketSkills(): Promise<readonly MarketSkill[]> {
  const body = await request<unknown>(workspacePath('/me/skills/market'));
  return listOf(isRecord(body) ? body.skills : undefined, parseMarket);
}

/** 市场里一个技能现在这一版的 SKILL.md 正文，没装也能看 */
export async function getMarketSkillContent(key: string): Promise<string> {
  const body = await request<unknown>(
    workspacePath(`/me/skills/market/content?key=${encodeURIComponent(key)}`),
  );
  return isRecord(body) ? (str(body.content) ?? '') : '';
}

/** 装、卸市场里的一个技能，只影响自己 */
export async function setSkillInstalled(key: string, installed: boolean): Promise<void> {
  await request<unknown>(workspacePath('/me/skills/market'), { method: 'PUT', body: { key, installed } });
}

// ---- 提交到空间与审核 ----

function requiredSubmission(value: unknown): SkillSubmission {
  const submission = parseSubmission(value);
  if (!submission) throw new Error('提交记录格式不对');
  return submission;
}

export async function submitSkill(skill: Skill, note: string): Promise<SkillSubmission> {
  return requiredSubmission(
    await request<unknown>(base('personal', `/${seg(skill.id)}/submission`), {
      method: 'POST',
      body: { note },
    }),
  );
}

export async function withdrawSubmission(skill: Skill): Promise<void> {
  await request<unknown>(base('personal', `/${seg(skill.id)}/submission`), { method: 'DELETE' });
}

const submissions = (path = '') => workspacePath(`/skill-submissions${path}`);

export async function listPendingSubmissions(): Promise<readonly SkillSubmission[]> {
  const body = await request<unknown>(submissions());
  return listOf(isRecord(body) ? body.submissions : undefined, parseSubmission);
}

/** 空间里已有的那份（之前从同一个个人技能复制来的）当前草稿。 */
export interface SubmissionTarget {
  readonly skillId: string;
  readonly publishedVersion: string | null;
  readonly hasUnpublishedChanges: boolean;
  /** 现在上架着、又是默认安装的 */
  readonly defaultInstall: boolean;
  readonly manifest: SkillManifest | null;
  readonly content: string;
}

export interface SubmissionDetail {
  readonly submission: SkillSubmission;
  readonly content: string;
  readonly target: SubmissionTarget | null;
  readonly nameTaken: boolean;
}

export async function getSubmission(id: string): Promise<SubmissionDetail> {
  const body = await request<unknown>(submissions(`/${seg(id)}`));
  const target = isRecord(body) && isRecord(body.target) ? body.target : undefined;
  return {
    submission: requiredSubmission(body),
    content: isRecord(body) ? (str(body.content) ?? '') : '',
    target: target
      ? {
          skillId: str(target.skillId) ?? '',
          publishedVersion: text(target.publishedVersion) ?? null,
          hasUnpublishedChanges: bool(target.hasUnpublishedChanges),
          defaultInstall: bool(target.defaultInstall),
          manifest: parseManifest(target.manifest),
          content: str(target.content) ?? '',
        }
      : null,
    nameTaken: isRecord(body) && bool(body.nameTaken),
  };
}

/** 提交的技能包下载地址（同源 Cookie 会话，直接用链接下载）。 */
export const submissionArchiveUrl = (id: string): string => submissions(`/${seg(id)}/archive`);

/** 通过并上架：发布到市场，defaultInstall 是要不要替成员装好 */
export async function approveSubmission(id: string, defaultInstall: boolean): Promise<Skill> {
  return required(
    await request<unknown>(submissions(`/${seg(id)}/approve`), {
      method: 'POST',
      body: { publish: true, default_install: defaultInstall },
    }),
  );
}

export async function rejectSubmission(id: string, reason: string): Promise<SkillSubmission> {
  return requiredSubmission(
    await request<unknown>(submissions(`/${seg(id)}/reject`), { method: 'POST', body: { reason } }),
  );
}

// ---- 本空间的企业技能与内置技能（空间管理员停用、收窄给谁用） ----

export interface UpperSkill {
  /** platform:<技能 id> 或 bundled:<名字> */
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly source: 'platform' | 'bundled';
  readonly version: string;
  readonly off: boolean;
  /** 收窄了给谁用：只有 resource 上授了「可用」的对象（和管理员）能用；没收窄是全体成员 */
  readonly narrowed: boolean;
  /** 收窄时授权挂的资源（skill:<id> 或 skill:bundled.<名字>），从授权列表里按它找给了谁 */
  readonly resource: string;
  /** 上架后替成员装好 */
  readonly defaultInstall: boolean;
  /** 市场里的分类，没填为空 */
  readonly category: string;
  /** 扩展登记的、带类型名的技能：类型名和给人看的名字；普通技能没有 */
  readonly kindLabel?: string;
  readonly title?: string;
}

function parseUpper(value: unknown): UpperSkill | undefined {
  if (!isRecord(value)) return undefined;
  const key = text(value.key);
  const name = text(value.name);
  if (!key || !name) return undefined;
  return {
    key,
    name,
    description: str(value.description) ?? '',
    source: value.source === 'platform' ? 'platform' : 'bundled',
    version: str(value.version) ?? '',
    off: bool(value.off),
    narrowed: bool(value.narrowed),
    resource: str(value.resource) ?? '',
    defaultInstall: value.defaultInstall !== false,
    category: str(value.category) ?? '',
    ...(text(value.kindLabel) ? { kindLabel: text(value.kindLabel) } : {}),
    ...(text(value.title) ? { title: text(value.title) } : {}),
  };
}

export async function listUpperSkills(): Promise<readonly UpperSkill[]> {
  const body = await request<unknown>(workspacePath('/platform-skills'));
  return listOf(isRecord(body) ? body.skills : undefined, parseUpper);
}

/** 改在本空间给谁用：含全体成员（role:editor）就是不收窄。 */
export async function setUpperSkillUsers(key: string, subjects: readonly string[]): Promise<void> {
  await request<unknown>(workspacePath('/platform-skills/users'), { method: 'PUT', body: { key, subjects } });
}

/** 在本空间上架、下架；上架时可以一起定要不要默认安装 */
export async function setUpperSkillOff(key: string, off: boolean, defaultInstall?: boolean): Promise<void> {
  await request<unknown>(workspacePath(`/platform-skills/${off ? 'disable' : 'enable'}`), {
    method: 'POST',
    body: { key, ...(defaultInstall === undefined ? {} : { default_install: defaultInstall }) },
  });
}

export async function setUpperSkillCategory(key: string, category: string): Promise<void> {
  await request<unknown>(workspacePath('/platform-skills/category'), {
    method: 'PUT',
    body: { key, category },
  });
}
