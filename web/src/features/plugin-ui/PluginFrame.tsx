/**
 * 插件界面：沙箱代理（sandbox.ts）里放插件界面运行时和插件的源码，经桥（bridge.ts）照 MCP Apps 和页面通信。
 *
 * 两种显示方式，同一个界面（方案 tech-design-plugin-ui §8）：右侧标签里（inline，铺满那一栏）和全屏（fullscreen，铺满窗口）。
 * 换显示方式不换 iframe（外面靠样式铺满），这里只把新的显示方式推给界面。
 * refreshKey 变了推一次 tool-result 通知（本插件的工具在对话里被调用过，界面重新取数据）。主题、样式变量跟着页面变
 * （hostStyles.ts）。链接开新标签页：网页端是浏览器新标签，桌面端主窗口拦下交给系统浏览器。
 */
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { PluginBridge, type CallToolResult, type HostContext } from './bridge';
import { useHostLook, type HostLook } from './hostStyles';
import { appDocument, CLOSED, proxyDocument, SANDBOX, type AppFiles, type FramePolicy } from './sandbox';

export type DisplayMode = 'inline' | 'fullscreen';

export interface PluginFrameProps {
  /** 界面包：入口源码（ui/ 下的 .jsx）和 ui/ 下的其他文件 */
  readonly app: AppFiles;
  /** 清单里声明的能连、能加载资源的地址；不给就什么都连不了 */
  readonly policy?: FramePolicy;
  /** 插件界面运行时的代码（runtime.ts 取来的） */
  readonly runtime: string;
  readonly title: string;
  readonly displayMode: DisplayMode;
  readonly callTool: (name: string, args: Readonly<Record<string, unknown>>) => Promise<CallToolResult>;
  /** 以用户的名义往这段对话发一句；不给就是这里不能发 */
  readonly sendMessage?: (text: string) => Promise<void>;
  /** 界面要换显示方式（例如自己要全屏）；不给就是不能换 */
  readonly onDisplayMode?: (mode: DisplayMode) => void;
  /** 变了就推一次刷新 */
  readonly refreshKey?: number;
}

const DESKTOP = typeof window !== 'undefined' && 'knowworkShell' in window;

function contextOf(look: HostLook, displayMode: DisplayMode, box: DOMRect | undefined): HostContext {
  return {
    theme: look.theme,
    styles: { variables: look.variables },
    displayMode,
    availableDisplayModes: ['inline', 'fullscreen'],
    containerDimensions: { width: Math.round(box?.width ?? 0), height: Math.round(box?.height ?? 0) },
    locale: 'zh-CN',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    platform: DESKTOP ? 'desktop' : 'web',
  };
}

export function PluginFrame(props: PluginFrameProps) {
  const { app, runtime, title, displayMode, refreshKey } = props;
  const policy = props.policy ?? CLOSED;
  const canMessage = props.sendMessage !== undefined;
  const frame = useRef<HTMLIFrameElement>(null);
  const bridge = useRef<PluginBridge | null>(null);
  const look = useHostLook();
  const page = useMemo(() => appDocument(app, runtime, policy), [app, runtime, policy]);
  // 里层继承外层代理的 CSP：代理用同一份地址
  const proxy = useMemo(() => proxyDocument(policy), [policy]);
  // 桥的回调要拿到最新的 props 与外观，但桥本身（握手状态）跟着这份界面走
  const latest = useRef({ props, look });
  useLayoutEffect(() => {
    latest.current = { props, look };
  });

  // 换了界面（源码、能不能发消息）就换一座桥；只认自己放出去的这个 iframe 的消息
  useEffect(() => {
    const current = new PluginBridge(() => frame.current?.contentWindow, {
      document: page,
      title,
      hostContext: () =>
        contextOf(
          latest.current.look,
          latest.current.props.displayMode,
          frame.current?.getBoundingClientRect(),
        ),
      handlers: {
        callTool: (name, args) => latest.current.props.callTool(name, args),
        ...(canMessage
          ? { message: (text: string) => latest.current.props.sendMessage?.(text) ?? Promise.resolve() }
          : {}),
        openLink: async (url) => {
          window.open(url, '_blank', 'noopener,noreferrer');
        },
        displayMode: (mode) => {
          const change = latest.current.props.onDisplayMode;
          if (!change || mode === 'pip') return latest.current.props.displayMode;
          change(mode);
          return mode;
        },
      },
    });
    bridge.current = current;
    const onMessage = (event: MessageEvent) => {
      if (frame.current && event.source === frame.current.contentWindow) current.handle(event.data);
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      current.teardown();
      bridge.current = null;
    };
  }, [page, title, canMessage]);

  // 主题、样式变量变了推给界面（第一次的外观在握手时给）
  const seenLook = useRef(look);
  useEffect(() => {
    if (seenLook.current === look) return;
    seenLook.current = look;
    bridge.current?.notifyHostContext();
  }, [look]);

  // 显示方式变了（进出全屏）推给界面，界面按它换排版（第一次的显示方式在握手时给）
  const seenMode = useRef(displayMode);
  useEffect(() => {
    if (seenMode.current === displayMode) return;
    seenMode.current = displayMode;
    bridge.current?.notifyHostContext();
  }, [displayMode]);

  // 尺寸变了推给界面（界面自己按窗口宽度排版，这里只是照规范告诉它）
  useEffect(() => {
    const element = frame.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => bridge.current?.notifyHostContext());
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // 本插件的工具在对话里被调用过，推一次让界面重新取数据
  const seenRefresh = useRef(refreshKey);
  useEffect(() => {
    if (refreshKey === undefined || refreshKey === seenRefresh.current) return;
    seenRefresh.current = refreshKey;
    bridge.current?.notifyToolResult({ content: [] });
  }, [refreshKey]);

  return <iframe ref={frame} className="kw-plugin-frame" title={title} sandbox={SANDBOX} srcDoc={proxy} />;
}
