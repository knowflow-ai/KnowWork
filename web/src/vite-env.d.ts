/// <reference types="vite/client" />

/** 插件界面运行时的地址（vite.config.ts 的 pluginRuntime）：构建时是 /assets/ 下带哈希的文件，开发时是开发服务器上现打的 */
declare module 'virtual:knowwork-plugin-runtime' {
  const url: string;
  export default url;
}
