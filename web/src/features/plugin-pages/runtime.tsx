/**
 * 插件页面的运行环境：照官方网页端的启动次序（dsh-web-frontend、dsh-client-ui-renderer 0.4.0-rc.1），用官方的模块
 * 加载器、插槽登记表和渲染器在我们的页面里跑官方写法的客户端插件。只开三个位置：左栏入口（sidebar.panellist）、
 * 整页（main）、对话右侧的标签（sidebar.right.pane.tab）；登记到别的插槽不报错，也不显示。
 *
 * 给插件的服务：
 * - remote：页面调自己的后端，写法同官方 ctx.remote.<服务>.<方法>(参数)，经业务服务认人、核对后到宿主；
 * - layout：官方的选页面（selectPanel）；sidebarRightTabs、sidebarRight：右侧工作区的官方登记表和控制器，和文件标签同一套；
 * - knowwork：newChat(text) 开一段新对话并把这句话填进输入框，由人发出；onToolDone(工具名, done) 智能体在对话里用完这几个
 *   工具时叫一声，页面好重新取数据。
 *
 * 每个位置各画一遍官方的 root 插槽、用上下文告诉它画哪一块（Place）：插件的内容分散在我们自己的左栏、页面、右栏里，
 * 不把整个应用搬进官方的渲染树，运行环境起来时别的地方也不会重新挂载。
 */
import * as React from 'react';
import { Component, createContext, useContext, useMemo, type ReactNode } from 'react';
import * as JsxRuntime from 'react/jsx-runtime';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import * as Cordis from '@deepseek-ai/cordis';
import Loader from '@deepseek-ai/cordis-plugin-loader';
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/src/client/index.ts';
import { en } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts';
import { zh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts';
import { createClientModuleSystem } from '@deepseek-ai/dsh-client-modules/src/client/index.ts';
import * as ClientStore from '@deepseek-ai/dsh-client-store';
import * as Dockkit from '@deepseek-ai/dsh-client-ui-dockkit/client';
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives/src/client/index.ts';
import { createDocumentPortal } from '@deepseek-ai/dsh-client-ui-renderer/src/client/document-portal.tsx';
import { bindDocumentViewport } from '@deepseek-ai/dsh-client-ui-renderer/src/client/document-viewport.ts';
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/src/client/registry.ts';
import { createSlotRenderer } from '@deepseek-ai/dsh-client-ui-renderer/src/client/scoped-slots.tsx';
import { DocumentStyles } from '@deepseek-ai/dsh-client-ui-renderer/src/client/styles/document-styles.ts';
import * as UiSlots from '@deepseek-ai/dsh-client-ui-slots/src/client/index.ts';
import { callPluginBackend, type PluginPage } from '../../api/pluginPages';
import { slotItems, type PluginModules } from '../../slots/registry';
import { pluginInstaller } from '../plugins/installer';
import { controller, tabs } from '../workspace-pane/pane';
import { graphOf, pagesToLoad, type Refused } from './graph';
import { onToolDone } from './toolDone';
import { notLoaded, pluginPath, usePluginPages, type PlaceProps, type PluginSlot } from './store';

type Slots = InstanceType<typeof SlotRegistry>;
type RenderSlot = (name: string, given: object, options: object) => ReactNode;

/** 官方登记项里我们用到的几样（官方的类型按插槽逐个收窄，这里三种一起看） */
interface SlotEntry {
  readonly module?: string;
  readonly options: {
    readonly id?: string;
    readonly key?: string;
    readonly order?: number;
    readonly label?: string | (() => string);
  };
}

/** 去别的页面：由使用端的外壳接上路由（PluginPagesHost） */
let go: (path: string, state?: unknown) => void = () => undefined;
export const setNavigator = (next: typeof go) => {
  go = next;
};

const panel = ClientStore.createSnapshotStore<{ activePanelId: string | null }>({ activePanelId: null });
export const setActivePanel = (id: string | null) => panel.set({ activePanelId: id });

/** 平台一直给的模块，同官方的共享基线；用到才下载的（antd 等）由扩展登记 */
const BASE_MODULES: Readonly<Record<string, unknown>> = {
  react: React,
  'react/jsx-runtime': JsxRuntime,
  'react-dom': ReactDOM,
  'react-dom/client': ReactDOMClient,
  '@deepseek-ai/cordis': Cordis,
  '@deepseek-ai/dsh-client-store': ClientStore,
  '@deepseek-ai/dsh-client-ui-slots': UiSlots,
  '@deepseek-ai/dsh-client-ui-dockkit': Dockkit,
  '@deepseek-ai/dsh-client-ui-primitives': Primitives,
};

/** 给扩展核对开发参考用 */
export const BASE_MODULE_NAMES: readonly string[] = Object.keys(BASE_MODULES);

const extraModules = (): readonly PluginModules[] => slotItems('plugins.modules');
const provided = (name: string) =>
  Object.hasOwn(BASE_MODULES, name) || extraModules().some((group) => group.names.includes(name));

const PlaceContext = createContext<PlaceProps | null>(null);

/** 占住官方的 root 插槽：这里要画哪一块，由外面的上下文说 */
function PlaceRoot({ renderSlot }: { readonly renderSlot: RenderSlot }) {
  const place = useContext(PlaceContext);
  if (place === null) return null;
  const { slot, entryKey, given = {}, hookContext } = place;
  return renderSlot(slot, given, {
    ...(slot === 'sidebar.panellist' ? { only: entryKey } : { entryKey }),
    ...(hookContext === undefined ? {} : { hookContext }),
  });
}

/** 右侧标签的内容用官方的 useTabInfo：标签信息由右侧工作区算好带进来 */
const passTabInfo = (_standard: unknown, useTabInfo: unknown) => useTabInfo;

const CHILDREN = {
  'sidebar.panellist': { kind: 'list', scope: 'root' },
  main: { kind: 'keyed', scope: 'root' },
  'sidebar.right.pane.tab': {
    kind: 'keyed',
    scope: 'root',
    inject: { hooks: { tabInfo: passTabInfo } },
  },
};

/** 官方渲染器自己包住插件的错；它判定为「装配错误」的（插件登记的写法不对）会往外抛，在这里拦下，别连累左栏和整个页面 */
class PlaceBoundary extends Component<{ readonly children: ReactNode }, { readonly failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    return this.state.failed ? <div data-slot-error="" /> : this.props.children;
  }
}

/** 官方渲染器要一个「当前会话」的来源：我们的三个位置都不按官方会话取东西，一直给空的 */
const NO_SESSION = { key: undefined, hooks: {}, keyedHooks: {}, props: {}, ctx: undefined };
const noSession = { getSnapshot: () => NO_SESSION, subscribe: () => () => undefined };

let pages: readonly PluginPage[] = [];

/** 后端在云端的经业务服务，在这台电脑上的经桌面端；方法自己报的错照原话抛给页面 */
async function call(page: PluginPage, method: string, args: readonly unknown[]): Promise<unknown> {
  const { value, error } = page.onDevice
    ? ((await pluginInstaller()?.call?.(page.name, method, args)) ?? { error: '请在桌面端里用这个插件' })
    : await callPluginBackend(page.id, method, args);
  if (error !== undefined) throw new Error(error);
  return value;
}

/** 一个服务的全部方法；插件停用后再调按「没有启用」报 */
const serviceProxy = (service: string) => {
  const methods = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  return new Proxy(
    {},
    {
      get(_target, method) {
        // then：有人 await 这个服务时别被当成 Promise
        if (typeof method !== 'string' || method === 'then') return undefined;
        const known = methods.get(method);
        if (known) return known;
        const run = async (...args: unknown[]) => {
          const owner = pages.find((page) => page.service === service);
          if (owner === undefined) throw new Error('这个插件没有对你启用');
          return call(owner, method, args);
        };
        methods.set(method, run);
        return run;
      },
    },
  );
};

const services = new Map<string, object>();

/**
 * ctx.remote.<服务>.<方法>()：服务名对到插件。同一个服务、同一个方法每次给的是同一个对象：页面会把它们写进 useEffect 的依赖，
 * 每次都给新的就会一直重新取数据。
 */
const remote = new Proxy(
  {},
  {
    get(_target, service) {
      if (typeof service !== 'string' || !pages.some((page) => page.service === service)) return undefined;
      const proxy = services.get(service) ?? serviceProxy(service);
      services.set(service, proxy);
      return proxy;
    },
  },
);

const labelOf = ({ options }: SlotEntry) =>
  (typeof options.label === 'function' ? options.label() : options.label) || options.id || '';

async function start(first: readonly PluginPage[]) {
  const target = {
    mode: 'queue' as const,
    pendingQueue: [] as unknown[],
    load(registration: unknown) {
      this.pendingQueue.push(registration);
    },
    create: () => undefined,
  };
  // 官方打出来的客户端包都往这个全局登记
  (window as unknown as { __ModuleLoader__: unknown }).__ModuleLoader__ = target;
  const modules = createClientModuleSystem(
    target as never,
    { id: '@deepseek-ai/dsh-client-modules', exports: {} },
    {
      boot: graphOf(first),
      staticModules: [
        ...Object.entries(BASE_MODULES).map(([id, exports]) => ({ id, factory: () => exports })),
        // 登记名字就够：真用到时才取，取的时候已经下载好了（loadExtras）
        ...extraModules().flatMap((group) =>
          group.names.map((id) => ({
            id,
            factory: () => {
              const exports = extras.get(group)?.exports[id];
              if (exports === undefined) throw new Error(`${id} 还没有下载`);
              return exports;
            },
          })),
        ),
      ] as never,
    },
  );
  const ctx = new Cordis.Context();
  await ctx.plugin(Loader as never, {} as never);
  const loader = (ctx as unknown as { loader: Loader }).loader;
  loader.internal = modules as never;
  ctx.reflect.provide('modules', modules);
  const slots: Slots = new SlotRegistry(ctx);
  slots.install(createSlotRenderer());
  slots.installScope('session', { current: noSession, bindingSource: () => noSession } as never);
  const locale = new LocaleRuntime(ctx);
  locale.register('common', { zh, en });
  ctx.reflect.provide('locale', locale);
  slots.installLocale(locale);
  new DocumentStyles(document.head, modules).mount();
  const Portal = createDocumentPortal(document);
  slots.provideRoot({
    hooks: { panelInfo: panel },
    props: { useDocumentPortal: () => Portal, useDocumentViewport: bindDocumentViewport(document) },
  } as never);
  ctx.reflect.provide('sidebarRightTabs', tabs);
  ctx.reflect.provide('sidebarRight', controller);
  ctx.reflect.provide('layout', {
    panelInfo: panel,
    selectPanel: (id: string | null) => go(id === null ? '/chat' : pluginPath(id)),
  });
  ctx.reflect.provide('remote', remote);
  ctx.reflect.provide('knowwork', {
    newChat: (text: string) => go('/chat', { text: String(text) }),
    onToolDone,
  });
  slots.register({ name: 'root', children: CHILDREN } as never, PlaceRoot as never);

  const entries = (slot: PluginSlot) => slots.entries(slot as never) as unknown as readonly SlotEntry[];
  /** 登记的插件是谁：套平台主题要知道它用没用 antd */
  const pageAt = (slot: PluginSlot, key: string) => {
    const found = entries(slot).find(({ options }) => options.key === key || options.id === key);
    return pages.find((page) => page.name === found?.module);
  };

  function Place(props: PlaceProps) {
    const { slot, entryKey, given, hookContext } = props;
    const place = useMemo(
      () => ({ slot, entryKey, given, hookContext }),
      [slot, entryKey, given, hookContext],
    );
    const used = pageAt(slot, entryKey)?.external ?? [];
    const content = (
      <PlaceBoundary>
        <PlaceContext.Provider value={place}>
          {slots.renderSlot('root' as never, {} as never)}
        </PlaceContext.Provider>
      </PlaceBoundary>
    );
    return extraModules()
      .filter((group) => group.names.some((name) => used.includes(name)))
      .reduce<ReactNode>((inner, group) => {
        const Wrap = extras.get(group)?.Wrap;
        return Wrap ? <Wrap>{inner}</Wrap> : inner;
      }, content);
  }

  const publish = () => {
    const menus = entries('sidebar.panellist')
      .filter(({ options }) => options.id)
      .toSorted((a, b) => (a.options.order ?? 0) - (b.options.order ?? 0))
      .map((entry) => {
        const owner = pages.find((page) => page.name === entry.module);
        return {
          id: entry.options.id!,
          label: labelOf(entry),
          onDevice: owner?.onDevice,
          ...(owner?.defaultHidden ? { defaultHidden: true } : {}),
        };
      });
    const keys = (slot: PluginSlot) => entries(slot).flatMap(({ options }) => options.key ?? []);
    // 一个插件登记了几个时用头一个
    const firstOf = (slot: PluginSlot, name: string) =>
      entries(slot).find(({ module, options }) => module === name && options.key)?.options.key;
    usePluginPages.setState({
      menus,
      mains: keys('main'),
      panes: keys('sidebar.right.pane.tab'),
      views: Object.fromEntries(
        pages.map(({ id, name }) => {
          const page = firstOf('main', name);
          const tab = firstOf('sidebar.right.pane.tab', name);
          // 内容和标签类型分两处登记，两样都有了才打得开
          const pane = tabs.entries().some(({ id: known }) => known === tab) ? tab : undefined;
          return [id, { ...(page ? { page } : {}), ...(pane ? { pane } : {}) }];
        }),
      ),
      Place,
    });
  };
  for (const slot of Object.keys(CHILDREN)) slots.subscribe(slot as never, publish);
  tabs.subscribe(publish);
  await modules.entries.start(loader, modules.manifest);
  publish();
  return modules;
}

const extras = new Map<PluginModules, Awaited<ReturnType<PluginModules['load']>>>();

/** 下载这些插件要的共享模块；下载不了的那几个插件这次不加载 */
async function loadExtras(wanted: readonly PluginPage[]): Promise<readonly Refused[]> {
  const broken = new Set<string>();
  const needed = extraModules().filter(
    (group) =>
      !extras.has(group) && wanted.some((page) => page.external.some((name) => group.names.includes(name))),
  );
  await Promise.all(
    needed.map(async (group) => {
      try {
        extras.set(group, await group.load());
      } catch {
        for (const name of group.names) broken.add(name);
      }
    }),
  );
  return wanted
    .filter((page) => page.external.some((name) => broken.has(name)))
    .map((page) => ({ page, reason: '页面要用的组件没能下载，请刷新重试' }));
}

let running: ReturnType<typeof start> | undefined;
let queue: Promise<void> = Promise.resolve();

async function apply(listed: readonly PluginPage[]): Promise<void> {
  const { load, refused } = pagesToLoad(listed, provided);
  const undownloaded = await loadExtras(load);
  const lost = new Set(undownloaded.map(({ page }) => page));
  pages = load.filter((page) => !lost.has(page));
  if (running === undefined) running = start(pages);
  else await (await running).entries.sync(graphOf(pages));
  const modules = await running;
  // 首次启动时的失败官方只记在各自的 importError 里，之后的在 entries.state 里
  const failed = new Set([
    ...modules.entries.state.getSnapshot().failures.map((failure) => failure.id),
    ...pages.filter((page) => modules.importError(page.name) !== undefined).map((page) => page.name),
  ]);
  usePluginPages.setState({
    loading: false,
    failures: [
      ...[...refused, ...undownloaded].map(({ page, reason }) => ({ title: page.title, reason })),
      ...pages
        .filter((page) => failed.has(page.name))
        .map(({ title }) => ({ title, reason: '页面代码没能运行，请联系插件的作者' })),
    ],
  });
}

/** 换成这些插件：新的装上、没了的撤掉、换了版本的重新加载。一次一次排着做 */
export function syncPluginPages(listed: readonly PluginPage[]): Promise<void> {
  queue = queue.then(() => apply(listed)).catch(notLoaded);
  return queue;
}
