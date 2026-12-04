/**
 * 插件界面运行时单独打包的配置。运行时由扩展包提供（<扩展包>/src/plugin-runtime/index.tsx），开源构建里没有：页面上的沙箱、
 * 桥和右侧标签是接口，编译、运行界面的那一层在扩展里，没有它页面就不出插件界面的入口（features/plugin-ui/runtime.ts）。
 * 不直接构建：主应用的构建（vite.config.ts 的 pluginRuntime）在扩展带了运行时时按这份配置在内存里打一份，作为带哈希的文件
 * 放进 /assets/，页面经虚拟模块拿到它的地址；开发服务器上按需打一份。打出来是沙箱 iframe 里用 <script> 加载的一个文件，立即执行。
 * 不挂 React 插件，JSX 直接交 esbuild 按生产写法转：开发服务器进程里 NODE_ENV 是 development，挂着插件会转成 jsxDEV，
 * 而这里把 React 换成了生产版（没有 jsxDEV），界面一加载就报 jsxDEV is not a function。
 * 运行时引用开源前端的组件经 @knowwork/web（同扩展包的其他代码）；依赖按运行时文件所在的位置解析（扩展包借用 web/node_modules）。
 */
import { fileURLToPath } from 'node:url';
import type { InlineConfig } from 'vite';

const root = fileURLToPath(new URL('.', import.meta.url));

export function pluginRuntimeConfig(entry: string): InlineConfig {
  return {
    configFile: false,
    root,
    publicDir: false,
    mode: 'production',
    logLevel: 'silent',
    esbuild: { jsx: 'automatic', jsxDev: false },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    resolve: { alias: { '@knowwork/web': `${root}src` } },
    build: {
      write: false,
      sourcemap: false,
      lib: {
        entry,
        formats: ['iife'],
        name: 'KnowWorkPluginRuntime',
        fileName: () => 'plugin-runtime.js',
      },
    },
  };
}
