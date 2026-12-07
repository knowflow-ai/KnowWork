/**
 * 32 位十六进制随机串，当一次性的编号用（访客 id、拖文件的请求编号）。
 *
 * 不用 crypto.randomUUID：它只在安全上下文（HTTPS、localhost）里有，私有化常见的纯 HTTP 地址打开页面时
 * 根本没有这个函数，一调就报错（桌面端连着 HTTP 的服务地址时也一样）；getRandomValues 不受这个限制。
 */
export function randomHex(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
