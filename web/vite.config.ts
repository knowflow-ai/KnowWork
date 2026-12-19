import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, loadEnv, type Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { pluginRuntimeConfig } from './vite.plugin-runtime.config';

// 扩展包入口（导出 install(register)）的绝对路径；不设就是开源构建
const extensionEntry = (mode: string) => loadEnv(mode, '.', 'KNOWWORK_').KNOWWORK_WEB_EXTENSIONS || '';
// 扩展包的根：入口文件往上两级（<包>/src/index.ts）
const extensionRoot = (entry: string) => entry.replace(/[\\/][^\\/]+[\\/][^\\/]+$/, '');
// 依赖目录的真实位置：git 工作树里 node_modules 常是软链到主目录的，真实路径不在项目根下，开发服务器不放行
// （报 outside of Vite serving allow list）。页面用缓存里的依赖块时直接来要它引用的组件库样式，被拒就整页加载失败
// （Failed to fetch dynamically imported module）
const dependencyRoot = () => realpathSync(fileURLToPath(new URL('./node_modules', import.meta.url)));

// 直接复用的 DSH 官方客户端包：按源码编译（包对外导出 ./src/*）。
// - 各包的 /client 入口指向官方客户端专用的模块加载格式，浏览器直接用不了：官方组件用到的控件库入口指到我们的转接文件；
// - 不进开发服务器的依赖预打包（esbuild 不处理 CSS module），测试时也交给 Vite 编译。名单在启动时从 package.json 取，
//   新装了官方包要重启开发服务器。
const OFFICIAL_PACKAGES = Object.keys(
  (JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> })
    .dependencies,
).filter((name) => name.startsWith('@deepseek-ai/'));
const officialAliases = [
  { find: /^@deepseek-ai\/dsh-client-ui-primitives\/client$/, replacement: '/src/official/primitives.ts' },
  // 停靠引擎的 /client 入口在源码里只是转出（没有接官方插件），直接指到源码
  {
    find: /^@deepseek-ai\/dsh-client-ui-dockkit\/client$/,
    replacement: fileURLToPath(new URL('./node_modules/@deepseek-ai/dsh-client-ui-dockkit/src/client/index.ts', import.meta.url)),
  },
];

// 开发服务器上也给 /embed/v1/widget.js（网页嵌入脚本）：每次请求按 vite.widget.config.ts 在内存里打一份，
// 本机就能把嵌入代码贴进别的页面试；线上由网关给构建好的文件（deploy/gateway/nginx.conf）
const widgetInDev = (): Plugin => ({
  name: 'knowwork-widget-dev',
  apply: 'serve',
  configureServer(server) {
    server.middlewares.use('/embed/v1/widget.js', (_request, response) => {
      build({ configFile: 'vite.widget.config.ts', logLevel: 'silent', build: { write: false } })
        .then((result) => {
          const outputs = Array.isArray(result) ? result : [result];
          const chunk = outputs.flatMap((item) => ('output' in item ? item.output : []))[0];
          response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          response.end(chunk && 'code' in chunk ? chunk.code : '');
        })
        .catch((error: unknown) => {
          response.statusCode = 500;
          response.end(String(error));
        });
    });
  },
});

// 插件界面运行时：由扩展包提供（<扩展包>/src/plugin-runtime/index.tsx，按 vite.plugin-runtime.config.ts 单独打包），
// 开源构建没有。页面 import 'virtual:knowwork-plugin-runtime' 拿到它的地址，同源取来内联进沙箱 iframe
// （features/plugin-ui/runtime.ts）；没有运行时这个地址是空的，页面不出插件界面的入口。
// 构建时在内存里打一份，作为 assets/plugin-runtime-<哈希>.js 一起发布（网关对 /assets/ 长期缓存、压缩）。
// 开发服务器上：启动时就在后台打一份放在内存里，运行时的源码改了马上重打（打一次要十来秒，机器忙时更久，等到第一次打开
// 界面才打的话，这段时间全算在打开上）；没打完时来的请求等它打完。运行时在项目目录外面（扩展包里），要另外加进文件监视。
// 跑测试（vitest）时不打，地址照样给开发服务器上的那个（测试替换掉取运行时的请求，测的是页面这一侧）
const RUNTIME_MODULE = 'virtual:knowwork-plugin-runtime';
const RUNTIME_DEV_PATH = '/@knowwork/plugin-runtime.js';
const RUNTIME_REBUILD_DELAY_MS = 300;
const runtimeEntryOf = (extension: string) => {
  if (!extension) return '';
  const entry = join(extensionRoot(extension), 'src', 'plugin-runtime', 'index.tsx');
  return existsSync(entry) ? entry : '';
};
const bundleRuntime = (entry: string) =>
  build(pluginRuntimeConfig(entry)).then((result) => {
    const outputs = Array.isArray(result) ? result : [result];
    const chunk = outputs.flatMap((item) => ('output' in item ? item.output : []))[0];
    if (!chunk || !('code' in chunk)) throw new Error('插件界面运行时没有打出来');
    return chunk.code;
  });
const pluginRuntime = (entry: string): Plugin => {
  let command: 'build' | 'serve' = 'serve';
  let testing = false;
  let reference = '';
  let cached: Promise<string> | undefined;
  let pending: ReturnType<typeof setTimeout> | undefined;
  const sources = entry ? `${dirname(entry)}${sep}` : '';
  const isRuntimeSource = (file: string) =>
    (sources !== '' && file.startsWith(sources)) || file.endsWith('vite.plugin-runtime.config.ts');
  // 打一份；打失败了忘掉它，下一次请求再打（报错交给请求）
  const rebuild = () => {
    const next = bundleRuntime(entry);
    cached = next;
    next.catch(() => {
      if (cached === next) cached = undefined;
    });
    return next;
  };
  return {
    name: 'knowwork-plugin-runtime',
    configResolved(config) {
      command = config.command;
      testing = Boolean(process.env['VITEST']) || config.mode === 'test';
    },
    async buildStart() {
      if (command !== 'build' || !entry) return;
      reference = this.emitFile({
        type: 'asset',
        name: 'plugin-runtime.js',
        source: await bundleRuntime(entry),
      });
    },
    resolveId(id) {
      return id === RUNTIME_MODULE ? `\0${RUNTIME_MODULE}` : undefined;
    },
    load(id) {
      if (id !== `\0${RUNTIME_MODULE}`) return undefined;
      if (command === 'build') {
        return entry ? `export default import.meta.ROLLUP_FILE_URL_${reference};` : `export default '';`;
      }
      return `export default ${JSON.stringify(entry || testing ? RUNTIME_DEV_PATH : '')};`;
    },
    configureServer(server) {
      if (!entry) return;
      server.watcher.add(dirname(entry));
      if (!testing) void rebuild().catch(() => undefined);
      server.watcher.on('change', (file) => {
        if (!isRuntimeSource(file)) return;
        // 旧的立刻不给了；一次保存常改好几个文件，停一下再打，免得连打几遍
        cached = undefined;
        clearTimeout(pending);
        if (testing) return;
        pending = setTimeout(() => {
          if (cached === undefined) void rebuild().catch(() => undefined);
        }, RUNTIME_REBUILD_DELAY_MS);
      });
      server.middlewares.use(RUNTIME_DEV_PATH, (_request, response) => {
        (cached ?? rebuild())
          .then((code) => {
            response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
            response.end(code);
          })
          .catch((error: unknown) => {
            response.statusCode = 500;
            response.end(String(error));
          });
      });
    },
  };
};

// 前端只连业务服务：开发时把 /api（含 SSE 事件流）代理到本机业务服务。
export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss(), widgetInDev(), pluginRuntime(runtimeEntryOf(extensionEntry(mode)))],
  resolve: {
    alias: [
      // 扩展的前端入口：开源构建用空实现（以 / 开头是相对项目根）；构建带扩展的镜像时换成扩展包的入口
      { find: '@knowwork/extensions', replacement: extensionEntry(mode) || '/src/slots/none.ts' },
      // 扩展包引用核心的组件、接口与工具时用的前缀
      { find: '@knowwork/web', replacement: '/src' },
      ...officialAliases,
    ],
  },
  optimizeDeps: {
    exclude: OFFICIAL_PACKAGES,
    // 官方包不预打包时，它引的 CommonJS 依赖要单独预打包，不然浏览器拿到的是 CommonJS 原文
    // 官方 Markdown 的解析库在开发模式下走 micromark 的开发版，它引 CommonJS 的 debug：整条预打包
    include: [
      '@deepseek-ai/dsh-client-ui-sidebar-right > picomatch/posix',
      '@deepseek-ai/dsh-client-ui-primitives > mdast-util-from-markdown',
    ],
  },
  server: {
    // 放行项目根（'.'）、依赖目录的真实位置，以及扩展包（在项目目录外面）
    fs: {
      allow: ['.', dependencyRoot(), ...(extensionEntry(mode) ? [extensionRoot(extensionEntry(mode))] : [])],
    },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
      },
      // 企业微信验证可信域名的根目录校验文件，同网关（deploy/gateway/nginx.conf）
      '^/WW_verify_[A-Za-z0-9]{1,64}\\.txt$': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
        rewrite: (path) => `/api/auth/verify-files${path}`,
      },
    },
  },
  build: {
    chunkSizeWarningLimit: 1500,
  },
  test: {
    environment: 'jsdom',
    globals: false,
    setupFiles: ['./src/test/setup.ts'],
    css: false,
    testTimeout: 20_000,
    // 组件库的 JS 直接引用 .module.css，Node 不认，交给 Vite 处理
    // 官方客户端包同样是源码（.tsx、.module.css）
    server: { deps: { inline: [/@openai\/apps-sdk-ui/, /@deepseek-ai\//] } },
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/main.tsx', 'src/test/**', 'src/**/*.test.{ts,tsx}', 'src/vite-env.d.ts'],
    },
  },
}));
