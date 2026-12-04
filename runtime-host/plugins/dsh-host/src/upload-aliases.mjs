/**
 * 共享宿主按会话装的空间插件，配置条目里的包名是按摘要的别名（@kw-plugins/<摘要>，uploaded-plugins.mjs 装包时登记、回收时撤掉）。
 * 插件数据服务（plugin-data.mjs）认调用方插件时用它换回真包名：业务服务按真包名判插件对这个人生不生效、存数据。
 * 单独一个没有依赖的小模块：桌面端本机宿主也加载插件数据服务，不该连带装包那一套依赖。
 */

export const SCOPE = '@kw-plugins'

const aliases = new Map()

/** 装上一个空间插件时登记：摘要 → 真包名 */
export function rememberAlias(digest, name) {
  aliases.set(`${SCOPE}/${digest}`, name)
}

export function forgetAlias(digest) {
  aliases.delete(`${SCOPE}/${digest}`)
}

/** @param {string} name 配置条目里的包名；是空间插件的别名就交回真包名，认不出的别名交回 undefined，不是别名原样交回 */
export function realPackage(name) {
  return name.startsWith(`${SCOPE}/`) ? aliases.get(name) : name
}
