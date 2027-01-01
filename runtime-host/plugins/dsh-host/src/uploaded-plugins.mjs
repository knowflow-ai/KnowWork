/**
 * 共享宿主运行中装空间插件（方案 tech-design-shared-host-plugins §3.1）。
 *
 * 开会话合同里带着这段对话要装的空间插件（uploads：包名 + 试装通过的那份压缩包的摘要）。宿主按摘要准备：
 * 1. 包：DSH_HOME/kw-plugins/<摘要>/ 没有就向业务服务取（内部端口的 plugin-packages 接口，宿主令牌），核对 sha256、包名，
 *    只解普通文件和目录（压缩包上传时已经查过形态与路径），先解到旁边再改名，中途断了不留半个；
 * 2. 链接：配置档 node_modules/@kw-plugins/<摘要> 指向它，调官方 pluginPackages.refresh() 重算解析表（官方插件管理器运行中装包
 *    也是这一步，dsh-app-boot 0.2.3-alpha.2 的 PluginPackages）：包里引用的官方包按官方的 peer 映射接到宿主自己那份上。
 *    包放在配置档目录树外面：官方只给「链到外面的目录」做 peer 映射；
 * 3. 条目：只取包里配置补丁的插入行（官方 loadOverlayPatches 解析，同插件管理器装包时读补丁），条目名里的包名换成
 *    @kw-plugins/<摘要>：同一个包名的几个版本能并存（旧会话照旧、新会话用新的）。只认加载本包代码的行（包名或包名/子路径，
 *    分组只留它下面本包的行），照官方 Creator 的打包规则「插入的模块只能是本包或本包导出的」：插别的模块（本机跑命令的
 *    dsh-bash-local、自带 MCP 连接的 dsh-mcp-client 这类）会让用这个插件的会话绕开会话沙箱和业务服务。停用、改别的行这类操作
 *    也不要。这两样空间插件上传时就拒（server 的 plugins/uploads.py），这里再挡一道（那条检查之前上传的包），只记一笔。
 * 清单声明了后端的（knowwork.backend），那一行不进预设，整台宿主单独装一份（plugin-backend.mjs），撤包时一起撤。
 * 条目交给 plugin-presets.mjs 和预置插件一起组成这段会话的官方预设。没人用的版本由 collect 收：去掉链接、删目录、再重算；
 * 已经加载的模块 Node 卸不掉，留在内存里，交付侧在维护窗口重启宿主就清了。
 */

import { hostAccess } from './host-access.mjs'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import * as tar from 'tar'
import { mountBackend, unmountBackend } from './plugin-backend.mjs'
import { SCOPE, forgetAlias, rememberAlias } from './upload-aliases.mjs'

export { SCOPE }
const TIMEOUT_MS = 60_000
// 同业务服务 plugins/archive.py 的 MAX_ARCHIVE_BYTES
const MAX_BYTES = 100 * 1024 * 1024

/** 这个空间插件没能装上（取不到、对不上、包里没有要装的）：开会话失败，说清是哪个 */
export class UploadUnavailable extends Error {
  constructor(name, reason) {
    super(`空间插件 ${name} 没能装上：${reason}`)
    this.pluginName = name
  }
}

/** 业务服务取包接口的地址：默认按工具桥的回调地址推（同一个内部入口，前缀换成 plugin-packages） */
export function packagesBaseUrl(env = process.env) {
  if (env.KNOWWORK_PLUGIN_PACKAGES_BASE_URL) return env.KNOWWORK_PLUGIN_PACKAGES_BASE_URL.replace(/\/+$/, '')
  const tools = (env.KNOWWORK_TOOLS_BASE_URL ?? 'http://127.0.0.1:8001/internal/extensions/tools').replace(/\/+$/, '')
  return tools.replace(/\/tools$/, '/plugin-packages')
}

function patchFilesOf(manifest) {
  const patch = manifest?.dsh?.bundle?.patch
  return (Array.isArray(patch) ? patch : [patch]).filter(file => typeof file === 'string' && file.trim() !== '')
}

/**
 * 包里配置补丁的插入行，包名换成按摘要的名字，最外层条目编号加上摘要前缀（几个插件的条目编号不撞）。
 * 只留加载本包代码的行（见文件头第 3 条）。
 * @returns {{ rows: object[], skipped: string[] }} skipped 是不要的那些：停用、改别的行的操作，插入别的模块的行
 */
export function rowsOf(dir, digest, manifest, readPatches = file => loadOverlayPatches('dsh', file)) {
  const alias = `${SCOPE}/${digest}`
  const own = name => name === manifest.name || name.startsWith(`${manifest.name}/`)
  const rename = name => name === manifest.name ? alias
    : name.startsWith(`${manifest.name}/`) ? alias + name.slice(manifest.name.length) : name
  const rewrite = (entry, id) => {
    const copy = { ...entry, ...id === undefined ? {} : { id } }
    if (typeof copy.name === 'string') copy.name = rename(copy.name)
    if (copy.group && Array.isArray(copy.config)) copy.config = copy.config.map(child => rewrite(child))
    return copy
  }
  const rows = []
  const skipped = []
  // 只留本包的行：分组（cordis:group）只留它下面本包的行，一行都不剩的整组不要；别的记进 skipped
  const ownOnly = (entry, depth = 0) => {
    if (entry === null || typeof entry !== 'object') return undefined
    if ((entry.name === 'cordis:group' || entry.group === true) && depth < 4) {
      const config = (Array.isArray(entry.config) ? entry.config : []).map(child => ownOnly(child, depth + 1)).filter(Boolean)
      return config.length > 0 ? { ...entry, config } : undefined
    }
    if (typeof entry.name === 'string' && own(entry.name)) return entry
    skipped.push(String(entry.name ?? entry.id ?? '?'))
    return undefined
  }
  for (const file of patchFilesOf(manifest)) {
    for (const patch of readPatches(join(dir, file))) {
      for (const [index, entry] of (Array.isArray(patch.insert) ? patch.insert : []).entries()) {
        const kept = ownOnly(entry)
        // 编号里的冒号换掉：官方加载器按编号找条目时把冒号当成「分组:条目」的路径，作者照习惯写的 <包名>:service 会找不到
        const id = String(entry.id ?? index).replaceAll(':', '-')
        if (kept !== undefined) rows.push(rewrite(kept, `kw-up-${digest.slice(0, 12)}-${id}`))
      }
      if (!Array.isArray(patch.insert)) skipped.push(String(patch.id ?? Object.keys(patch).join(',')))
    }
  }
  return { rows, skipped }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ fetch?: typeof fetch, baseUrl?: string, token?: string }} [options]
 */
export function createUploadedPlugins(ctx, options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const baseUrl = options.baseUrl ?? packagesBaseUrl()
  const token = options.token ?? process.env.KNOWWORK_HOST_TOKEN
  /** 摘要 → 装好的 { digest, name, rows }（正在装的是同一个承诺：同时来的只装一次） */
  const installed = new Map()
  /** 摘要 → { result, usedAt, calls }：装完了的。只开着页面、没有对话在用的插件，后端也不能马上收掉；正在被页面调的更不能 */
  const ready = new Map()
  // 链接、重算解析表一个一个来（官方 replace 要的是完整的下一代解析表）
  let chain = Promise.resolve()
  const serial = task => {
    const next = chain.then(task, task)
    chain = next.catch(() => undefined)
    return next
  }

  const packages = () => {
    const service = ctx.get('pluginPackages')
    const profileDir = service?.resolution?.profileDir
    if (profileDir === undefined) throw new Error('宿主没有配置档的解析表，装不了空间插件')
    return { service, profileDir }
  }
  // DSH_HOME/profiles/<配置档> → 包放在 DSH_HOME/kw-plugins（配置档目录树外面，官方才给 peer 映射）
  const storeDir = () => join(dirname(dirname(packages().profileDir)), 'kw-plugins')
  const linkOf = digest => join(packages().profileDir, 'node_modules', SCOPE, digest)

  async function download(ref) {
    const response = await fetchImpl(`${baseUrl}/${ref.digest}`, {
      redirect: 'error',
      headers: { ...await hostAccess.headers(), authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!response.ok) {
      throw new UploadUnavailable(ref.name, response.status === 404 ? '业务服务里没有这份包' : `取包失败（${response.status}）`)
    }
    const data = Buffer.from(await response.arrayBuffer())
    if (data.length > MAX_BYTES) throw new UploadUnavailable(ref.name, '压缩包超过大小上限')
    if (createHash('sha256').update(data).digest('hex') !== ref.digest) {
      throw new UploadUnavailable(ref.name, '取到的包和摘要对不上')
    }
    return data
  }

  async function unpack(ref, data) {
    const store = storeDir()
    const dest = join(store, ref.digest)
    mkdirSync(store, { recursive: true })
    const staging = await mkdtemp(join(store, `.${ref.digest.slice(0, 8)}-`))
    try {
      const file = join(staging, 'archive.tgz')
      writeFileSync(file, data)
      const out = join(staging, 'out')
      mkdirSync(out)
      // 只解普通文件和目录：上传时已经拒了链接、设备文件与越界路径，这里再挡一遍
      await tar.x({ file, cwd: out, strip: 1, filter: (_path, entry) => entry.type === 'File' || entry.type === 'Directory' })
      if (!existsSync(join(out, 'package.json'))) throw new UploadUnavailable(ref.name, '压缩包的布局不对（没有 package.json）')
      if (!existsSync(join(dest, 'package.json'))) {
        rmSync(dest, { recursive: true, force: true })
        renameSync(out, dest)
      }
      return dest
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
  }

  /** 链上（已经指向这里就不动）；交回动没动 */
  function link(digest, dir) {
    const at = linkOf(digest)
    try {
      if (readlinkSync(at) === dir) return false
      rmSync(at, { force: true })
    } catch { /* 原来没有 */ }
    mkdirSync(dirname(at), { recursive: true })
    symlinkSync(dir, at, 'junction')
    return true
  }

  async function install(ref) {
    const dir = join(storeDir(), ref.digest)
    const ready = existsSync(join(dir, 'package.json')) ? dir : await unpack(ref, await download(ref))
    const manifest = JSON.parse(readFileSync(join(ready, 'package.json'), 'utf8'))
    if (manifest.name !== ref.name) throw new UploadUnavailable(ref.name, `包名是 ${manifest.name}，和登记的对不上`)
    await serial(async () => {
      if (link(ref.digest, ready)) await packages().service.refresh()
    })
    rememberAlias(ref.digest, ref.name)
    const { rows, skipped } = rowsOf(ready, ref.digest, manifest)
    if (skipped.length > 0) ctx.logger.warn('upload %s: patch rows not loading its own code ignored: %s', ref.name, skipped.join(', '))
    if (rows.length === 0) throw new UploadUnavailable(ref.name, '包里的配置补丁没有要装的插件（只认插入行）')
    const mounted = await mountBackend(ctx, { manifest, alias: `${SCOPE}/${ref.digest}`, digest: ref.digest, rows })
    return { digest: ref.digest, name: ref.name, ...mounted }
  }

  return {
    /** 准备好这个空间插件，交回它的条目；取不到、对不上抛 UploadUnavailable */
    async ensure(ref) {
      let task = installed.get(ref.digest)
      if (task === undefined) {
        // 等正在收的那一批收完：同一份包刚好在收的话，边收边装会装出一个没有目录的
        task = chain.then(() => install(ref)).then(result => {
          ready.set(ref.digest, { result, usedAt: Date.now(), calls: 0 })
          return result
        })
        installed.set(ref.digest, task)
        task.catch(() => { if (installed.get(ref.digest) === task) installed.delete(ref.digest) })
      }
      try {
        const result = await task
        const state = ready.get(ref.digest)
        if (state !== undefined) state.usedAt = Date.now()
        return result
      } catch (error) {
        if (error instanceof UploadUnavailable) throw error
        throw new UploadUnavailable(ref.name, error instanceof Error ? error.message : String(error))
      }
    },
    /** 装好以后跑 fn（页面调后端）：跑着的时候不会被收掉 */
    async using(ref, fn) {
      const result = await this.ensure(ref)
      const state = ready.get(ref.digest)
      if (state === undefined) return fn(result)
      state.calls += 1
      try {
        return await fn(result)
      } finally {
        state.calls -= 1
        state.usedAt = Date.now()
      }
    },
    /** 只留 keep 里的和 idleMs 以内用过的：别的撤掉后端、去掉链接、删目录，动过就重算解析表 */
    async collect(keep, idleMs = 0) {
      await serial(async () => {
        const since = Date.now() - idleMs
        const gone = [...ready].filter(([digest, state]) => !keep.has(digest) && state.calls === 0 && state.usedAt <= since)
        if (gone.length === 0) return
        for (const [digest] of gone) {
          installed.delete(digest)
          ready.delete(digest)
        }
        for (const [digest, { result: { backend } }] of gone) {
          if (backend !== undefined) {
            await unmountBackend(ctx, backend).catch(error => ctx.logger.warn('upload backend %s not removed: %s', digest, error))
          }
          forgetAlias(digest)
          rmSync(linkOf(digest), { force: true })
          rmSync(join(storeDir(), digest), { recursive: true, force: true })
        }
        await packages().service.refresh()
      })
    },
  }
}
