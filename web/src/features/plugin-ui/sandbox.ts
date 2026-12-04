/**
 * 插件界面的两层沙箱（方案 tech-design-user-plugins §5.2、tech-design-plugin-ui §8）：
 *
 * - 外层是沙箱代理（MCP Apps 规范的 sandbox proxy）：页面放一个 srcdoc 的 iframe，sandbox 只给脚本、表单和下载（不给
 *   allow-same-origin，来源是不透明的 null：拿不到页面、登录态和本地存储，请求不带登录态）。它自己的 CSP 写
 *   frame-src 'none'：里层导航不出去（插件把 iframe 自己导航到外部网站、把数据带在地址里的路就断了；插件自己的 CSP
 *   管不到导航）。代理就绪后发 ui/notifications/sandbox-proxy-ready，页面回 sandbox-resource-ready（界面文档与沙箱
 *   权限），代理建里层 iframe，之后两边原样转发消息。
 * - 里层是插件的界面：同样 srcdoc、同样的沙箱权限，文档开头加 CSP：只能连清单里声明的地址（connectDomains）、只能从声明的
 *   地址加载脚本样式图片这类资源（resourceDomains），照 ChatGPT Apps 的 widgetCSP（方案 tech-design-plugin-ui 8.3）；
 *   不能嵌别的页面、表单提交不到任何地址（form-action 'none'；不给 allow-forms 时表单连提交事件都不触发，所以给 allow-forms）。
 *   srcdoc 的里层继承外层的 CSP，所以外层代理用同一份（代理自己不连任何地址）。
 *   文档里只有界面包（入口源码与 ui/ 下的其他文件）和插件界面运行时的代码（appDocument），运行时编译、挂上 Ant Design 写的界面。
 *
 * 运行时（约 4MB）由页面同源取来、内联进文档（runtime.ts），不让沙箱自己用 <script src> 下载：沙箱是不透明来源，浏览器对它
 * 不用 HTTP 缓存，每打开一次界面（含全屏）就重新下载一次，带哈希、长期缓存也没用。页面这边取一次，浏览器缓存、页面里也留着。
 *
 * 用 srcdoc 不用单独的来源：同一主机另开端口算同站，请求照样带登录态；要另一个域名的话私有化部署得多配一个。
 */

import uiRules from './uiRules.json';

/** 两层 iframe 共用的沙箱权限：脚本、表单、下载（界面把做好的文件存下来，@knowwork/plugin 的 download） */
export const SANDBOX = 'allow-scripts allow-forms allow-downloads';

/** 界面在清单里声明的地址（同 MCP Apps 的 _meta.ui.csp）：能连的、能加载资源的；* 是任意地址 */
export interface FramePolicy {
  readonly connectDomains: readonly string[];
  readonly resourceDomains: readonly string[];
}

export const CLOSED: FramePolicy = { connectDomains: [], resourceDomains: [] };

/**
 * 写进 CSP 的地址：清单上传时校验过写法（只有协议、主机、端口或 *），这里再滤一遍，免得一个怪字符串改了整条策略。
 * 写法和业务服务同一份（uiRules.json 是 server 的 plugins/ui_rules.json 的原样拷贝，网关镜像构建时读不到那边，测试核对逐字相同）
 */
const DOMAIN = new RegExp(uiRules.domainPattern);
const allowed = (item: string) => item === '*' || DOMAIN.test(item);
const listed = (domains: readonly string[]) => domains.filter(allowed).join(' ');
const plus = (base: string, domains: readonly string[]) => [base, listed(domains)].filter(Boolean).join(' ');

/**
 * 沙箱的 CSP：内联脚本（界面包和运行时都内联在文档里）、内联样式、data: 与 blob: 的图片和字体，加上清单声明的地址：
 * connectDomains 管 fetch、WebSocket，resourceDomains 管脚本、样式、图片、字体、音视频、Worker。没声明时什么地址都连不了。
 * 两层用同一份
 */
export function sandboxCsp(policy: FramePolicy = CLOSED): string {
  const resources = policy.resourceDomains;
  const connect = listed(policy.connectDomains) || "'none'";
  return (
    `default-src 'none'; script-src ${plus("'unsafe-inline'", resources)}; style-src ${plus("'unsafe-inline'", resources)}; ` +
    `img-src ${plus('data: blob:', resources)}; font-src ${plus('data:', resources)}; ` +
    `media-src ${plus('data: blob:', resources)}; worker-src ${plus('blob:', resources)}; connect-src ${connect}; ` +
    "frame-src 'none'; form-action 'none'; base-uri 'none'"
  );
}

/** 外层代理的整页 HTML：收页面给的界面文档建里层，之后只转发里层与页面之间的消息，不碰内容 */
export function proxyDocument(policy: FramePolicy = CLOSED): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${sandboxCsp(policy)}">
<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}iframe{border:0;width:100%;height:100%;display:block}</style>
</head><body><script>
(function () {
  var inner = null;
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (event.source === window.parent) {
      if (data && data.method === 'ui/notifications/sandbox-resource-ready' && inner === null) {
        inner = document.createElement('iframe');
        inner.setAttribute('sandbox', String(data.params && data.params.sandbox || ''));
        inner.setAttribute('title', String(data.params && data.params.title || ''));
        inner.srcdoc = String(data.params && data.params.html || '');
        document.body.appendChild(inner);
        return;
      }
      if (inner && inner.contentWindow) inner.contentWindow.postMessage(data, '*');
      return;
    }
    if (inner && event.source === inner.contentWindow) window.parent.postMessage(data, '*');
  });
  window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready', params: {} }, '*');
})();
</script></body></html>`;
}

/** 放进 <script type="application/json"> 的 JSON：把 < 转义，内容里写了 </script>、<!-- 也跳不出去 */
const jsonBlock = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

// 运行时代码转好的那段：几 MB，每开一个界面都转一遍不值，记住上一次的
let encoded: { readonly runtime: string; readonly block: string } | undefined;
const runtimeBlock = (runtime: string) => {
  if (encoded?.runtime !== runtime) encoded = { runtime, block: jsonBlock(runtime) };
  return encoded.block;
};

/** 界面包：入口源码、入口在包里的路径、ui/ 下的其他文件（同运行时的 AppBundle） */
export interface AppFiles {
  readonly app: string;
  readonly path: string;
  readonly files: Readonly<Record<string, string>>;
}

/**
 * 里层的插件界面文档：界面包（#kw-plugin-app）和运行时代码（#kw-plugin-runtime）都当 JSON 放着，最后一小段内联脚本
 * 把运行时代码当脚本元素挂上执行（DOM 建的脚本不经 HTML 解析）。运行时不直接内联成 <script>：代码里要是有 <!--<script，
 * 浏览器解析 HTML 时进入「双重转义」状态，结尾的 </script> 不再收尾，后面的文档全被吞掉。
 * 运行时读源码、和页面握手、挂到 #root（运行时由扩展提供，见 runtime.ts）
 */
export function appDocument(bundle: AppFiles, runtime: string, policy: FramePolicy = CLOSED): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${sandboxCsp(policy)}">
<style>html,body{margin:0;min-height:100%}</style>
</head><body><div id="root"></div>
<script type="application/json" id="kw-plugin-app">${jsonBlock(bundle)}</script>
<script type="application/json" id="kw-plugin-runtime">${runtimeBlock(runtime)}</script>
<script>(function () {
  var script = document.createElement('script');
  script.textContent = JSON.parse(document.getElementById('kw-plugin-runtime').textContent);
  document.head.appendChild(script);
})();</script>
</body></html>`;
}
