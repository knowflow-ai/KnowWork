/**
 * 插件界面放在右侧标签里（和文件标签排在同一条上，chat/hooks/fileTabs.ts），铺满那一栏；标签条上的「全屏」、或者界面自己
 * 要全屏时铺满整个窗口（照 ChatGPT 应用的全屏）。没有对话里的卡片：对话里由智能体的回答讲结果，回答下方用到了这个插件、
 * 刚装好它的那一行带「打开」（AnswerNotices），输入框的「+」里也能打开（Composer）。
 *
 * 全屏是同一个界面靠样式铺满窗口，不另开一份：另开一份要重新加载运行时、重新取数据，界面里的筛选、打开的抽屉、填了一半的
 * 表单也都丢了；iframe 在页面里挪个位置也会重新加载，所以不挪到弹层里，原地铺满（上层元素不能带 transform，否则铺不满）。
 */
import { useCallback, useEffect, useRef } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Collapse, Expand } from '@openai/apps-sdk-ui/components/Icon';
import type { PluginUi, PluginWithUi } from '../../api/pluginUis';
import { readableError } from '../../api/http';
import { Empty } from '../../ui/Empty';
import { Skeleton } from '../../ui/Skeleton';
import { fullscreenKey, useFullscreen } from './fullscreen';
import { PluginFrame, type DisplayMode } from './PluginFrame';
import type { FramePolicy } from './sandbox';
import { usePluginRuntime } from './runtime';
import { pluginBuildOf, pluginTitle, usePluginApp, type PluginSurface } from './surface';

interface Props {
  readonly surface: PluginSurface;
  readonly plugin: PluginWithUi;
  readonly ui: PluginUi;
}

const NO_DOMAINS: readonly string[] = [];
const policies = new WeakMap<PluginUi, FramePolicy>();

/** 界面在清单里声明的地址（方案 tech-design-plugin-ui 8.3）：同一个界面给同一个对象，iframe 不因重新渲染重建 */
function policyOf(ui: PluginUi): FramePolicy {
  const known = policies.get(ui);
  if (known) return known;
  const policy = {
    connectDomains: ui.connectDomains ?? NO_DOMAINS,
    resourceDomains: ui.resourceDomains ?? NO_DOMAINS,
  };
  policies.set(ui, policy);
  return policy;
}

function PluginApp({ surface, plugin, ui, displayMode }: Props & { readonly displayMode: DisplayMode }) {
  const source = usePluginApp(plugin, ui.id);
  const runtime = usePluginRuntime();
  const key = fullscreenKey(plugin.id, ui.id);
  const open = useFullscreen((state) => state.open);
  const close = useFullscreen((state) => state.close);
  const callTool = useCallback(
    (tool: string, args: Readonly<Record<string, unknown>>) => surface.callTool(plugin, tool, args),
    [surface, plugin],
  );
  const onDisplayMode = useCallback(
    (mode: DisplayMode) => (mode === 'fullscreen' ? open(key) : close()),
    [open, close, key],
  );
  if (source.isPending || runtime.isPending) return <Skeleton rows={3} />;
  if (source.isError || runtime.isError)
    return (
      <Empty
        title="插件界面没能打开"
        description={readableError(source.error ?? runtime.error, '请稍后再试')}
      />
    );
  return (
    <PluginFrame
      // 换了包（摘要变了）就整个重建 iframe：开着的标签也换上新代码，不用刷新页面
      key={pluginBuildOf(plugin)}
      app={source.data}
      policy={policyOf(ui)}
      runtime={runtime.data}
      title={ui.title}
      displayMode={displayMode}
      callTool={callTool}
      onDisplayMode={onDisplayMode}
      refreshKey={surface.finished[plugin.id] ?? 0}
      {...(surface.sendMessage ? { sendMessage: surface.sendMessage } : {})}
    />
  );
}

/** 全屏时 Esc 退出：在最外层先接住，免得窄屏时外面的抽屉也跟着关掉（焦点在界面里时按键到不了页面，点「退出全屏」） */
function useEscapeToExit(active: boolean, exit: () => void) {
  useEffect(() => {
    if (!active) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      exit();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [active, exit]);
}

/** 右侧标签里的插件界面：铺满那一栏；轮到它全屏时同一个界面铺满窗口，顶上一行插件名和「退出全屏」 */
export function PluginPanel(props: Props) {
  const full = useFullscreen((state) => state.key === fullscreenKey(props.plugin.id, props.ui.id));
  const close = useFullscreen((state) => state.close);
  const title = pluginTitle(props.plugin, props.ui.title);
  const exitButton = useRef<HTMLButtonElement>(null);
  useEscapeToExit(full, close);
  useEffect(() => {
    if (full) exitButton.current?.focus();
  }, [full]);
  return (
    <div
      className={full ? 'kw-plugin-panel is-fullscreen' : 'kw-plugin-panel'}
      {...(full ? { role: 'dialog', 'aria-modal': true, 'aria-label': title } : {})}
    >
      {full ? (
        <header className="kw-plugin-fullscreen-head">
          <h2 className="kw-plugin-fullscreen-title">{title}</h2>
          <Button
            ref={exitButton}
            color="secondary"
            variant="ghost"
            size="sm"
            uniform
            aria-label="退出全屏"
            onClick={close}
          >
            <Collapse />
          </Button>
        </header>
      ) : null}
      <PluginApp {...props} displayMode={full ? 'fullscreen' : 'inline'} />
    </div>
  );
}

/** 标签条右端（窄屏是抽屉标题栏）的「全屏」 */
export function FullscreenButton({ id }: { readonly id: string }) {
  const open = useFullscreen((state) => state.open);
  return (
    <Button color="secondary" variant="ghost" size="sm" uniform aria-label="全屏" onClick={() => open(id)}>
      <Expand />
    </Button>
  );
}
