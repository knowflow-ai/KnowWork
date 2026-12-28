/**
 * 步骤的人话说明：执行过程里显示「检索知识库：微短剧 代表作品」，而不是函数名 knowledge_search。
 * 扩展提供的工具按它在插槽 chat.tools 里登记的名字显示；MCP 工具（mcp__服务名__工具名）显示成「服务名 · 工具名」；
 * 其余不认识的工具照原名显示，目标取参数里最像目标的那一项。
 */
import { slotItems } from '../../../slots/registry';
import { describeArguments } from '../../../utils/format';
import { zh as officialZh } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts';
import type { StepView } from './types';

const LABELS: Readonly<Record<string, string>> = {
  // 官方待办工具那一行的说法（官方会话包词典的 todo.rowTitle）
  todo_write: officialZh['todo.rowTitle'],
  knowledge_search: '检索知识库',
  knowledge_read: '阅读文档',
  knowledge_bases: '查看能用的知识库',
  knowledge_documents: '列出知识库里的文档',
  knowledge_gap: '记下知识库缺口',
  knowledge_fetch: '取知识库的图与文件',
  // 官方网页工具（联网搜索插件）的说法（官方词典）
  web_search: '网页搜索',
  web_fetch: '网页获取',
  conversation_search: '搜索以前的对话',
  conversation_read: '阅读以前的对话',
  // 电脑操作（官方 dsh-cua）：标准预设用程序形态，极简预设直接调
  cua_run_code: '操作电脑',
  cua: '操作电脑',
  read_image: '看图',
  bash: '运行命令',
  read: '读取文件',
  write: '写入文件',
  edit: '修改文件',
  present: '交付文件',
  job_output: '查看后台任务',
  job_kill: '停止后台任务',
  job_list: '查看后台任务',
  // 已去掉的工具（12-09）：旧对话的运行记录里还有这一步，标签留着
  kw_now: '获取当前时间',
  show_result: '展示结果',
  skill: '加载技能',
  subagent: '交给子任务',
  send_message: '给子任务发消息',
};

// 这些工具的目标参数是固定的一项，直接取值，不带「键：」前缀
const TARGET_KEY: Readonly<Record<string, string>> = {
  knowledge_search: 'query',
  knowledge_read: 'doc_ref',
  knowledge_gap: 'missing',
  bash: 'description', // 官方 bash 必带一句说明，比命令本身好读
  read: 'file_path',
  write: 'file_path',
  edit: 'file_path',
  skill: 'name',
  web_fetch: 'url',
};

// 会话工作目录（/sessions/<会话 id>）是内部路径，显示时去掉
const SESSION_ROOT = /^\/sessions\/[^/]+\/?/;

function presentedNames(args: Record<string, unknown>): string {
  const files = Array.isArray(args.files) ? args.files : [];
  return files
    .map((file: unknown) =>
      typeof file === 'object' && file !== null ? (file as { path?: unknown }).path : undefined,
    )
    .filter((path): path is string => typeof path === 'string')
    .map((path) => path.split('/').pop() ?? path)
    .join('、');
}

/** 官方 web_search 一次可以带几个查询 */
function searchQueries(args: Record<string, unknown>): string {
  const queries = Array.isArray(args.queries) ? args.queries : [];
  return queries.filter((query): query is string => typeof query === 'string').join('、');
}

/** 搜以前的对话：关键词和日期都可以不给 */
function historyQuery(args: Record<string, unknown>): string {
  const { query, since, until } = args;
  const days = since || until ? `${String(since ?? '')} 至 ${String(until ?? '今天')}`.trim() : '';
  return [query, days].filter(Boolean).join(' ') || '最近的对话';
}

/** 读以前的对话：参数里的对话编号是内部的，不给人看 */
const historyTurn = (args: Record<string, unknown>): string =>
  `从第 ${typeof args.turn === 'number' ? args.turn : 1} 轮起`;

/** 目标要从几项里拼出来的工具 */
const TARGET_OF: Readonly<Record<string, (args: Record<string, unknown>) => string>> = {
  present: presentedNames,
  web_search: searchQueries,
  conversation_search: historyQuery,
  conversation_read: historyTurn,
};

const MAX_TARGET = 80;

// 企业 MCP 的工具名带 ent_ 前缀（mcp__ent_gitlab__search），是内部区分用的，不给人看
const MCP_NAME = /^mcp__(?:ent_)?([a-z][a-z0-9-]*)__(.+)$/;

const extensionTool = (name: string) => slotItems('chat.tools').find((tool) => tool.name === name);

/** 工具给人看的名字：执行步骤与审批卡片共用。 */
export function toolLabel(name: string): string {
  const mcp = MCP_NAME.exec(name);
  return LABELS[name] ?? extensionTool(name)?.label ?? (mcp ? `${mcp[1]} · ${mcp[2]}` : name);
}

export function stepLabel(step: StepView): string {
  return toolLabel(step.name);
}

function clipLine(value: string): string {
  const line = value.trim().split('\n')[0] ?? '';
  return line.length > MAX_TARGET ? `${line.slice(0, MAX_TARGET)}…` : line;
}

export function stepTarget(step: Pick<StepView, 'name' | 'arguments'>): string {
  const key = TARGET_KEY[step.name] ?? extensionTool(step.name)?.target;
  const targetOf = TARGET_OF[step.name];
  if (key || targetOf) {
    try {
      const args = JSON.parse(step.arguments) as Record<string, unknown>;
      const joined = targetOf?.(args);
      if (joined) return clipLine(joined);
      const value: unknown = key ? args[key] : undefined;
      if (typeof value === 'string' && value.trim()) return clipLine(value.replace(SESSION_ROOT, ''));
    } catch {
      // 参数不是 JSON：退回通用描述
    }
  }
  return describeArguments(step.arguments, MAX_TARGET);
}

/** 参数与结果放进代码框：能解析成 JSON 的格式化缩进，不能的原样显示。 */
export function prettyText(raw: string | undefined): string {
  const text = (raw ?? '').trim();
  if (!text) return '';
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}
