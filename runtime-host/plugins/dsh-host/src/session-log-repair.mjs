/**
 * 宿主启动前修会话日志（来由见 state.mjs 的 RECORD_PREFIX）。
 *
 * 12-04 以前，宿主插件直接往官方会话日志里写自己的事件（技能加载、自动批准、技能门、内容拦截），不标 ignorable。官方
 * （dsh-session-persistence 0.2.3-alpha.2 的 validateStoredEvents）从日志恢复会话时，遇到不认识又没标可忽略的类型就拒绝
 * 解读整份日志，这些对话在宿主重启、会话被释放或重开以后就接不着聊了。这里给这几种旧事件补上 "ignorable": true（官方插件
 * 记录写进去同样带它），官方读到就跳过；其余一个字都不改。修过的再跑一遍什么也不做。
 *
 * 在宿主启动、还没打开任何会话之前跑：云端是 deploy/runtime-host/entrypoint.sh，桌面端是主进程起本机宿主之前
 * （local-host.ts），本机开发栈是 dev_stack.py。那时没人在写日志，整份改完原子替换（同目录写临时文件再改名）。
 * - 纯文本日志（session.v4.jsonl）：按行改，只动这几种事件那一行，在行尾补上标记；
 * - zstd 压缩的（session.v4.jsonl.zstd，官方默认）：整份解开（官方每次追加一个帧，拼起来照样解得开），改完压成一个带校验的
 *   帧（同官方 dsh-session-persistence-jsonl 的 CHECKSUM_OPTIONS），之后官方照常往后追加帧。
 * 投影缓存不用动：它按序号记、只会过期不会错，补标记不改序号也不改内容。只处理当前格式 v4：这类事件是宿主升到
 * DSH 0.2.3-alpha.2（日志已是 v4）以后才写进日志的。
 * 只需要修一次：新宿主不再写旧写法。完整扫完、一份都没失败，就在根目录留个标记（REPAIRED_MARK），以后启动直接跳过
 * （桌面端的日志都是压缩的，每次启动全解一遍太浪费）；有失败的不留，下次启动再试。
 *
 * 单独跑：node session-log-repair.mjs <会话日志根目录>（不给就是 $DSH_HOME/sessions），打一行 JSON 结果。
 *
 * 期限：v0.1.7 起删掉（连同 entrypoint.sh、dev_stack.py、桌面端 session-log-repair.ts 的调用）。老写法 v0.1.3、v0.1.4 已经
 * 发给客户，升到 v0.1.5 时宿主必然重启、这里修一次；再过一版，客户的日志都修过了。业务服务认旧类型名的那一行（pump.py 的
 * HOST_FACTS）留着，没有代价。
 */

import { existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

/** 12-04 以前直接写进日志的类型（state.mjs 的 recordFact、content-guard.mjs 的 BLOCKED_EVENT） */
export const LEGACY_TYPES = Object.freeze([
  'skill/loaded', 'approval/auto', 'skill-gate/passed', 'skill-gate/failed', 'skill-gate/nudged', 'content-safety/blocked',
])
const LOG_NAMES = new Set(['session.v4.jsonl', 'session.v4.jsonl.zstd'])
const MARKERS = LEGACY_TYPES.map(type => `"type":"${type}"`)
/** 根目录下的「已修过」标记 */
export const REPAIRED_MARK = '.knowwork-legacy-records-repaired'
const MAX_DEPTH = 4
const ZSTD_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

/** 一行要不要补：是这几种旧事件、带序号（不是开头那行会话信息）、还没标可忽略 */
function needsMark(line) {
  if (!line.endsWith('}') || !MARKERS.some(marker => line.includes(marker))) return false
  try {
    const event = JSON.parse(line)
    return LEGACY_TYPES.includes(event?.type) && Number.isInteger(event.seq) && event.ignorable !== true
  } catch {
    return false
  }
}

/** 文本里补标记，返回新文本和补了几条 */
export function markLegacyEvents(text) {
  let marked = 0
  const lines = text.split('\n').map((line) => {
    if (!needsMark(line)) return line
    marked += 1
    return `${line.slice(0, -1)},"ignorable":true}`
  })
  return { text: lines.join('\n'), marked }
}

/** 修一份日志：返回补了几条（0 是没动） */
export function repairSessionLog(path) {
  const compressed = path.endsWith('.zstd')
  const raw = readFileSync(path)
  const plain = compressed ? zstdDecompressSync(raw) : raw
  if (!MARKERS.some(marker => plain.includes(marker))) return 0
  const { text, marked } = markLegacyEvents(plain.toString('utf8'))
  if (marked === 0) return 0
  const bytes = Buffer.from(text, 'utf8')
  const temp = join(dirname(path), `.${basename(path)}.repair-${process.pid}.tmp`)
  try {
    writeFileSync(temp, compressed ? zstdCompressSync(bytes, ZSTD_OPTIONS) : bytes, { mode: statSync(path).mode, flush: true })
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
  return marked
}

function* logsUnder(dir, depth = 0) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory() && depth < MAX_DEPTH) yield* logsUnder(path, depth + 1)
    else if (entry.isFile() && LOG_NAMES.has(entry.name)) yield path
  }
}

/**
 * 修一个会话日志根目录下的全部日志。某一份修不成只记一笔、接着修别的：宿主照常启动，那段对话照旧恢复不了。
 * 修过的（根目录有 REPAIRED_MARK）直接跳过。
 * @returns {{ scanned: number, repaired: number, events: number, failed: number, skipped: boolean }}
 */
export function repairSessionLogs(root, { warn = () => {} } = {}) {
  const result = { scanned: 0, repaired: 0, events: 0, failed: 0, skipped: false }
  if (!root || !existsSync(root)) return result
  if (existsSync(join(root, REPAIRED_MARK))) return { ...result, skipped: true }
  for (const path of logsUnder(root)) {
    result.scanned += 1
    try {
      const marked = repairSessionLog(path)
      if (marked > 0) {
        result.repaired += 1
        result.events += marked
      }
    } catch (error) {
      result.failed += 1
      warn(`session log not repaired: ${path}: ${error?.message ?? error}`)
    }
  }
  if (result.failed === 0) writeFileSync(join(root, REPAIRED_MARK), `${new Date().toISOString()}\n`)
  return result
}

if (import.meta.main) {
  const root = process.argv[2] ?? (process.env.DSH_HOME ? join(process.env.DSH_HOME, 'sessions') : '')
  const result = repairSessionLogs(root, { warn: message => process.stderr.write(`${message}\n`) })
  process.stdout.write(`${JSON.stringify({ root, ...result })}\n`)
}
