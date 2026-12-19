/**
 * 右键菜单与「…」按钮：直接用官方 dsh-client-ui-context-menu 的登记表（MenuRegistry）、菜单 store、触发绑定、浮层
 * （MenuOverlay）和按钮（ContextMenuButton）；这里只是把它们接起来的薄控制器，照官方入口
 * （@deepseek-ai/dsh-client-ui-context-menu 0.2.3-alpha.4 src/client/index.ts 的 apply）去掉 cordis 写的：
 * 打开、关闭、同一处再点一次关掉、开着时点外面或按 Esc 关掉、选中后执行、失败给提示，规则都同官方。
 * 菜单项由各处按目标种类登记（contextMenus.register），例如左栏的会话菜单（features/sidebar/sessionMenu.ts）。
 */
import { useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';
import { MENU_TRANSITION_MS } from '@deepseek-ai/dsh-client-ui-primitives/src/client/MenuSurface.tsx';
import { MenuRegistry } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/registry.ts';
import { createMenuStore } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/store.ts';
import { menuTargetKey } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/target-key.ts';
import { isContextMenuTrigger } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/external-trigger.ts';
import { createContextMenuBindings } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/trigger.ts';
import { MenuOverlay } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/View.tsx';
import { ContextMenuButton } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/Button.tsx';
import { dictionaries } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/locales.ts';
import type {
  ContextMenuTarget,
  MenuContribution,
  MenuPoint,
  MenuResolution,
} from '@deepseek-ai/dsh-client-ui-context-menu/src/client/types.ts';
import type { ContextMenuTargetMap } from '@deepseek-ai/dsh-client-ui-context-menu/client';
import { translator } from './locale';
import { bindStore, valueHook } from './store';

/** 菜单项旁显示的快捷键（官方快捷键目录的一条）；没有快捷键目录时为空 */
export interface ShortcutEntry {
  readonly id: string;
  readonly label: string;
  readonly keys: readonly string[];
}

/** 菜单项的图标由使用方按图标键给（官方经 contextMenu.icon 席位） */
export type MenuIconRenderer = (key: string) => ReactNode;

const t = translator((dictionaries as Record<string, Record<string, string>>)['zh'] ?? {});
const handle = createMenuStore();
const view = bindStore(handle);
const targetSource = createSnapshotStore<ContextMenuTarget | null>(null);
const opener = createSnapshotStore<string | null>(null);
let sequence = 0;
let active:
  | { resolution: MenuResolution; unsubscribe: () => void; target: ContextMenuTarget; point: MenuPoint }
  | undefined;
let closeTimer: ReturnType<typeof setTimeout> | undefined;
let openingTimer: ReturnType<typeof setTimeout> | undefined;
let finishOpening: (() => void) | undefined;
let returnFocus: HTMLElement | null = null;

function notify(text: string, success = false): void {
  sequence += 1;
  view.actions.notify({ id: sequence, text, success });
}

const registry = new MenuRegistry((message) => notify(message ?? t('failed')));

function cancelOpening(): void {
  clearTimeout(openingTimer);
  finishOpening?.();
  finishOpening = undefined;
  active?.unsubscribe();
  active?.resolution.dispose();
  active = undefined;
  targetSource.set(null);
  opener.set(null);
}

function dismiss(replacing: boolean): void {
  cancelOpening();
  clearTimeout(closeTimer);
  if (view.getSnapshot().target === null) return;
  view.actions.exit(replacing);
  closeTimer = setTimeout(
    () => view.actions.close(),
    replacing ? MENU_TRANSITION_MS.replace : MENU_TRANSITION_MS.dismiss,
  );
}

function close(): void {
  dismiss(false);
}

function show(target: ContextMenuTarget, point: MenuPoint): void {
  const focused = document.activeElement;
  if (focused === null || focused.closest('[data-context-menu]') === null)
    returnFocus = focused as HTMLElement | null;
  dismiss(true);
  const resolution = registry.resolve(target);
  targetSource.set(target);
  let displayed = false;
  const publish = () => {
    if (displayed) view.actions.items(resolution.source.getSnapshot());
  };
  const occurrence = { resolution, unsubscribe: resolution.source.subscribe(publish), target, point };
  active = occurrence;
  const delay = new Promise<void>((resolve) => {
    finishOpening = resolve;
    openingTimer = setTimeout(resolve, MENU_TRANSITION_MS.prepare);
  });
  void Promise.all([resolution.ready, delay]).then(() => {
    if (active !== occurrence) return;
    clearTimeout(closeTimer);
    view.actions.open(target, point);
    displayed = true;
    publish();
  });
}

/** 右键、长按：同一处同一目标再来一次就关掉（同官方） */
function gesture(target: ContextMenuTarget, point: MenuPoint, owner?: string): void {
  const previous = active;
  if (
    previous !== undefined &&
    Math.hypot(previous.point.x - point.x, previous.point.y - point.y) <= 4 &&
    menuTargetKey(previous.target) === menuTargetKey(target)
  ) {
    close();
    return;
  }
  show(target, point);
  if (owner !== undefined) opener.set(owner);
}

function select(id: string): void {
  const selected = active?.resolution;
  active?.unsubscribe();
  active = undefined;
  targetSource.set(null);
  opener.set(null);
  dismiss(false);
  selected?.select(id);
  selected?.dispose();
}

const bindings = createContextMenuBindings(gesture, () => true);

export const contextMenus = {
  /** 登记一种目标的菜单项；返回撤销登记 */
  register: <K extends keyof ContextMenuTargetMap>(input: MenuContribution<K>) => registry.register(input),
  close,
  notify,
};

/** 官方组件要的 useContextMenu（右键、键盘菜单键都经它） */
export const useContextMenu = () => bindings;

/** 官方组件要的 useContextMenuTarget：当前开着的菜单是对着哪个目标的（例如右侧工作区的标签） */
export function useContextMenuTarget<R>(selector: (value: ContextMenuTarget | null) => R): R {
  return useSyncExternalStore(targetSource.subscribe, () => selector(targetSource.getSnapshot()));
}

/** 官方组件要的 useContextMenuOpener：当前开着的菜单是哪个按钮或行打开的 */
export function useContextMenuOpener<R>(selector: (value: string | null) => R): R {
  return useSyncExternalStore(opener.subscribe, () => selector(opener.getSnapshot()));
}

function useOpener<R>(selector: (value: string | null) => R): R {
  return useContextMenuOpener(selector);
}

function useRegisteredKinds<R>(selector: (kinds: readonly (keyof ContextMenuTargetMap)[]) => R): R {
  return useSyncExternalStore(registry.registeredKinds.subscribe, () =>
    selector(registry.registeredKinds.getSnapshot()),
  );
}

function toggle(button: string, target: ContextMenuTarget, point: MenuPoint): void {
  if (opener.getSnapshot() === button) {
    close();
    return;
  }
  show(target, point);
  opener.set(button);
}

type ButtonProps = Parameters<typeof ContextMenuButton>[0];

/** 官方 renderFactorySlot('contextMenu.button', …) 的那颗「…」按钮 */
export function renderContextMenuButton(
  props: Pick<ButtonProps, 'target' | 'label' | 'size' | 'opener'>,
): ReactNode {
  return (
    <ContextMenuButton
      {...(props as ButtonProps)}
      useOpener={useOpener as ButtonProps['useOpener']}
      useRegisteredKinds={useRegisteredKinds as ButtonProps['useRegisteredKinds']}
      toggle={toggle}
    />
  );
}

type OverlayProps = Parameters<typeof MenuOverlay>[0];

/** 菜单浮层与菜单的提示：页面挂一份。开着时点外面、按 Esc 关掉（同官方） */
export function ContextMenuOverlay({
  shortcuts,
  renderIcon,
}: {
  readonly shortcuts: readonly ShortcutEntry[];
  readonly renderIcon: MenuIconRenderer;
}) {
  useDismissal();
  const renderSlot = ((name: string, props: { icon?: { key: string } }) =>
    name === 'contextMenu.icon' && props.icon
      ? renderIcon(props.icon.key)
      : null) as OverlayProps['renderSlot'];
  return (
    <MenuOverlay
      useStore={view.useStore as OverlayProps['useStore']}
      actions={view.actions as OverlayProps['actions']}
      renderSlot={renderSlot}
      close={close}
      select={select}
      returnFocus={() => returnFocus}
      useCatalog={valueHook(shortcuts) as unknown as OverlayProps['useCatalog']}
      t={t as OverlayProps['t']}
    />
  );
}

/** 开着菜单时点外面、在别处右键、按 Esc 关掉（同官方）；浮层挂着时才听 */
function useDismissal(): void {
  useEffect(() => {
    attach();
    return detach;
  }, []);
}

function outside(event: PointerEvent): void {
  const target = event.target as Node;
  if (
    event.button === 2 ||
    isContextMenuTrigger(target) ||
    (target as Partial<Element>).closest?.('[role="menu"]')
  )
    return;
  close();
}

function onContext(event: MouseEvent): void {
  if (!event.defaultPrevented) close();
}

function escape(event: KeyboardEvent): void {
  if (active !== undefined && view.getSnapshot().target === null && event.key === 'Escape') {
    event.preventDefault();
    event.stopImmediatePropagation();
    close();
  }
}

function attach(): void {
  document.addEventListener('pointerdown', outside);
  document.addEventListener('contextmenu', onContext);
  window.addEventListener('keydown', escape, true);
}

function detach(): void {
  document.removeEventListener('pointerdown', outside);
  document.removeEventListener('contextmenu', onContext);
  window.removeEventListener('keydown', escape, true);
}
