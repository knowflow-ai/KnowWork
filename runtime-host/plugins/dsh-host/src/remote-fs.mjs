/**
 * 服务端宿主的 `ctx.fs`：官方文件工具、present、工作目录服务读写的是这段对话的会话容器里的文件，不是宿主机的。
 *
 * 文件操作就是官方 @deepseek-ai/dsh-fs-env（0.2.3-alpha.4）：经执行环境（session-environment.mjs）连进容器里的官方守护进程，
 * 规则与官方本机文件系统同一份（dsh-util-file-operations），一次操作一次运行。这一层只管：
 * - 路径按会话认（同老做法）：`/sessions/<会话>/…`（宿主写法）、`/workspace/…`（容器里的写法，按调用方的会话工作目录换）、
 *   相对路径（按 cwd）；工作区外的一律拒，调用方只能落到自己的会话。工作区里的路径用相对写法交给守护进程，按它的工作目录解析
 *   （容器里是 /workspace，取自 capabilities().cwd，不写死）；
 * - targetKey 用官方的（句柄 + NUL + 容器里的真实路径）：模型的工具、宿主插件都走这一份，「改之前要读过」不会对不上；
 *   processPath、displayPath 换回 `/sessions/<根会话>/…`：官方 present 交给业务服务的是 processPath，收产物只认这个写法，
 *   模型看到的路径也和以前一样；
 * - 会话根目录本地回答「是目录」、不进容器：官方工作目录服务每轮都核对一次它（dsh-working-directory 的 ensure），
 *   照官方走的话只问答的对话也会起容器；容器建起来时它一定在。真要列它里面的文件时才进容器解析；
 * - 写入按目标串行（照官方 dsh-fs-local 0.2.3-alpha.4 的 withLocks：官方 dsh-fs-env 说明里写着两次运行之间不加锁）；
 * - 区间读取：官方 EnvironmentFileOperations 没有 readByteRange，这里定义一个守护进程里的函数，照 dsh-fs-local 的 readByteWindow
 *   先核对是普通文件、只读那一段；
 * - 成批写新文件（writeFiles，技能的附带文件用）：官方一个文件一次运行，几千个文件要来回几千趟，这里一批一次运行；
 * - 不支持监听（基类默认拒绝）。
 */

import { posix } from 'node:path'
import { z } from 'zod'
import { FileSystem, FsError, FsVersion, fsErrorFromErrno } from '@deepseek-ai/dsh-fs'
import { EnvironmentFiles } from '@deepseek-ai/dsh-fs-env'
import { withSession } from './session-environment.mjs'
import { onSessionDropped, rootSessionIdOf } from './state.mjs'
import { SANDBOX, hostMount, locateHostPath } from './workpath.mjs'

const ROOT_KEY = 'kw-session-root\0'
const ENV_KEY = /^session-([^\0]+)\0(.*)$/s
const ROOT_INFO = Object.freeze({ version: FsVersion('session-root'), type: 'directory', size: 0 })
const MAX_RANGE = 16 * 1024 * 1024
// 一批写多少：官方一条消息最多 64MB；单个文件比 BATCH_BYTES 大的自己一批
const BATCH_FILES = 500
const BATCH_BYTES = 8 * 1024 * 1024

/** 在守护进程里跑：按区间读一个普通文件（只能用 env 上的接口，不能引用外面的变量） */
async function readRange(request, env) {
  let handle
  try {
    const info = await env.fs.stat(request.path)
    if (!info.isFile()) return { code: 'EISDIR', message: 'not a regular file' }
    if (request.length === 0) return { data: new Uint8Array(0) }
    handle = await env.fs.open(request.path, 'r')
    const length = Math.max(0, Math.min(request.length, info.size - request.offset))
    const buffer = new Uint8Array(length)
    const { bytesRead } = await handle.read(buffer, 0, length, request.offset)
    return { data: buffer.subarray(0, bytesRead) }
  } catch (error) {
    return { code: typeof error?.code === 'string' ? error.code : 'EIO', message: String(error?.message ?? error) }
  } finally {
    await handle?.close()
  }
}

/** 在守护进程里跑：把一批文件写到 request.dir 下，缺的目录建好（只能用 env 上的接口，不能引用外面的变量） */
async function writeBatch(request, env) {
  try {
    const dirs = new Set(request.files.map(file => env.path.dirname(env.path.join(request.dir, file.path))))
    for (const dir of dirs) await env.fs.mkdir(dir, { recursive: true })
    for (const file of request.files) await env.fs.writeFile(env.path.join(request.dir, file.path), file.content)
    return { written: request.files.length }
  } catch (error) {
    return { code: typeof error?.code === 'string' ? error.code : 'EIO', message: String(error?.message ?? error) }
  }
}

/** 按文件数和大小分批 */
function* batchesOf(files) {
  let batch = []
  let bytes = 0
  for (const file of files) {
    if (batch.length > 0 && (batch.length >= BATCH_FILES || bytes + file.content.length > BATCH_BYTES)) {
      yield batch
      batch = []
      bytes = 0
    }
    batch.push(file)
    bytes += file.content.length
  }
  if (batch.length > 0) yield batch
}

const BATCH_RESULT = z.union([z.object({ written: z.number() }), z.object({ code: z.string(), message: z.string() })])

const RANGE_RESULT = z.union([
  z.object({ data: z.instanceof(Uint8Array) }),
  z.object({ code: z.string(), message: z.string() }),
])

function throwIfAborted(signal, verb) {
  if (signal?.aborted) throw new FsError(`${verb} aborted`, 'FS_ABORTED')
}

export default class RemoteFileSystem extends FileSystem {
  static inject = ['environments']
  locks = new Map()
  /** 根会话 → 守护进程的工作目录（工作区在容器里的真实路径） */
  workspaces = new Map()

  constructor(ctx) {
    super(ctx)
    this.environments = ctx.environments
    this.envFiles = new EnvironmentFiles(ctx.environments)
    this.readRange = ctx.environments.define(readRange, { result: RANGE_RESULT })
    this.writeBatch = ctx.environments.define(writeBatch, { result: BATCH_RESULT })
    ctx.effect(() => onSessionDropped(sessionId => { this.workspaces.delete(sessionId) }))
  }

  /**
   * 路径 → 根会话与工作区里的相对写法（根是空串）。只认会话工作区里的路径：`/workspace/...` 按调用方的会话工作目录换（模型与技能
   * 习惯这么写），相对路径按 cwd 解析；工作区外的（`/etc/passwd`、`..` 越出去的）一律拒，模型的文件工具只碰这段对话的工作区。
   * 调用方（模型的文件工具带着本会话的工作目录）只能落到自己的会话：管道用的是路径里那个会话的令牌，不核对的话，知道别人对话 id
   * 的模型就能读写别人的容器。子智能体继承根会话的工作目录，照样通过。
   */
  locate(path, cwd) {
    if (typeof path !== 'string' || path.trim().length === 0 || path.includes('\0')) {
      throw new FsError('file_path must be a non-empty string', 'FS_NOT_FOUND')
    }
    const caller = cwd === undefined ? undefined : locateHostPath(cwd)
    const inWorkspace = path.startsWith('/') ? SANDBOX.of(path) : undefined
    const absolute = inWorkspace !== undefined && caller !== undefined ? hostMount(caller.sessionId).at(inWorkspace)
      : path.startsWith('/') ? path : cwd === undefined ? undefined : posix.join(cwd, path)
    const located = absolute === undefined ? undefined : locateHostPath(absolute)
    const rootOf = session => rootSessionIdOf(session) ?? session
    if (located === undefined || (caller !== undefined && rootOf(caller.sessionId) !== rootOf(located.sessionId))) {
      throw new FsError(`cannot access "${path}": only files under the session working directory are available`, 'FS_PERMISSION_DENIED')
    }
    return { rootId: rootOf(located.sessionId), relative: located.relative }
  }

  rootTarget(rootId) {
    return { targetKey: `${ROOT_KEY}${rootId}`, displayPath: hostMount(rootId).root }
  }

  /** target → 根会话、容器里的真实路径；会话根目录的本地 target 标 root */
  parse(target) {
    const key = String(target.targetKey)
    if (key.startsWith(ROOT_KEY)) return { rootId: key.slice(ROOT_KEY.length), root: true }
    const match = ENV_KEY.exec(key)
    if (match === null) throw new FsError(`"${target.displayPath}" is not a session file`, 'FS_PERMISSION_DENIED')
    return { rootId: match[1], real: match[2], root: false }
  }

  /** 容器里的真实路径 → 宿主写法；工作区外的原样 */
  hostPath(rootId, real) {
    const workspace = this.workspaces.get(rootId) ?? SANDBOX.root
    if (real === workspace) return hostMount(rootId).root
    return real.startsWith(`${workspace}/`) ? hostMount(rootId).at(real.slice(workspace.length + 1)) : real
  }

  wrap(target) {
    const parsed = this.parse(target)
    return parsed.root ? target : { targetKey: target.targetKey, displayPath: this.hostPath(parsed.rootId, parsed.real) }
  }

  /** 在这个根会话的执行环境里做一件事；第一次用时记下工作区的真实路径 */
  session(rootId, signal, run) {
    return withSession(this.environments, rootId, async handle => {
      if (!this.workspaces.has(rootId)) {
        const capabilities = await this.environments.capabilities(handle, { signal: signal ?? AbortSignal.timeout(60_000) })
        this.workspaces.set(rootId, capabilities.cwd)
      }
      return run(this.envFiles.files(handle), handle)
    })
  }

  /** 交给官方操作的 target：会话根目录这时才进容器解析 */
  async official(files, target, signal) {
    return this.parse(target).root ? files.resolve('.', { signal }) : target
  }

  op(target, signal, run) {
    const { rootId } = this.parse(target)
    return this.session(rootId, signal, async files => run(files, await this.official(files, target, signal)))
  }

  withLocks(keys, op) {
    const ordered = [...new Set(keys.map(String))].sort()
    const acquire = async (index) => {
      const key = ordered[index]
      if (key === undefined) return op()
      const run = (this.locks.get(key) ?? Promise.resolve()).then(() => acquire(index + 1))
      const tail = run.then(() => undefined, () => undefined)
      this.locks.set(key, tail)
      try {
        return await run
      } finally {
        if (this.locks.get(key) === tail) this.locks.delete(key)
      }
    }
    return acquire(0)
  }

  async resolve(path, opts) {
    throwIfAborted(opts?.signal, 'resolve')
    const { rootId, relative } = this.locate(path, opts?.cwd)
    if (relative === '') return this.rootTarget(rootId)
    return this.session(rootId, opts?.signal, async files => this.wrap(await files.resolve(relative, { signal: opts?.signal })))
  }

  processPath(target) {
    const parsed = this.parse(target)
    return parsed.root ? hostMount(parsed.rootId).root : this.hostPath(parsed.rootId, parsed.real)
  }

  fileUrl(target) {
    return new URL(`file://${encodeURI(this.processPath(target))}`).href
  }

  contains(parent, child) {
    const base = this.processPath(parent)
    const path = this.processPath(child)
    return path === base || path.startsWith(`${base}/`)
  }

  async stat(target, signal) {
    throwIfAborted(signal, 'stat')
    if (this.parse(target).root) return { ...ROOT_INFO }
    return this.op(target, signal, (files, own) => files.stat(own, signal))
  }

  async lstat(path, opts, signal) {
    throwIfAborted(signal, 'lstat')
    const { rootId, relative } = this.locate(path, opts?.cwd)
    if (relative === '') return { ...ROOT_INFO }
    return this.session(rootId, signal, files => files.lstat(relative, {}, signal))
  }

  readText(target, signal) {
    return this.op(target, signal, (files, own) => files.readText(own, signal))
  }

  streamText(target, signal) {
    return this.op(target, signal, (files, own) => files.streamText(own, signal))
  }

  readBytes(target, signal, maxBytes) {
    return this.op(target, signal, (files, own) => files.readBytes(own, signal, maxBytes))
  }

  async readByteRange(target, range, signal) {
    throwIfAborted(signal, 'read')
    if (this.parse(target).root) throw new FsError(`cannot read "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    const length = Math.min(range.length, MAX_RANGE)
    const { rootId, real } = this.parse(target)
    const result = await this.session(rootId, signal, (_files, handle) => this.readRange(handle,
      { path: real, offset: range.offset, length }, { signal: signal ?? AbortSignal.timeout(60_000) }))
    if ('data' in result) return result.data
    throw fsErrorFromErrno('read', target.displayPath, Object.assign(new Error(result.message), { code: result.code }))
  }

  async listDir(target, signal) {
    const entries = await this.op(target, signal, (files, own) => files.listDir(own, signal))
    return entries.map(entry => ({ ...entry, target: this.wrap(entry.target) }))
  }

  writeText(target, content, expected, signal, sandboxPolicy) {
    return this.withLocks([target.targetKey], () =>
      this.op(target, signal, (files, own) => files.writeText(own, content, expected, signal, sandboxPolicy)))
  }

  writeBytes(target, data, expected, signal, sandboxPolicy) {
    return this.withLocks([target.targetKey], () =>
      this.op(target, signal, (files, own) => files.writeBytes(own, data, expected, signal, sandboxPolicy)))
  }

  /**
   * 把一批文件写到目录 target 下（同名的盖掉）。path 是相对这个目录的安全路径（没有 `..`、不是绝对路径），由调用方先查好。
   * @param {readonly { path: string, content: Uint8Array }[]} files
   */
  async writeFiles(target, files, signal) {
    const { rootId, real, root } = this.parse(target)
    if (root) throw new FsError('files must go into a directory under the session root', 'FS_PERMISSION_DENIED')
    await this.withLocks([target.targetKey], async () => {
      for (const batch of batchesOf(files)) {
        throwIfAborted(signal, 'write')
        const result = await this.session(rootId, signal, (_files, handle) => this.writeBatch(handle,
          { dir: real, files: batch.map(({ path, content }) => ({ path, content })) }, { signal: signal ?? AbortSignal.timeout(60_000) }))
        if (!('written' in result)) {
          throw fsErrorFromErrno('write', target.displayPath, Object.assign(new Error(result.message), { code: result.code }))
        }
      }
    })
  }

  editText(target, edit, expected, signal, sandboxPolicy) {
    return this.withLocks([target.targetKey], () =>
      this.op(target, signal, (files, own) => files.editText(own, edit, expected, signal, sandboxPolicy)))
  }

  patchText(target, hunks, expected, signal, sandboxPolicy) {
    return this.withLocks([target.targetKey], () =>
      this.op(target, signal, (files, own) => files.patchText(own, hunks, expected, signal, sandboxPolicy)))
  }

  deleteFile(target, expected, signal, sandboxPolicy) {
    return this.withLocks([target.targetKey], () =>
      this.op(target, signal, (files, own) => files.deleteFile(own, expected, signal, sandboxPolicy)))
  }

  moveFile(source, destination, options, signal, sandboxPolicy) {
    if (source.targetKey === destination.targetKey) {
      throw new FsError(`cannot move "${source.displayPath}" to itself`, 'FS_SAME_TARGET')
    }
    return this.withLocks([source.targetKey, destination.targetKey], () =>
      this.op(source, signal, async (files, own) => files.moveFile(own, await this.official(files, destination, signal),
        options, signal, sandboxPolicy)))
  }
}

export const name = 'knowwork-remote-fs'
