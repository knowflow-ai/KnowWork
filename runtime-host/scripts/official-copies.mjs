/**
 * 照抄的官方实现登记与核对：DSH 升级后官方源码变了，我们要知道哪份副本该对照同步。
 *
 * 官方插件指南要求界面插件不引用官方客户端包、照源码抄（dsh-agent-preset/skills/dsh-doc/references/practices.md），
 * 宿主那边也有照官方实现改写的插件。抄过的每一处都登记在 runtime-host/official-copies.json：官方哪个包的哪个文件
 * （或文件里的哪一行、哪个函数，例如图标表里的一项）、抄的时候的 SHA-256、抄到我们哪个文件。宿主测试（tests/official-copies.test.mjs）
 * 按当前装着的官方包逐项比对，升级 DSH 一定改 package.json，CI 的宿主测试必跑，变了就红。
 *
 * 用法：
 *   node scripts/official-copies.mjs            列出哪些变了、哪些找不到
 *   node scripts/official-copies.mjs --update   对照官方改动同步完副本以后，把登记的摘要与版本更新成当前的
 *   加 --host <目录>：核对别处的一份登记（那个目录里有 official-copies.json 和装着官方包的 node_modules，
 *   例如扩展自己的那份），登记里的 repoRoot 写那个目录到仓库根的相对路径
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HOST_ROOT = fileURLToPath(new URL('..', import.meta.url))
const MANIFEST = 'official-copies.json'

/**
 * 一项登记要比对的文字：整个文件；或文件里以 excerpt 开头（去掉缩进后）的那一行；block 为真时从那一行起到同样缩进的
 * 第一个「}」为止（一个函数或方法），大文件里只抄了一个函数时用它，文件别处改了不误报。
 */
export function sourceText(content, excerpt, block = false) {
  if (excerpt === undefined) return content
  const lines = content.split('\n')
  const starts = lines.flatMap((line, index) => (line.trimStart().startsWith(excerpt) ? [index] : []))
  if (starts.length !== 1) return undefined
  const [start] = starts
  if (!block) return lines[start]
  const indent = lines[start].slice(0, lines[start].length - lines[start].trimStart().length)
  const end = lines.findIndex((line, index) => index > start && line === `${indent}}`)
  return end === -1 ? undefined : lines.slice(start, end + 1).join('\n')
}

export function digest(text) {
  return createHash('sha256').update(text).digest('hex')
}

/** 登记里一项的来源文件在装着的官方包里的位置（来源写成「包名/包内路径」） */
function sourcePath(hostRoot, source) {
  return join(hostRoot, 'node_modules', source)
}

/**
 * 逐项比对。返回：
 * - changed：官方源码和登记时不一样（摘要对不上），列出新摘要；
 * - missing：官方文件没了、挪了，或那一行找不到、不止一行；
 * - orphaned：我们的副本文件不在了（登记该删）。
 */
export async function checkCopies({ hostRoot = HOST_ROOT, repoRoot } = {}) {
  const manifest = JSON.parse(await readFile(join(hostRoot, MANIFEST), 'utf8'))
  const root = repoRoot ?? join(hostRoot, manifest.repoRoot ?? '..')
  const changed = []
  const missing = []
  const orphaned = []
  for (const entry of manifest.copies) {
    const label = entry.excerpt === undefined ? entry.source : `${entry.source}（${entry.excerpt}）`
    for (const copy of entry.copies) {
      if (!existsSync(join(root, copy))) orphaned.push({ label, copy })
    }
    const path = sourcePath(hostRoot, entry.source)
    if (!existsSync(path)) {
      missing.push({ label, copies: entry.copies, reason: '官方包里没有这个文件了' })
      continue
    }
    const text = sourceText(await readFile(path, 'utf8'), entry.excerpt, entry.block)
    if (text === undefined) {
      missing.push({ label, copies: entry.copies, reason: '文件里找不到这一行（或不止一行）' })
      continue
    }
    const now = digest(text)
    if (now !== entry.sha256) changed.push({ label, copies: entry.copies, sha256: now })
  }
  return { dsh: manifest.dsh, host: relative(root, hostRoot) || '.', changed, missing, orphaned }
}

/** 给人看的报告：哪份官方源码变了、该对照我们哪个文件 */
export function report({ dsh, host = 'runtime-host', changed, missing, orphaned }) {
  const lines = []
  for (const item of changed) lines.push(`官方改了：${item.label}\n  对照同步：${item.copies.join('、')}`)
  for (const item of missing) lines.push(`${item.reason}：${item.label}\n  原来抄到：${item.copies.join('、')}`)
  for (const item of orphaned) lines.push(`副本不在了（删掉这项登记）：${item.copy}（来源 ${item.label}）`)
  if (lines.length === 0) return `照抄的官方实现都和登记时（DSH ${dsh}）一致`
  return [
    `照抄的官方实现和登记时（DSH ${dsh}）不一致，共 ${lines.length} 处：`,
    ...lines,
    `对照官方改动同步副本（或确认不用改）后，在仓库根跑 node runtime-host/scripts/official-copies.mjs --host ${host} --update 更新登记。`,
  ].join('\n')
}

/** 把登记的摘要与版本换成当前装着的；找不到的不动（要手动改登记） */
export async function updateCopies({ hostRoot = HOST_ROOT } = {}) {
  const manifest = JSON.parse(await readFile(join(hostRoot, MANIFEST), 'utf8'))
  const lock = JSON.parse(await readFile(join(hostRoot, 'package-lock.json'), 'utf8'))
  const copies = []
  for (const entry of manifest.copies) {
    const path = sourcePath(hostRoot, entry.source)
    const text = existsSync(path) ? sourceText(await readFile(path, 'utf8'), entry.excerpt, entry.block) : undefined
    copies.push(text === undefined ? entry : { ...entry, sha256: digest(text) })
  }
  const dsh = lock.packages['node_modules/@deepseek-ai/dsh']?.version ?? manifest.dsh
  await writeFile(join(hostRoot, MANIFEST), `${JSON.stringify({ ...manifest, dsh, copies }, null, 2)}\n`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const at = process.argv.indexOf('--host')
  const hostRoot = at === -1 ? HOST_ROOT : resolve(process.argv[at + 1] ?? '.')
  if (process.argv.includes('--update')) {
    await updateCopies({ hostRoot })
  }
  const result = await checkCopies({ hostRoot })
  process.stdout.write(`${report(result)}\n`)
  process.exitCode = result.changed.length + result.missing.length + result.orphaned.length === 0 ? 0 : 1
}
