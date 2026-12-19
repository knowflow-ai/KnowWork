/**
 * 远程 `ctx.subprocess`：宿主里所有子进程都落到会话容器里执行，模型发起的进程一律不在宿主机上跑。
 *
 * 按输出方式分两条路：
 * - 收集模式（官方 bash 执行器就用这种，输出在命令结束时一次拿回）：经这段对话的执行环境（session-environment.mjs）在容器里的
 *   官方守护进程上跑，照官方 dsh-tool-bash（0.2.3-alpha.4）src/environment.ts 远程执行那一支用守护进程的 env.exec。官方执行器
 *   在这层之上实现超时、取消、输出截断与后台任务；超出上限的输出留尾部（同官方 SubprocessCollect 的规矩，守护进程也是留尾部）。
 *   技能的凭据在守护进程的环境变量里（业务服务起守护进程时放的，命令自然继承），宿主不经手；
 * - 执行中要来回通话的（stdin / stdout / stderr 管道、fd 7 控制管道、终端）：交给本会话的 DSH 官方 SSH 执行环境
 *   （ssh-worlds.mjs），PTC、持久 shell 才用得了；守护进程的协议是一次运行一个结果，走不了这种进程。
 *   业务服务没打开流式执行时这条路报错，收集模式不受影响。
 * 两条路共用的规矩：
 * - 会话按 cwd 认（`/sessions/<会话 id>/...`），cwd 不在会话目录下直接拒绝；
 *   模型的 bash 能自己给 workdir，所以还要核对调用方：官方 shell 环境给每次模型调用带上 DSH_SESSION_ID（保留键，
 *   模型改不了），它所属的根会话必须就是 cwd 里的会话，否则知道别人对话 id 就能在别人的容器里执行；
 * - 环境变量只带调用方显式给的，宿主机路径类的 DSH_HOME、DSH_PROFILE_DIR 不往容器里带；守护进程的 exec 没有环境变量参数，
 *   用 `/usr/bin/env K=V … 命令` 带；
 * - 收集模式不支持 stdin（模型的 bash 调用不给 stdin）；取消与超时：调用方的 signal 一触发就中止这次运行，等守护进程确认它起的
 *   进程都停了（awaitStop）。
 */

import { z } from 'zod'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { withSession } from './session-environment.mjs'
import { locateHostPath } from './workpath.mjs'
import { createSshWorlds } from './ssh-worlds.mjs'
import { createRequire } from 'node:module'
import { PassThrough } from 'node:stream'
import { onSessionDropped, rootSessionIdOf } from './state.mjs'

const HOST_ONLY_ENV = new Set(['DSH_HOME', 'DSH_PROFILE_DIR'])

const collected = mode => typeof mode === 'object' && mode !== null && typeof mode.maxBytes === 'number'

/**
 * 只往外吐、不读输入的管道进程（官方工作区文件搜索的 ripgrep：stdin 不要、stdout 是管道、stderr 收集、没有控制管道）：
 * 不用来回通话，照收集模式在守护进程里跑完，再把 stdout 整份当成流交回去。
 */
function outputOnly(stdio) {
  const quietStdin = stdio.stdin === 'ignore' || (typeof stdio.stdin === 'object' && stdio.stdin.data === '')
  return quietStdin && stdio.stdout === 'pipe' && collected(stdio.stderr) && stdio.control === undefined
}

/** 执行中要来回通话的：任一路是管道或继承、有控制管道、或者给了非空 stdin。 */
function streaming(stdio) {
  const quietStdin = stdio.stdin === 'ignore' || (typeof stdio.stdin === 'object' && stdio.stdin.data === '')
  return !quietStdin || !collected(stdio.stdout) || !collected(stdio.stderr) || stdio.control !== undefined
}

/** 在守护进程里跑一条命令（只能用 env 上的接口，不能引用外面的变量）；cwd 是工作区里的相对写法，按守护进程的工作目录解析 */
async function remoteExec(request, env) {
  const argv = request.env.length > 0 ? ['/usr/bin/env', ...request.env, ...request.argv] : request.argv
  return env.exec(argv, { cwd: env.path.resolve(env.cwd, request.cwd) })
}

const EXEC_RESULT = z.object({
  exitCode: z.number().nullable(),
  signal: z.string().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  stdoutTruncated: z.boolean(),
  stderrTruncated: z.boolean(),
}).passthrough()

/** 超出上限留尾部 */
function tail(text, maxBytes) {
  const bytes = Buffer.from(text, 'utf8')
  return bytes.length > maxBytes ? { bytes: bytes.subarray(bytes.length - maxBytes), cut: true } : { bytes, cut: false }
}

/** 命令结束前读到空，结束后读到全文；按字节偏移，互不消费（SubprocessOutputReader 合同）。 */
function reader(state, stream) {
  return {
    readFrom(fromByte) {
      const bytes = state[stream]
      if (bytes === undefined) return { text: '', nextOffset: fromByte, lossy: false }
      const start = Math.min(Math.max(0, fromByte), bytes.length)
      return { text: bytes.subarray(start).toString('utf8'), nextOffset: bytes.length, lossy: state.lossy[stream] && start === 0 }
    },
  }
}

function envOf(env) {
  const out = {}
  for (const [key, value] of Object.entries(env ?? {})) {
    if (typeof value === 'string' && !HOST_ONLY_ENV.has(key)) out[key] = value
  }
  return out
}

/**
 * 官方工作区文件的搜索（dsh-util-ripgrep 的 spawnRipgrep）在宿主上找随包带的 ripgrep，再交给 ctx.subprocess 执行；
 * 我们的 ctx.subprocess 在会话容器里跑，容器里没有宿主上的那个路径：换成容器里装的 rg（沙箱镜像装了 ripgrep）。
 * KNOWWORK_SANDBOX_RIPGREP 可以改（宿主测试的沙箱替身在本机起守护进程，就用宿主上的这一份）。
 */
const HOST_RIPGREP = (() => {
  try {
    return createRequire(import.meta.url)('@vscode/ripgrep').rgPath
  } catch {
    return undefined
  }
})()
const containerArgv = (argv) =>
  HOST_RIPGREP !== undefined && argv[0] === HOST_RIPGREP
    ? [process.env.KNOWWORK_SANDBOX_RIPGREP || 'rg', ...argv.slice(1)]
    : [...argv]

export default class RemoteSubprocessRuntime extends SubprocessRuntime {
  static inject = ['environments']

  constructor(ctx, config = {}) {
    super(ctx)
    this.config = config
    this.environments = ctx.environments
    this.exec = ctx.environments.define(remoteExec, { result: EXEC_RESULT })
    this.worlds = undefined // 第一次流式执行时才建（没用到就不起 ssh、不写任何文件）
    ctx.effect(() => onSessionDropped(sessionId => { this.worlds?.close(sessionId) }))
    ctx.effect(() => () => this.worlds?.closeAll())
  }

  ssh() {
    this.worlds ??= createSshWorlds(this.ctx, { baseUrl: this.config.baseUrl })
    return this.worlds
  }

  /** 认出 cwd 所在的会话，并核对调用方只能落到自己根会话的工作目录。 */
  locate(spec) {
    const located = locateHostPath(spec.cwd)
    if (located === undefined) throw new Error(`remote subprocess: cwd must be inside the session working directory: ${spec.cwd}`)
    const caller = spec.env?.DSH_SESSION_ID
    if (caller !== undefined && rootSessionIdOf(caller) !== located.sessionId) {
      throw new Error(`remote subprocess: cwd must be inside the caller's own session working directory: ${spec.cwd}`)
    }
    return located
  }

  async resolveExecutable(command) {
    if (typeof command !== 'string' || command.length === 0) throw new Error('remote subprocess: empty command')
    if (command.includes('/') && !command.startsWith('/')) throw new Error('remote subprocess: relative executable paths are not supported')
    return command
  }

  async terminalEnvironment() {
    return { platform: 'linux', shell: 'bash' }
  }

  async spawnTerminal(spec) {
    const located = this.locate(spec)
    return this.ssh().spawnTerminal(located.sessionId, { ...spec, env: envOf(spec.env) })
  }

  spawn(spec) {
    if (spec.signal?.aborted) throw new Error('remote subprocess: aborted before spawn')
    if (!Array.isArray(spec.argv) || spec.argv.length === 0) throw new Error('remote subprocess: argv must not be empty')
    const located = this.locate(spec)
    const piped = outputOnly(spec.stdio)
    if (streaming(spec.stdio) && !piped) return this.ssh().spawn(located.sessionId, { ...spec, env: envOf(spec.env) })
    const limits = { stdout: piped ? Number.POSITIVE_INFINITY : spec.stdio.stdout.maxBytes, stderr: spec.stdio.stderr.maxBytes }
    const env = Object.entries(envOf(spec.env)).map(([key, value]) => `${key}=${value}`)

    const state = { stdout: undefined, stderr: undefined, lossy: { stdout: false, stderr: false } }
    const controller = new AbortController()
    const signal = spec.signal === undefined ? controller.signal : AbortSignal.any([spec.signal, controller.signal])
    const request = { argv: containerArgv(spec.argv), cwd: located.relative === '' ? '.' : located.relative, env }
    const done = withSession(this.environments, rootSessionIdOf(located.sessionId) ?? located.sessionId,
      handle => this.exec(handle, request, { signal, awaitStop: true })).then(result => {
      const out = tail(result.stdout, limits.stdout)
      const err = tail(result.stderr, limits.stderr)
      state.stdout = out.bytes
      state.stderr = err.bytes
      state.lossy = { stdout: out.cut || result.stdoutTruncated, stderr: err.cut || result.stderrTruncated }
      return { exitCode: result.exitCode, signal: result.signal }
    }, error => {
      if (signal.aborted) {
        state.stdout ??= Buffer.alloc(0)
        state.stderr ??= Buffer.alloc(0)
        return { exitCode: null, signal: 'SIGKILL' }
      }
      throw error
    })
    const settled = done.then(() => undefined, () => undefined)
    // 只出不进的管道进程：跑完把 stdout 写进流；出错或被取消就以错误结束这个流。守护进程只留输出的最后一段
    // （默认约 16MB），超了开头就丢了，流里第一条会是半截：这时也以错误结束，不交出残缺的输出
    const stdout = piped ? new PassThrough() : undefined
    if (stdout !== undefined) {
      done.then(() => {
        if (state.lossy.stdout) stdout.destroy(new Error('remote subprocess: output exceeds what the execution environment keeps'))
        else stdout.end(state.stdout ?? Buffer.alloc(0))
      }, error => stdout.destroy(error))
    }

    return {
      stdin: undefined, stdout, stderr: undefined, control: undefined,
      collected: { stdout: piped ? undefined : reader(state, 'stdout'), stderr: reader(state, 'stderr') },
      done,
      terminate: () => controller.abort(),
      async waitForExit(waitSignal) {
        if (waitSignal === undefined) {
          await settled
          return true
        }
        return Promise.race([settled.then(() => true), new Promise(resolve => {
          if (waitSignal.aborted) resolve(false)
          waitSignal.addEventListener('abort', () => resolve(false), { once: true })
        })])
      },
    }
  }
}

export const name = 'knowwork-remote-subprocess'
