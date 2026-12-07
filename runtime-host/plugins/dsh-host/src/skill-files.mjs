/**
 * 技能的附带文件（脚本、参考资料、模板）落到执行环境，资源目录报那里（方案 tech-design-skill-resources §4.2）。
 *
 * 照 DSH 官方：技能工具只报资源目录（dsh-tool-skill「资源是指引，而非附件」），让文件真的在那里是技能提供方自己的事。
 * 官方从远处来的技能（dsh-upstream-skills 0.2.3-alpha.2）是下载、校验、先解到暂存目录再改名，发布到
 * `$DSH_HOME/cache/...`，按版本只存一份、新版本就位后才删旧的。我们分两种落法，按执行环境配（技能提供方的 files 配置）：
 * - cache（桌面端本机宿主）：照官方，落在 <root>/<技能名>/<摘要前 16 位>/，各会话共用，文件只读（别的会话也在用）；
 *   同名技能留最近两版，多留一版给还开着的旧会话；
 * - session（服务端共享宿主）：命令和读文件都在这段对话的沙箱容器里，宿主不碰本机文件，所以经文件服务（remote-fs）写进
 *   会话工作区的 .knowwork-skill-files/<技能名>/<摘要前 16 位>/，最后写一个记着摘要的标记文件，标记对得上就不再写。
 *   不放进官方会扫描的 .agents/skills、.dsh/skills，也不和创造模式自带技能的 .knowwork-skills/ 混。
 * 同一个根会话里同一版只落一次（root.skillFiles 记着进行中的），落不成的下次加载再试。
 */

import { FileSystem } from '@deepseek-ai/dsh-fs'
import { chmod, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix } from 'node:path'

export const SESSION_DIR = '.knowwork-skill-files'
const MARKER = '.knowwork-skill-digest'
const STAGING = '.staging-'
const KEEP_VERSIONS = 2
const STALE_STAGING_MS = 60 * 60 * 1000

/**
 * 解析技能提供方的 files 配置：没配是 session（服务端那一份）；cache 要给 DSH_HOME 下的绝对目录。
 * @returns {{ kind: 'session' } | { kind: 'cache', root: string }}
 */
export function filesConfigOf(raw) {
  if (raw === undefined || raw?.kind === 'session') return { kind: 'session' }
  if (raw?.kind === 'cache' && typeof raw.root === 'string' && isAbsolute(raw.root)) return { kind: 'cache', root: raw.root }
  throw new Error('knowwork-skill-provider: files 配置不对（session，或 cache 加绝对目录 root）')
}

const versionOf = skill => skill.digest.slice(0, 16)

/**
 * 把这个技能这一版的附带文件落好，返回资源目录；业务服务说没有文件时返回 undefined。
 * @param {object} root 根会话状态（记着这段会话里已经落过的）
 * @param {{ kind: 'session' } | { kind: 'cache', root: string }} config
 * @param {{ name: string, digest: string }} skill
 * @param {{ fetchFiles: () => Promise<readonly { path: string, content: Buffer }[]>, fs?: object, cwd?: string, signal?: AbortSignal }} io
 */
export function placeSkillFiles(root, config, skill, io) {
  root.skillFiles ??= new Map()
  const key = `${skill.name}@${skill.digest}`
  let placing = root.skillFiles.get(key)
  if (placing === undefined) {
    placing = config.kind === 'cache' ? placeInCache(config.root, skill, io.fetchFiles) : placeInSession(skill, io)
    root.skillFiles.set(key, placing)
    placing.catch(() => root.skillFiles.get(key) === placing && root.skillFiles.delete(key))
  }
  return placing
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** 桌面端：先写暂存目录、整个改名过去（同一版别的会话正好也在落时，谁先改名用谁的） */
async function placeInCache(cacheRoot, skill, fetchFiles) {
  const base = join(cacheRoot, skill.name)
  const dir = join(base, versionOf(skill))
  if (await exists(dir)) return dir
  const files = await fetchFiles()
  if (files.length === 0) return undefined
  await mkdir(base, { recursive: true })
  const staging = await mkdtemp(join(base, STAGING))
  try {
    for (const file of files) {
      const target = join(staging, ...file.path.split('/'))
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, file.content, { mode: file.path.endsWith('.sh') ? 0o555 : 0o444 })
    }
    await rename(staging, dir)
  } catch (error) {
    await removeTree(staging)
    if (await exists(dir)) return dir
    throw error
  }
  pruneCache(base, dir).catch(() => undefined)
  return dir
}

/** 只读文件 Windows 上删不掉，先改回可写再删 */
async function removeTree(dir) {
  const walk = async (path) => {
    const entries = await readdir(path, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const child = join(path, entry.name)
      if (entry.isDirectory()) await walk(child)
      else await chmod(child, 0o644).catch(() => undefined)
    }
  }
  await walk(dir)
  await rm(dir, { recursive: true, force: true })
}

/** 同名技能留最近两版（按落下的时间），刚落的这一版一定留；扔下的暂存目录（落到一半宿主退了）过一小时删 */
async function pruneCache(base, keep) {
  const now = Date.now()
  const versions = []
  for (const entry of await readdir(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const path = join(base, entry.name)
    const { mtimeMs } = await stat(path)
    if (entry.name.startsWith(STAGING)) {
      if (now - mtimeMs > STALE_STAGING_MS) await removeTree(path)
    } else if (path !== keep) {
      versions.push({ path, mtimeMs })
    }
  }
  versions.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const { path } of versions.slice(KEEP_VERSIONS - 1)) await removeTree(path)
}

/** 云端：经文件服务写进会话工作区。cwd 是官方交来的会话工作目录（子 Agent 继承根会话的） */
async function placeInSession(skill, { fs, cwd, fetchFiles, signal }) {
  if (fs === undefined || cwd === undefined) throw new Error('没有会话工作区，附带文件落不下去')
  const dir = posix.join(cwd, SESSION_DIR, skill.name, versionOf(skill))
  const marker = await fs.resolve(posix.join(dir, MARKER), { cwd, signal })
  const written = await fs.readText(marker, signal).catch(() => undefined)
  if (written?.trim() === skill.digest) return dir
  const files = await fetchFiles()
  if (files.length === 0) return undefined
  for (const file of files) {
    const target = await fs.resolve(posix.join(dir, file.path), { cwd, signal })
    await writeBytes(fs, target, file.content, signal)
  }
  await fs.writeText(marker, skill.digest, undefined, signal)
  return dir
}

/**
 * 按字节写（官方 DSH 0.2.3-alpha.3 的 writeBytes：我们的远程文件服务、官方本机与 SSH 都实现了）。官方基类自己带一个
 * 一律拒绝的 writeBytes，没覆盖它的文件服务只能写文本，二进制的写不了就报错（整个技能这次落不成）。
 */
async function writeBytes(fs, target, bytes, signal) {
  const canWriteBytes = typeof fs.writeBytes === 'function' && fs.writeBytes !== FileSystem.prototype.writeBytes
  if (canWriteBytes) return fs.writeBytes(target, bytes, undefined, signal)
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Error(`执行环境写不了二进制文件 ${target.displayPath}`)
  }
  return fs.writeText(target, text, undefined, signal)
}
