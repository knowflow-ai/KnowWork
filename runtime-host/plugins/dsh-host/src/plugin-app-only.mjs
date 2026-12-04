/**
 * 只给界面的操作（插件清单 knowwork.appOnlyTools）：确认、批准这类代表用户本人的操作，插件照常登记成工具，但不给任何智能体
 * （官方 dsh-doc 的 user-actions.md：授予或确认权限的操作只留给用户）。
 *
 * 两道：
 * 1. 挡执行：一个全局守卫（官方 tools.guard，全局那一层对所有执行都生效，含子智能体与 PTC 里的嵌套调用），名字在清单里、
 *    又不是界面发起的（ui-calls.mjs 的标记，plugin-tools.mjs 执行界面调用时设上）就拒绝。
 * 2. 对模型藏起来：配置档里插件包登记的（全局工具），每个智能体创建时用官方 tools.restrict 去掉（模型看不到）；官方 restrict
 *    遇到没登记的名字直接抛错、会话打不开，所以只收已登记的全局工具。界面调它们时不带智能体执行（plugin-tools.mjs）。
 *    共享宿主里按会话装的空间插件（uploaded-plugins.mjs，登记在官方预设的作用域里）只有第 1 道：收窄会让带着智能体执行的
 *    界面调用也找不到这个工具，而预设作用域里的工具离了智能体又调不到。模型看得到它的说明，但调不动。
 *
 * 清单从配置档里各插件包的 package.json 读（只读文件，不执行代码）：第一个智能体创建时读一次，桌面端运行中换了插件时再读
 * （桌面端的插件桥重新组合以后发 PLUGINS_RELOADED。官方 reconcileProfile 只启动新装的、停掉卸掉的，不会重跑这个插件，
 * 不重读的话新装插件只给界面的操作在本机宿主重启前挡不住，12-03 发版前 review 查出）。空间插件的由 uploaded-plugins.mjs
 * 装包时登记、回收时撤掉。包的位置按 Node 的查找路径（node_modules 一层层往上）直接找目录，不按包名解析
 * `<包>/package.json`：包写了 exports 又没导出 package.json 时那样会解析失败，只给界面的工具就悄悄没收掉（2026-12-01 端到端踩到）。
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { isUiCall } from './ui-calls.mjs'

export const name = 'knowwork-plugin-app-only'
export const inject = ['tools']

export const APP_ONLY_REASON = tool => `${tool} 只能由用户在插件界面上操作`

/** 配置档里的插件包变了（桌面端运行中换上插件以后发，ctx.parallel 等这里重读完） */
export const PLUGINS_RELOADED = 'knowwork/plugins-reloaded'

/** 配置档里插件包的（读到以后整个换掉，卸掉的插件也就不算了） */
let profileNames = new Set()
/** 空间插件的，按包的摘要登记 */
const uploadedNames = new Map()

/** 空间插件装上时登记它清单里只给界面的操作 */
export function registerUploadedAppOnly(key, names) {
  const own = new Set((Array.isArray(names) ? names : []).filter(name => typeof name === 'string' && name))
  if (own.size === 0) uploadedNames.delete(key)
  else uploadedNames.set(key, own)
}

/** 空间插件回收时撤掉 */
export function forgetUploadedAppOnly(key) {
  uploadedNames.delete(key)
}

/** 这个名字是不是只给界面的操作 */
export function isAppOnly(name) {
  if (profileNames.has(name)) return true
  for (const own of uploadedNames.values()) if (own.has(name)) return true
  return false
}

/** 包的 package.json 在哪：照 Node 找包的那几层 node_modules，不经包的 exports */
function manifestOf(require, bundle) {
  for (const dir of require.resolve.paths(bundle) ?? []) {
    const candidate = join(dir, bundle, 'package.json')
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** 配置档里登记的插件包，各自清单里的 appOnlyTools */
export async function appOnlyTools(profileDir) {
  const manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
  const require = createRequire(join(profileDir, 'package.json'))
  const found = new Set()
  for (const bundle of manifest.dsh?.profile?.bundles ?? []) {
    const path = manifestOf(require, bundle)
    if (path === undefined) continue
    try {
      const own = JSON.parse(await readFile(path, 'utf8'))
      for (const tool of own.knowwork?.appOnlyTools ?? []) if (typeof tool === 'string') found.add(tool)
    } catch {
      // 清单读不出来（不是合法的 JSON）：试装和上传检查都挡过，这里不再报
    }
  }
  return [...found].sort()
}

export function apply(ctx) {
  const load = async () => {
    const profileDir = ctx.get('profileContext')?.dir ?? process.env.DSH_PROFILE_DIR
    if (!profileDir) {
      ctx.logger?.warn?.('没有配置档目录，读不到插件清单里只给界面的工具')
      return []
    }
    return appOnlyTools(profileDir)
  }
  let names
  const refresh = async () => {
    const fresh = await load()
    names = fresh
    profileNames = new Set(fresh)
  }
  ctx.tools.guard(exec => (isAppOnly(exec.name) && !isUiCall() ? APP_ONLY_REASON(exec.name) : undefined))
  ctx.on('agent/created', async ({ agent }) => {
    if (names === undefined) await refresh()
    const known = names.filter(tool => ctx.tools.get(tool) !== undefined)
    if (known.length > 0) agent.ctx.tools.restrict({ deny: known })
  })
  // 已经开着的会话里的智能体收窄不了（创建时定的），新插件的这几个工具模型看得到说明，但守卫照样挡执行
  ctx.on(PLUGINS_RELOADED, refresh)
}
