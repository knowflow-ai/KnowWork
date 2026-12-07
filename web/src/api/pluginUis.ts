/**
 * 插件界面（server/src/knowwork_server/plugins/ui_api.py）：这段对话里有哪些插件界面、取界面的源码、界面调插件的操作。
 * 界面放进沙箱 iframe（features/plugin-ui）由插件界面运行时编译，协议照 MCP Apps；本机对话的操作由桌面端交本机宿主，不走这里的「调操作」。
 */
import { request, seg } from './http';
import { bool, isRecord, listOf, str, strings } from './parse';
import { workspacePath } from './workspace';
import type { CallToolResult } from '../features/plugin-ui/bridge';

/** 插件的一个界面：右侧标签里打开，能全屏；源码另取（getPluginApp） */
export interface PluginUi {
  readonly id: string;
  readonly title: string;
  /** 清单里声明的能连的地址（fetch、WebSocket）；没声明是空的 */
  readonly connectDomains?: readonly string[];
  /** 清单里声明的能加载资源（脚本、样式、图片、字体）的地址 */
  readonly resourceDomains?: readonly string[];
}

export interface PluginWithUi {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly version: string;
  /** 包的摘要：界面源码按它缓存，换了包就重新取、重新加载（同名装回去时版本号常常不变）；没有时按版本号认 */
  readonly digest?: string;
  /** 插件清单里的全部工具（界面能调的） */
  readonly tools: readonly string[];
  readonly ui: readonly PluginUi[];
}

export interface ConversationPluginUis {
  readonly onDevice: boolean;
  readonly plugins: readonly PluginWithUi[];
}

/** 界面清单里的一个界面（列表、插件详情共用）：旧写法（HTML 文件、视图工具，没有 app）不认，当作没有 */
export function parsePluginUi(value: unknown): PluginUi | undefined {
  if (!isRecord(value)) return undefined;
  const id = str(value.id);
  if (!id || !str(value.app)) return undefined;
  const connect = strings(value.connectDomains);
  const resources = strings(value.resourceDomains);
  return {
    id,
    title: str(value.title) ?? id,
    ...(connect.length > 0 ? { connectDomains: connect } : {}),
    ...(resources.length > 0 ? { resourceDomains: resources } : {}),
  };
}

function parsePlugin(value: unknown): PluginWithUi | undefined {
  if (!isRecord(value)) return undefined;
  const id = str(value.id);
  const name = str(value.name);
  if (!id || !name) return undefined;
  return {
    id,
    name,
    title: str(value.title) ?? name,
    version: str(value.version) ?? '',
    ...(str(value.digest) ? { digest: str(value.digest) } : {}),
    tools: strings(value.tools),
    ui: listOf(value.ui, parsePluginUi),
  };
}

export async function listPluginUis(conversationId: string): Promise<ConversationPluginUis> {
  const body = await request<unknown>(workspacePath(`/conversations/${seg(conversationId)}/plugin-uis`));
  if (!isRecord(body)) return { onDevice: false, plugins: [] };
  return {
    onDevice: bool(body.onDevice),
    plugins: listOf(body.plugins, parsePlugin),
  };
}

/** 界面包：入口源码（ui/ 下的 .jsx）、它在包里的路径、ui/ 下的其他文件（库、样式、数据，路径 → 内容） */
export interface PluginAppFiles {
  readonly app: string;
  readonly path: string;
  readonly files: Readonly<Record<string, string>>;
}

/** 界面包，放进沙箱由插件界面运行时编译 */
export async function getPluginApp(pluginId: string, uiId: string): Promise<PluginAppFiles> {
  const body = await request<unknown>(workspacePath(`/plugin-uis/${seg(pluginId)}/${seg(uiId)}`));
  if (!isRecord(body)) return { app: '', path: 'ui/app.jsx', files: {} };
  const files = isRecord(body.files)
    ? Object.fromEntries(
        Object.entries(body.files).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
      )
    : {};
  return { app: str(body.app) ?? '', path: str(body.path) ?? 'ui/app.jsx', files };
}

export interface PluginToolCall {
  readonly pluginId: string;
  /** 插件包名（本机对话交本机宿主时要；云端由业务服务按编号查） */
  readonly plugin: string;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/** 云端对话：界面调插件的操作交业务服务 */
export async function callPluginTool(conversationId: string, call: PluginToolCall): Promise<CallToolResult> {
  const body = await request<unknown>(workspacePath(`/conversations/${seg(conversationId)}/plugin-tools`), {
    method: 'POST',
    body: { pluginId: call.pluginId, tool: call.tool, arguments: call.arguments },
  });
  return parseToolResult(body);
}

export function parseToolResult(body: unknown): CallToolResult {
  if (!isRecord(body)) return { content: [], isError: true };
  const content = listOf(body.content, (item) =>
    isRecord(item) && typeof item.type === 'string'
      ? { type: item.type, ...(typeof item.text === 'string' ? { text: item.text } : {}) }
      : undefined,
  );
  return {
    content,
    isError: body.isError === true,
    ...(isRecord(body.structuredContent) ? { structuredContent: body.structuredContent } : {}),
  };
}
