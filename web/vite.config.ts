import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build, loadEnv, type Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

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
  (
    JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
      dependencies: Record<string, string>;
    }
  ).dependencies,
).filter((name) => name.startsWith('@deepseek-ai/'));
const officialAliases = [
  { find: /^@deepseek-ai\/dsh-client-ui-primitives\/client$/, replacement: '/src/official/primitives.ts' },
  // 停靠引擎的 /client 入口在源码里只是转出（没有接官方插件），直接指到源码
  {
    find: /^@deepseek-ai\/dsh-client-ui-dockkit\/client$/,
    replacement: fileURLToPath(
      new URL('./node_modules/@deepseek-ai/dsh-client-ui-dockkit/src/client/index.ts', import.meta.url),
    ),
  },
  // 插槽登记表同样指到源码（插件页面的渲染器用，features/plugin-pages/runtime.tsx）
  {
    find: /^@deepseek-ai\/dsh-client-ui-slots\/client$/,
    replacement: fileURLToPath(
      new URL('./node_modules/@deepseek-ai/dsh-client-ui-slots/src/client/index.ts', import.meta.url),
    ),
  },
];

// 插件页面用官方的模块加载器（cordis-plugin-loader），那个包是给 Node 写的：浏览器里只走它按清单加载的那条路，
// 引到的 Node 模块给空实现、process 给一份空的。只改这一个包，不影响别处（同官方网页端打包时的替换）。
const LOADER_PACKAGE = /[\\/]cordis-plugin-loader[\\/]/;
const NODE_STUB = '\0knowwork-node-stub';
const loaderInBrowser = (): Plugin => ({
  name: 'knowwork-loader-in-browser',
  enforce: 'pre',
  resolveId: (id, importer) =>
    id.startsWith('node:') && importer !== undefined && LOADER_PACKAGE.test(importer) ? NODE_STUB : undefined,
  load: (id) =>
    id === NODE_STUB ? 'export default {}; export const createRequire = () => () => ({});' : undefined,
  transform: (code, id) =>
    LOADER_PACKAGE.test(id)
      ? {
          code: `const process = { env: {}, execArgv: [], versions: { node: '0.0.0' }, platform: 'browser', pid: 0 };\n${code}`,
          map: null,
        }
      : undefined,
});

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

// 前端只连业务服务：开发时把 /api（含 SSE 事件流）代理到本机业务服务。
export default defineConfig(({ mode }) => ({
  plugins: [loaderInBrowser(), react(), tailwindcss(), widgetInDev()],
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
      '@deepseek-ai/dsh-client-ui-primitives > anser',
      '@deepseek-ai/dsh-client-ui-renderer > use-sync-external-store/shim/with-selector',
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
