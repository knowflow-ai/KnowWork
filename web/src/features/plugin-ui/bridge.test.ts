import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PluginBridge, PROTOCOL_VERSION, type BridgeHandlers, type HostContext } from './bridge';
import { SANDBOX, appDocument, proxyDocument, sandboxCsp } from './sandbox';

const RUNTIME = 'window.KnowWorkPluginRuntime = 1;';

const CONTEXT: HostContext = {
  theme: 'light',
  styles: { variables: { '--color-text-primary': 'rgb(13, 13, 13)' } },
  displayMode: 'inline',
  availableDisplayModes: ['inline', 'fullscreen'],
  locale: 'zh-CN',
  timeZone: 'Asia/Shanghai',
  platform: 'web',
};

function setup(handlers: Partial<BridgeHandlers> = {}) {
  const sent: Record<string, unknown>[] = [];
  const target = {
    postMessage: (message: Record<string, unknown>) => sent.push(message),
  } as unknown as Window;
  const all: BridgeHandlers = {
    callTool: vi.fn(async () => ({
      content: [{ type: 'text', text: '{"ok":true}' }],
      structuredContent: { ok: true },
    })),
    openLink: vi.fn(async () => {}),
    ...handlers,
  };
  const bridge = new PluginBridge(() => target, {
    document: appDocument(
      { app: 'export default function App() { return null; }', path: 'ui/app.jsx', files: {} },
      RUNTIME,
    ),
    title: '审查台',
    hostContext: () => CONTEXT,
    handlers: all,
  });
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { bridge, sent, handlers: all, flush };
}

describe('插件界面的桥', () => {
  it('代理就绪后交出界面：带严格 CSP 的文档与沙箱权限', () => {
    const { bridge, sent } = setup();
    bridge.handle({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready', params: {} });
    expect(sent).toHaveLength(1);
    const params = sent[0]?.['params'] as { html: string; sandbox: string; title: string };
    expect(sent[0]?.['method']).toBe('ui/notifications/sandbox-resource-ready');
    expect(params.sandbox).toBe(SANDBOX);
    expect(params.title).toBe('审查台');
    expect(params.html).toContain(`<meta http-equiv="Content-Security-Policy" content="${sandboxCsp()}">`);
    expect(params.html).toContain(JSON.stringify(RUNTIME));
    expect(params.html).not.toContain('<script src');
  });

  it('握手回宿主上下文；握手完成前推的通知排着，完成后按顺序发', async () => {
    const { bridge, sent, flush } = setup();
    bridge.notifyToolResult({ content: [{ type: 'text', text: 'done' }] });
    bridge.notifyHostContext();
    expect(sent).toEqual([]);
    bridge.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'ui/initialize',
      params: { protocolVersion: PROTOCOL_VERSION },
    });
    await flush();
    const result = sent[0]?.['result'] as {
      protocolVersion: string;
      hostContext: HostContext;
      hostCapabilities: object;
    };
    expect(result.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(result.hostContext).toEqual(CONTEXT);
    expect(result.hostCapabilities).not.toHaveProperty('message');
    bridge.handle({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} });
    expect(sent.slice(1).map((m) => m['method'])).toEqual([
      'ui/notifications/tool-result',
      'ui/notifications/host-context-changed',
    ]);
    bridge.notifyHostContext();
    expect(sent.at(-1)?.['method']).toBe('ui/notifications/host-context-changed');
  });

  it('调操作交给页面；参数不对、操作出错都回 JSON-RPC 错误', async () => {
    const failing = vi.fn(async () => {
      throw new Error('插件现在不可用');
    });
    const ok = setup();
    ok.bridge.handle({
      jsonrpc: '2.0',
      id: 'a',
      method: 'tools/call',
      params: { name: 'desk_status', arguments: { b: 1 } },
    });
    await ok.flush();
    expect(ok.handlers.callTool).toHaveBeenCalledWith('desk_status', { b: 1 });
    expect(ok.sent[0]).toEqual({
      jsonrpc: '2.0',
      id: 'a',
      result: { content: [{ type: 'text', text: '{"ok":true}' }], structuredContent: { ok: true } },
    });
    ok.bridge.handle({
      jsonrpc: '2.0',
      id: 'b',
      method: 'tools/call',
      params: { name: 'x', arguments: [1] },
    });
    await ok.flush();
    expect(ok.sent[1]?.['error']).toMatchObject({ code: -32602 });
    const bad = setup({ callTool: failing });
    bad.bridge.handle({ jsonrpc: '2.0', id: 'c', method: 'tools/call', params: { name: 'x' } });
    await bad.flush();
    expect(bad.sent[0]?.['error']).toEqual({ code: -32000, message: '插件现在不可用' });
  });

  it('发消息、打开链接、换显示方式、不认识的请求', async () => {
    const message = vi.fn(async () => {});
    const displayMode = vi.fn((mode: HostContext['displayMode']) => mode);
    const { bridge, sent, handlers, flush } = setup({ message, displayMode });
    bridge.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'ui/message',
      params: { role: 'user', content: [{ type: 'text', text: '解释第 3 条' }] },
    });
    bridge.handle({ jsonrpc: '2.0', id: 2, method: 'ui/open-link', params: { url: 'javascript:alert(1)' } });
    bridge.handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'ui/open-link',
      params: { url: 'https://example.com/a' },
    });
    bridge.handle({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: {} });
    bridge.handle({
      jsonrpc: '2.0',
      id: 5,
      method: 'ui/request-display-mode',
      params: { mode: 'fullscreen' },
    });
    bridge.handle({ jsonrpc: '2.0', id: 6, method: 'ui/request-display-mode', params: { mode: 'pip' } });
    await flush();
    expect(message).toHaveBeenCalledWith('解释第 3 条');
    expect(sent.find((m) => m['id'] === 2)?.['error']).toMatchObject({ code: -32602 });
    expect(handlers.openLink).toHaveBeenCalledWith('https://example.com/a');
    expect(sent.find((m) => m['id'] === 4)?.['error']).toMatchObject({ code: -32601 });
    expect(displayMode).toHaveBeenCalledTimes(1);
    expect(sent.find((m) => m['id'] === 5)?.['result']).toEqual({ mode: 'fullscreen' });
    expect(sent.find((m) => m['id'] === 6)?.['result']).toEqual({ mode: 'inline' }); // 不支持的方式回当前的
  });

  it('没有对话的位置不能发消息；不是 JSON-RPC 的消息不理', async () => {
    const { bridge, sent, flush } = setup();
    bridge.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'ui/message',
      params: { content: { type: 'text', text: 'hi' } },
    });
    bridge.handle({ method: 'tools/call', id: 9 });
    bridge.handle('hello');
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.['error']).toMatchObject({ code: -32601 });
  });
});

describe('沙箱', () => {
  it('里层文档装着源码和运行时代码（都当 JSON 放，< 转义），由一小段内联脚本执行运行时；写了 </script>、<!--<script 也截不断', () => {
    const source = 'const a = "</script><script>alert(1)</script>";';
    const bundle = { app: source, path: 'ui/app.jsx', files: { 'ui/lib/x.js': '"</script>"' } };
    // 运行时代码里有 <!--<script 时，直接内联成 <script> 会让浏览器进入「双重转义」状态，结尾的 </script> 不再收尾、把后面的文档吞掉
    const runtime = 'var a = "<!--<script>"; var b = "</script><script>alert(2)</script>"; /* --> */';
    const doc = appDocument(bundle, runtime);
    expect(doc).not.toContain('</script><script>alert(');
    expect(doc).not.toContain('<script src');
    const parsed = new DOMParser().parseFromString(doc, 'text/html');
    const scripts = [...parsed.querySelectorAll('script')];
    expect(scripts.map((script) => script.id || script.type || 'inline')).toEqual([
      'kw-plugin-app',
      'kw-plugin-runtime',
      'inline',
    ]);
    expect(JSON.parse(scripts[0]!.textContent!)).toEqual(bundle);
    expect(JSON.parse(scripts[1]!.textContent!)).toBe(runtime);
    expect(parsed.getElementById('root')).not.toBeNull();
    const csp = sandboxCsp();
    expect(csp).toContain("script-src 'unsafe-inline';");
    expect(csp).not.toMatch(/https?:/);
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).toContain("connect-src 'none'");
    expect(doc).toContain(`content="${csp}"`);
  });

  it('清单声明的地址进 CSP（照 ChatGPT Apps 的 widgetCSP）：能连的进 connect-src，资源地址进脚本、样式、图片、字体；两层同一份；能下载', () => {
    const policy = {
      connectDomains: ['https://api.example.com', 'wss://*.example.com:8443'],
      resourceDomains: ['https://cdn.example.com', 'bad value; script-src *'],
    };
    const csp = sandboxCsp(policy);
    expect(csp).toContain('connect-src https://api.example.com wss://*.example.com:8443;');
    expect(csp).toContain("script-src 'unsafe-inline' https://cdn.example.com;");
    expect(csp).toContain("style-src 'unsafe-inline' https://cdn.example.com;");
    expect(csp).toContain('img-src data: blob: https://cdn.example.com;');
    expect(csp).toContain('font-src data: https://cdn.example.com;');
    expect(csp).not.toContain('bad value');
    expect(sandboxCsp({ connectDomains: ['*'], resourceDomains: [] })).toContain('connect-src *;');
    // 路径、引号、分号这类混进来的一律滤掉
    expect(
      sandboxCsp({
        connectDomains: ['https://a.example.com/v1', "'self'", 'https://b.example.com'],
        resourceDomains: [],
      }),
    ).toContain('connect-src https://b.example.com;');
    expect(proxyDocument(policy)).toContain(`content="${csp}"`);
    expect(appDocument({ app: '', path: 'ui/app.jsx', files: {} }, '', policy)).toContain(`content="${csp}"`);
    expect(SANDBOX).toContain('allow-downloads');
    expect(SANDBOX).not.toContain('allow-same-origin');
  });

  it('代理页自己带同一份 CSP（导航不出去），就绪后报给页面', () => {
    const page = proxyDocument();
    expect(page).toContain(`content="${sandboxCsp()}"`);
    expect(sandboxCsp()).toContain("frame-src 'none'");
    expect(sandboxCsp()).toContain("form-action 'none'");
    expect(page).toContain('ui/notifications/sandbox-proxy-ready');
  });
});

describe('界面规则', () => {
  it('uiRules.json 和业务服务的 plugins/ui_rules.json 逐字相同（改了那边要原样拷过来）', () => {
    const here = readFileSync(join(__dirname, 'uiRules.json'), 'utf8');
    const server = readFileSync(
      join(__dirname, '../../../../server/src/knowwork_server/plugins/ui_rules.json'),
      'utf8',
    );
    expect(here).toBe(server);
  });
});
