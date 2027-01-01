/** 插件页面（server/src/knowwork_server/plugins/page_api.py）：有哪些、代码的地址、调插件自己的后端；一段对话里能用哪些插件。 */
import { request, seg } from './http';
import { bool, isRecord, listOf, strings, text } from './parse';
import { workspacePath } from './workspace';

export interface PluginPage {
  readonly id: string;
  /** 包名：官方加载器按它认插件 */
  readonly name: string;
  readonly title: string;
  readonly digest: string;
  /** 后端的服务名（页面里的 ctx.remote.<service>）；没有后端是空 */
  readonly service: string;
  /** 要平台另外给的共享模块（antd 这类，用到才下载） */
  readonly external: readonly string[];
  /** 后端在这台电脑上：页面经桌面端调它（插槽 plugins.add 的 call），不经业务服务 */
  readonly onDevice: boolean;
  readonly defaultHidden?: boolean;
}

function parsePage(value: unknown): PluginPage | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  const name = text(value.name);
  const digest = text(value.digest);
  if (!id || !name || !digest) return undefined;
  return {
    id,
    name,
    digest,
    title: text(value.title) ?? name,
    service: text(value.service) ?? '',
    external: strings(value.external),
    onDevice: bool(value.on_device),
    defaultHidden: bool(value.default_hidden),
  };
}

/** 一段对话里能用的上传的插件，有没有页面都在 */
export interface ConversationPlugin {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly tools: readonly string[];
}

export async function listConversationPlugins(
  conversationId: string,
): Promise<readonly ConversationPlugin[]> {
  const body = await request<unknown>(workspacePath(`/conversations/${seg(conversationId)}/plugins`));
  return listOf(isRecord(body) ? body.plugins : undefined, (value) => {
    if (!isRecord(value)) return undefined;
    const id = text(value.id);
    const name = text(value.name);
    if (!id || !name) return undefined;
    return { id, name, title: text(value.title) ?? name, tools: strings(value.tools) };
  });
}

/** device：桌面端给 true，加上只在这台电脑上跑的 */
export async function listPluginPages(device: boolean): Promise<readonly PluginPage[]> {
  const body = await request<unknown>(workspacePath(`/plugin-pages${device ? '?device=true' : ''}`));
  return listOf(isRecord(body) ? body.plugins : undefined, parsePage);
}

/** 空间里上架的全部插件页面，自己没装的也在（只有空间管理员列得到）：排左栏菜单用 */
export async function listShelfPages(): Promise<readonly PluginPage[]> {
  const body = await request<unknown>(workspacePath('/plugin-pages?shelf=true'));
  return listOf(isRecord(body) ? body.plugins : undefined, parsePage);
}

/** 代码按包的摘要取，浏览器一直缓存；rev 是官方加载器要的版本参数 */
export const pluginCodeUrl = (page: Pick<PluginPage, 'digest'>): string =>
  `${workspacePath(`/plugin-pages/${seg(page.digest)}/client.js`)}?rev=${page.digest}`;

/** 调云端插件后端的一个方法；方法自己报的错在 error 里 */
export function callPluginBackend(
  pluginId: string,
  method: string,
  args: readonly unknown[],
): Promise<{ readonly value?: unknown; readonly error?: string }> {
  return request(workspacePath(`/plugin-pages/${seg(pluginId)}/call`), {
    method: 'POST',
    body: { method, args },
  });
}
