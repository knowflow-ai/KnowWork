/**
 * 页面这一侧的 MCP Apps 桥（规范 2026-01-26）：插件界面经沙箱代理（sandbox.ts）发来 JSON-RPC 消息，这里应答。
 *
 * 不用官方 @modelcontextprotocol/ext-apps 的 AppBridge：它打包后 650KB（gzip 146KB），大头是 MCP 客户端协议层和整套
 * zod 校验，我们只用到下面这十来种消息，照规范的方法名与参数自己写（方案 tech-design-user-plugins §11.1）。
 *
 * 认插件只认 iframe：调用方只把自己放出去的那个 iframe 的消息交进来（event.source 对得上），界面自报的身份一律不信。
 * 界面能做的：
 * - ui/initialize → 回主题、样式变量、语言、时区、显示方式等（hostContext）；之后 ui/notifications/initialized；
 * - tools/call → 调本插件的操作（handlers.callTool：页面交业务服务或桌面端，那边再按插件清单核对）；
 * - ui/message → 以用户的名义往这段对话发一句（没有对话的位置不支持）；
 * - ui/open-link → 打开 http(s) 链接（新标签页；桌面端交系统浏览器）；
 * - ui/update-model-context → 照规范收下、答空，现在不用（插件界面不往模型的上下文里加东西）；
 * - ui/request-display-mode → 换显示方式（右侧标签 inline、全屏 fullscreen），页面说了算，回实际的；
 * 页面推给界面的：tool-result 通知（智能体在对话里用过本插件的工具，界面重新取数据）、主题与尺寸变了。
 * 界面一侧的桥在插件界面运行时里（扩展提供，见 runtime.ts）。
 */
import { SANDBOX } from './sandbox';

export const PROTOCOL_VERSION = '2026-01-26';

export interface TextBlock {
  readonly type: string;
  readonly text?: string;
}

/** MCP 的 CallToolResult */
export interface CallToolResult {
  readonly content: readonly TextBlock[];
  readonly isError?: boolean;
  readonly structuredContent?: Readonly<Record<string, unknown>>;
}

export interface HostContext {
  readonly theme: 'light' | 'dark';
  readonly styles: { readonly variables: Readonly<Record<string, string>> };
  readonly displayMode: 'inline' | 'fullscreen' | 'pip';
  readonly availableDisplayModes: readonly ('inline' | 'fullscreen' | 'pip')[];
  readonly containerDimensions?: {
    readonly width?: number;
    readonly height?: number;
    readonly maxHeight?: number;
  };
  readonly locale: string;
  readonly timeZone: string;
  readonly platform: 'web' | 'desktop';
}

export interface BridgeHandlers {
  readonly callTool: (name: string, args: Readonly<Record<string, unknown>>) => Promise<CallToolResult>;
  /** 不给：这个位置没有对话（整页），ui/message 报不支持 */
  readonly message?: (text: string) => Promise<void>;
  readonly openLink: (url: string) => Promise<void>;
  /** 界面要换显示方式：返回实际的（不给就是不能换） */
  readonly displayMode?: (mode: HostContext['displayMode']) => HostContext['displayMode'];
  readonly modelContext?: (params: Readonly<Record<string, unknown>>) => void;
}

export interface BridgeSetup {
  /** 里层的整份文档（sandbox.ts 的 appDocument） */
  readonly document: string;
  readonly title: string;
  readonly hostContext: () => HostContext;
  readonly handlers: BridgeHandlers;
}

interface Message {
  readonly jsonrpc?: string;
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export class PluginBridge {
  private initialized = false;
  private queue: (readonly [string, Record<string, unknown>])[] = [];
  private nextId = 1;

  constructor(
    private readonly target: () => Window | null | undefined,
    private readonly setup: BridgeSetup,
  ) {}

  private post(message: Record<string, unknown>): void {
    this.target()?.postMessage({ jsonrpc: '2.0', ...message }, '*');
  }

  /** 页面推给界面的通知：握手完成前先排着，完成后按顺序发 */
  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.initialized) {
      this.queue = [...this.queue, [method, params] as const];
      return;
    }
    this.post({ method, params });
  }

  notifyToolResult(result: CallToolResult): void {
    this.notify('ui/notifications/tool-result', { ...result });
  }

  notifyHostContext(): void {
    this.notify('ui/notifications/host-context-changed', { ...this.setup.hostContext() });
  }

  /** 界面要被拿掉了（关掉标签、离开页面）：照规范请它收尾，不等回答 */
  teardown(): void {
    if (this.initialized)
      this.post({ id: `teardown-${this.nextId++}`, method: 'ui/resource-teardown', params: {} });
  }

  /** 交进来的只能是自己放出去的那个 iframe 的消息（调用方核对 event.source） */
  handle(data: unknown): void {
    if (!isRecord(data) || data['jsonrpc'] !== '2.0') return;
    const message = data as Message;
    if (typeof message.method !== 'string') return; // 界面对我们请求的回答（收尾）不用处理
    if (message.id === undefined) {
      this.onNotification(message.method);
      return;
    }
    const id = message.id;
    this.onRequest(message.method, message.params ?? {}).then(
      (result) => this.post({ id, result }),
      (error: unknown) =>
        this.post({
          id,
          error:
            error instanceof RpcError
              ? { code: error.code, message: error.message }
              : { code: -32000, message: error instanceof Error ? error.message : '操作失败' },
        }),
    );
  }

  private onNotification(method: string): void {
    if (method === 'ui/notifications/sandbox-proxy-ready') {
      this.post({
        method: 'ui/notifications/sandbox-resource-ready',
        params: {
          html: this.setup.document,
          sandbox: SANDBOX,
          title: this.setup.title,
        },
      });
    } else if (method === 'ui/notifications/initialized') {
      this.initialized = true;
      const pending = this.queue;
      this.queue = [];
      for (const [name, body] of pending) this.post({ method: name, params: body });
    }
  }

  private async onRequest(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { handlers } = this.setup;
    switch (method) {
      case 'ui/initialize':
        return {
          protocolVersion: PROTOCOL_VERSION,
          hostInfo: { name: 'KnowWork', version: '1' },
          hostCapabilities: {
            openLinks: {},
            serverTools: {},
            logging: {},
            updateModelContext: { text: {} },
            ...(handlers.message ? { message: { text: {} } } : {}),
            sandbox: { csp: { connectDomains: [], resourceDomains: [] }, permissions: {} },
          },
          hostContext: this.setup.hostContext(),
        };
      case 'tools/call': {
        const name = params['name'];
        const args = params['arguments'] ?? {};
        if (typeof name !== 'string' || !isRecord(args))
          throw new RpcError(-32602, 'tools/call 要给工具名和参数对象');
        return { ...(await handlers.callTool(name, args)) };
      }
      case 'ui/message': {
        const content = params['content'];
        const blocks = Array.isArray(content) ? content : [content];
        const text = blocks
          .filter((block): block is Record<string, unknown> => isRecord(block) && block['type'] === 'text')
          .map((block) => String(block['text'] ?? ''))
          .join('\n')
          .trim();
        if (!handlers.message) throw new RpcError(-32601, '这里没有对话，不能发消息');
        if (!text) throw new RpcError(-32602, 'ui/message 要有文字');
        await handlers.message(text);
        return {};
      }
      case 'ui/open-link': {
        const url = params['url'];
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url))
          throw new RpcError(-32602, '只能打开 http 或 https 链接');
        await handlers.openLink(url);
        return {};
      }
      case 'ui/update-model-context':
        handlers.modelContext?.(params);
        return {};
      case 'ui/request-display-mode': {
        const mode = params['mode'];
        const current = this.setup.hostContext().displayMode;
        if (mode !== 'inline' && mode !== 'fullscreen') return { mode: current };
        return { mode: handlers.displayMode?.(mode) ?? current };
      }
      case 'ping':
        return {};
      default:
        throw new RpcError(-32601, `不支持 ${method}`);
    }
  }
}
