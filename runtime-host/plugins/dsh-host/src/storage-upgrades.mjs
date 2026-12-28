/**
 * 官方存储单元换了格式、官方自己又不认旧版时，宿主打开单元前怎么把旧数据转成新的。两处用同一份转换：
 * - 存在本机文件里的（单机部署，官方 dsh-storage-json）：这个插件启动时转好，原文件改名留底；存储后端的两行都等它
 *   （配置层里 inject knowworkLocalStorage），转完才打开；
 * - 存在业务服务里的（K8s 部署）：remote-storage.mjs 打开单元时转。
 *
 * 官方声明了 compatibleVersions 的（如定时任务）不用管，官方读的时候自己认。加下一个：在 UPGRADES 里按「单元 → 旧版本」登记一个
 * 纯函数，收整份 { global, tables }，返回新版本号和新的整份。
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'

export const name = 'knowwork-storage-upgrades'

export const Config = z.object({
  root: z.string().description('官方 JSON 后端的根目录'),
})

/**
 * im_sessions 第 1 版 → 第 2 版（DSH 0.4，dsh-im src/sessions.ts）：会话绑着的几个聊天（bindings）换成一个默认聊天（chat）。
 * 取标着 home 的那个，没标取第一个（旧版的规则：第一个聊天就是 home）。其余聊天不用留：分派会话能不能进一个聊天，
 * 新版按机器人此刻的接纳规则判断，不看记录。会话 id、代数照旧，历史对话接得上。
 */
function imSessionsV1(unit) {
  const sessions = Object.fromEntries(Object.entries(unit.tables.sessions ?? {}).map(([key, record]) => {
    const { bindings = [], ...rest } = record
    const chat = (bindings.find(binding => binding.home === true) ?? bindings[0])?.chat
    return [key, chat === undefined ? rest : { ...rest, chat }]
  }))
  return { version: 2, global: unit.global ?? null, tables: { ...unit.tables, sessions } }
}

const UPGRADES = { im_sessions: { 1: imSessionsV1 } }

/** 旧版的整份能转成宿主要的那一版就返回转好的，否则 undefined（调用方照官方约定报版本不符） */
export function upgradeUnit(name, unit, wanted) {
  const upgraded = UPGRADES[name]?.[unit.version]?.(unit)
  return upgraded?.version === wanted ? upgraded : undefined
}

/**
 * 把本机文件里的旧单元转成新版（官方 dsh-storage-json 的单文件布局：{ unit: { name, version }, global, tables }）。
 * 先写好新的再换上，原文件留成 <单元>.json.v<旧版本>；读不懂的不动，留给官方后端照它的规矩报错。
 * @returns {{ name: string, from: number, to: number }[]} 转了哪些
 */
export function upgradeLocalUnits(root) {
  return Object.entries(UPGRADES).flatMap(([unitName, steps]) => {
    const path = join(root, `${unitName}.json`)
    if (!existsSync(path)) return []
    let document
    try {
      document = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      return []
    }
    const from = document?.unit?.version
    const step = document?.unit?.name === unitName ? steps[from] : undefined
    if (step === undefined || typeof document.tables !== 'object' || document.tables === null) return []
    const { version, global, tables } = step({ version: from, global: document.global ?? null, tables: document.tables })
    writeFileSync(`${path}.upgrading`, `${JSON.stringify({ unit: { name: unitName, version }, global, tables }, null, 2)}\n`, { mode: 0o600 })
    writeFileSync(`${path}.v${from}`, readFileSync(path), { mode: 0o600 })
    renameSync(`${path}.upgrading`, path)
    return [{ name: unitName, from, to: version }]
  })
}

export function apply(ctx, config) {
  for (const { name: unit, from, to } of upgradeLocalUnits(config.root)) {
    ctx.logger.info('storage unit %s: local file upgraded from version %d to %d', unit, from, to)
  }
  ctx.provide('knowworkLocalStorage', { root: config.root })
}
