/**
 * 按会话的预置插件装官方 Agent 预设（dsh-agent-preset-registry）。
 *
 * 官方按会话区分能力的机制是预设：一个进程同时跑几种预设，会话建的时候选一种。我们的会话由 http-host 自己建
 * （ctx.agents.create / resume），不经官方会话控制器，所以照它的写法在这里补上「装预设」这一步
 * （dsh-api-session-controller 0.2.2-rc.5 的 composeAgent：meta.agentPreset 加 setup 里 agentPresets.mount）。
 *
 * - 一段会话只能选一个预设，而启用的插件是一个集合：预设按「组合」来，名字是排好序的键的摘要，第一次用到时用官方登记处
 *   公开的 register 登记，同组合的会话共用一份定义；
 * - 没有任何插件的会话用空预设 kw-none：现有挂在全局的插件一样都不挪，行为和没接预设时一样；
 * - 预设由合同决定，宿主不记：每次开、恢复会话都按业务服务带来的清单装。恢复时清单变了就按新的装，历史不受影响；
 * - 子 Agent 不用管：官方 dsh-subagent 自己从父会话接预设；
 * - 一段会话能不能用某个插件，由业务服务放不放进清单决定；会话策略的 deny 也收得掉预设里的工具（DSH 0.2.3-alpha.3 起
 *   restrict 的 deny 认所有继承来的工具，alpha.2 时只认全局层的，预设里的收不掉）。
 * - 共享宿主运行中装的空间插件（uploaded-plugins.mjs 交来的条目，按摘要）一起进组合，预设名也按摘要算：换了版本就是新预设。
 *   带空间插件的预设没有会话在用、过了一段时间由 retire 撤销（官方 register 交回的撤销函数），它们的包随后收掉；
 *   只有预置插件的预设一直留着（组合就那么几种）。
 */

import { createHash } from 'node:crypto'
import { BUILTIN_PLUGINS } from './plugin-catalog.mjs'

export const EMPTY_PRESET = 'kw-none'
export const PTC_PRESET = 'kw-ptc'

/**
 * 环境层登记的会话预设（例如造插件的创造模式）：键 → 要装进预设的插件条目，同预置插件目录的写法。合同里的 preset 用它；
 * 宿主起来时由环境层的插件登记（照官方：预设由配置层提供，一段会话选一种），返回撤销函数。
 * @type {Map<string, { rows: readonly object[] }>}
 */
const SESSION_PRESETS = new Map()

/** @param {string} key @param {{ rows: readonly object[] }} entry */
export function registerSessionPreset(key, entry) {
  SESSION_PRESETS.set(key, entry)
  return () => { if (SESSION_PRESETS.get(key) === entry) SESSION_PRESETS.delete(key) }
}

/** 这组插件键对应的预设名（键已排序去重） */
export function presetIdOf(keys) {
  if (keys.length === 0) return EMPTY_PRESET
  return `kw-${createHash('sha256').update(keys.join('\n')).digest('hex').slice(0, 16)}`
}

/** 请求里有目录不认识的插件键 */
export class UnknownPlugin extends Error {
  constructor(key) {
    super(`宿主不认识插件 ${key}（业务服务与宿主的版本可能不一致）`)
    this.key = key
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, { rows: readonly object[] }>} [extra] 目录之外再认的插件（测试、部署自己加的）
 */
export function createPluginPresets(ctx, extra = {}) {
  // 预置插件、部署加的、环境层登记的会话预设：查的时候才合（会话预设可能在这之后才登记）
  const entryOf = (key) => BUILTIN_PLUGINS[key] ?? extra[key] ?? SESSION_PRESETS.get(key)
  /** 预设名 → 登记完成的承诺；同组合同时来的请求等同一次登记 */
  const registered = new Map()
  /** 带空间插件的预设：预设名 → { digests, dispose（登记好后有）, lastUsed } */
  const withUploads = new Map()

  function register(presets, id, keys, uploads) {
    const found = registered.get(id)
    if (found !== undefined) return found
    const rows = [
      ...keys.flatMap(key => entryOf(key).rows.map(row => structuredClone(row))),
      ...uploads.flatMap(upload => upload.rows.map(row => structuredClone(row))),
    ]
    const record = uploads.length > 0 ? { digests: uploads.map(upload => upload.digest), lastUsed: Date.now() } : undefined
    if (record !== undefined) withUploads.set(id, record)
    const task = presets.register({ id, plugins: rows }).then((dispose) => {
      if (record !== undefined) record.dispose = dispose
      return id
    })
    registered.set(id, task)
    // 登记失败（插件起不来）不记住：下一次再试，这一次的会话开不了
    task.catch(() => {
      registered.delete(id)
      withUploads.delete(id)
    })
    return task
  }

  return {
    /** 宿主的组合里有没有官方预设登记处（没有时带了插件的会话开不了，不带的照旧） */
    get available() { return ctx.get('agentPresets') !== undefined },
    /**
     * 这段会话建 Agent 要带的东西；登记处不在且没有插件时返回空（照旧建）。
     * @param {string[]} keys 排序去重后的插件键
     * @param {{ digest: string, rows: object[] }[]} [uploads] 共享宿主运行中装好的空间插件（uploaded-plugins.mjs）
     * @returns {Promise<{ preset?: string, setup?: (agentCtx: object) => Promise<void> }>}
     */
    async compose(keys, uploads = []) {
      const unknown = keys.find(key => entryOf(key) === undefined)
      if (unknown !== undefined) throw new UnknownPlugin(unknown)
      const presets = ctx.get('agentPresets')
      if (presets === undefined) {
        if (keys.length > 0 || uploads.length > 0) throw new Error('宿主没有挂官方预设登记处，带插件的会话开不了')
        return {}
      }
      // 用 ctx.get 取：http-host 不把登记处声明成必需的依赖（没有它时不带插件的会话照旧能开）
      const id = presetIdOf([...keys, ...uploads.map(upload => `upload:${upload.digest}`)].sort())
      const preset = await register(presets, id, keys, uploads)
      const record = withUploads.get(preset)
      if (record !== undefined) record.lastUsed = Date.now()
      return { preset, setup: async (agentCtx) => { await presets.mount(agentCtx, preset) } }
    },
    /**
     * 撤销没有会话在用、闲了 idleMs 以上的带空间插件的预设（官方 register 交回的撤销函数）。
     * @param {Set<string>} inUse 此刻有会话在用的预设名
     * @returns {Promise<Set<string>>} 还留着的预设用到的空间插件摘要（其余的包可以收掉）
     */
    async retire(inUse, idleMs, now = Date.now()) {
      for (const [id, record] of [...withUploads]) {
        if (inUse.has(id)) {
          record.lastUsed = now
          continue
        }
        if (record.dispose === undefined || now - record.lastUsed < idleMs) continue
        withUploads.delete(id)
        registered.delete(id)
        try {
          await record.dispose()
        } catch (error) {
          ctx.logger.warn('retiring preset %s failed: %s', id, error instanceof Error ? error.message : String(error))
        }
      }
      return new Set([...withUploads.values()].flatMap(record => record.digests))
    },
  }
}
