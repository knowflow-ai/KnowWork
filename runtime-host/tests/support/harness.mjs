/**
 * 测试支撑：启动官方模拟模型服务与 KnowWork 宿主（真实 DSH 组合，不 mock 内核），
 * 并提供调用宿主 HTTP 接口、读取事件流的小工具。
 */

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, cpSync, mkdirSync, readFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const PROFILE_TEMPLATE = join(ROOT, 'profile')
const DSH_BIN = join(ROOT, 'node_modules', '.bin', 'dsh')
const TEST_OVERLAY = join(ROOT, 'tests', 'overlays', 'test-tools.yml')

/** 每个测试一个独立的 DSH_HOME，避免会话文件互相影响。 */
export function freshDshHome() {
  const home = mkdtempSync(join(tmpdir(), 'kw-dsh-home-'))
  const profile = join(home, 'profiles', 'knowwork-host')
  mkdirSync(profile, { recursive: true })
  for (const file of ['package.json', 'cordis.yml', 'cordis.patch.yml', 'pnpm-workspace.yaml']) {
    cpSync(join(PROFILE_TEMPLATE, file), join(profile, file))
  }
  mkdirSync(join(profile, 'node_modules', '@knowwork'), { recursive: true })
  symlinkSync(join(ROOT, 'plugins', 'dsh-host'), join(profile, 'node_modules', '@knowwork', 'dsh-host'))
  symlinkSync(join(ROOT, 'plugins', 'host-bundle'), join(profile, 'node_modules', '@knowwork', 'dsh-host-bundle'))
  // 宿主另装、配置补丁按包名引用的官方包（官方 IM），同试装宿主（server 的 hosts/launcher.py profile_packages）
  for (const name of profilePackages()) {
    mkdirSync(dirname(join(profile, 'node_modules', name)), { recursive: true })
    symlinkSync(join(ROOT, 'node_modules', name), join(profile, 'node_modules', name))
  }
  return home
}

/** host-bundle/package.json 的 knowwork.profilePackages */
export function profilePackages() {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'plugins', 'host-bundle', 'package.json'), 'utf8'))
  return manifest.knowwork?.profilePackages ?? []
}

/**
 * @param {{ sequence: string[], toolName?: string, toolArguments?: string, chunkDelayMs?: number, successText?: string }} mock
 * @param {Record<string, string>} [env]
 * @param {{ stdin?: 'pipe' | 'ignore', home?: string, token?: string }} [options]
 *   token：宿主令牌（不给就随机）；测试桩要事先知道它时给（宿主带它回调业务服务，例如宿主存储）
 */
export async function startHost(mock, env = {}, options = {}) {
  const llm = await startMockLlmServer({
    sequence: mock.sequence,
    repeatLast: true,
    toolName: mock.toolName,
    toolArguments: mock.toolArguments,
    chunkDelayMs: mock.chunkDelayMs,
    chunkSize: mock.chunkSize,
    successText: mock.successText,
  })
  const token = options.token ?? randomBytes(24).toString('hex')
  const home = options.home ?? freshDshHome()
  // options.patches：再叠加几份测试配置（例如工作流试点），按顺序跟在测试工具配置后面
  const patches = (options.patches ?? []).flatMap(file => ['--patch', file])
  const child = spawn(DSH_BIN, ['--profile', 'knowwork-host', '--patch', TEST_OVERLAY, ...patches], {
    cwd: ROOT,
    env: {
      ...process.env,
      DSH_HOME: home,
      DEEPSEEK_BASE_URL: `${llm.baseURL}/v1`,
      DEEPSEEK_API_KEY: 'mock-key',
      KNOWWORK_HOST_TOKEN: token,
      KNOWWORK_HOST_PORT: '0',
      KNOWWORK_MODEL_PROVIDER: 'deepseek-official',
      KNOWWORK_MODEL: 'deepseek-chat',
      ...env,
    },
    stdio: [options.stdin ?? 'pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  let stdout = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdout.on('data', chunk => { stdout += chunk })
  const port = await new Promise((resolvePort, reject) => {
    child.on('error', reject)
    let out = ''
    const timer = setTimeout(() => reject(new Error(`宿主 60 秒内未就绪\nstdout:${out}\nstderr:${stderr}`)), 60_000)
    child.stdout.on('data', chunk => {
      out += chunk
      for (const line of out.split('\n')) {
        try {
          const parsed = JSON.parse(line)
          if (parsed.knowworkHostReady) { clearTimeout(timer); resolvePort(parsed.port) }
        } catch { /* 非就绪行 */ }
      }
    })
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`宿主退出 code=${code}\nstderr:${stderr}`)) })
  })
  const base = `http://127.0.0.1:${port}`
  const call = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const json = await res.json()
    return { status: res.status, body: json }
  }
  const stop = async ({ keepHome = false, signal = 'SIGTERM' } = {}) => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(r => child.once('exit', r))
      child.stdin?.end()
      child.kill(signal)
      await exited
    }
    await llm.close?.()
    if (!keepHome) rmSync(home, { recursive: true, force: true })
  }
  return { base, token, call, llm, stop, child, home, stderr: () => stderr, stdout: () => stdout }
}

/**
 * 订阅事件流，直到 predicate 返回 true 或超时；返回收到的全部帧。
 * @param {{ base: string, token: string }} host
 */
// 宿主插件写进会话日志的事实（state.mjs 的 recordFact）：和业务服务事件泵同一条规则还原成原来的帧（server pump.py 的 HOST_FACTS），
// 测试看到的和业务服务一样
// 宿主写的是官方插件记录（plugin:knowwork/<原类型>，带 ignorable，state.mjs 的 RECORD_PREFIX）：先去掉前缀还原成原来的类型
const HOST_FACTS = new Set(['approval/auto', 'approval/review', 'skill/loaded', 'skill-gate/passed', 'skill-gate/failed', 'skill-gate/nudged'])
const RECORD_PREFIX = 'plugin:knowwork/'
export function asFact(frame) {
  if (frame.kind !== 'session/event') return frame
  let data = frame.data
  if (typeof data?.type === 'string' && data.type.startsWith(RECORD_PREFIX)) {
    const { ignorable: _ignorable, ...rest } = data
    data = { ...rest, type: data.type.slice(RECORD_PREFIX.length) }
  }
  if (HOST_FACTS.has(data?.type)) return { ...frame, kind: data.type, data: data.data }
  return data === frame.data ? frame : { ...frame, data }
}

/**
 * 读事件流直到 predicate 为真，返回读到的帧；返回的数组上挂着 positions（各来源读到的官方序号），下一次传 { after: frames.positions }
 * 从那之后接着读（宿主按来源与官方序号续读，见 http-host.mjs 的 streamEvents）。after 不给或给 0 就从头读。
 */
export async function collectEvents(host, sessionId, predicate, { after, timeoutMs = 20_000 } = {}) {
  if (after !== undefined && after !== 0 && !(after instanceof Map)) throw new Error('after 要传上一次返回的 frames.positions')
  const positions = new Map(after instanceof Map ? after : [])
  const query = [...positions].map(([source, seq]) => `after=${encodeURIComponent(`${source}:${seq}`)}`).join('&')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const frames = []
  try {
    const res = await fetch(`${host.base}/v1/sessions/${encodeURIComponent(sessionId)}/events${query ? `?${query}` : ''}`, {
      headers: { authorization: `Bearer ${host.token}` },
      signal: controller.signal,
    })
    const decoder = new TextDecoder()
    let buffer = ''
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true })
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line.length === 0) continue
        const frame = asFact(JSON.parse(line))
        if (frame.epoch !== 'live') positions.set(frame.epoch, Math.max(positions.get(frame.epoch) ?? -1, frame.cursor))
        frames.push(frame)
        if (predicate(frame, frames)) return Object.assign(frames, { positions })
      }
    }
  } catch (error) {
    if (error.name !== 'AbortError') throw error
    throw new Error(`等待事件超时，已收到：${frames.map(f => f.kind + ':' + (f.data?.type ?? '')).join(', ')}`)
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  return Object.assign(frames, { positions })
}

export const isTurnEnd = frame => frame.kind === 'session/event' && frame.data?.type === 'turn/end'
/**
 * 含这段文字的用户消息之后的那个 turn/end：宿主重启、空闲释放后重新打开，事件流从头读时积压里还有之前几轮
 * （重启打断的那一轮，官方恢复时还会补一个 interrupted 的 turn/end），要等的是新发的这一句的那一轮
 */
export const isTurnEndAfter = text => (frame, frames) => isTurnEnd(frame) && frames.some(f =>
  f.kind === 'session/event' && f.data?.type === 'user/message' && JSON.stringify(f.data).includes(text))

/** 官方日志里的审批事件：根会话的 session/event，或子 Agent 转发上来的 subagent/event；type 不对就是 undefined。 */
export function approvalEvent(frame, type) {
  const event = frame.kind === 'session/event' ? frame.data : frame.kind === 'subagent/event' ? frame.data?.event : undefined
  return event?.type === type ? event.data : undefined
}

export const isApprovalAsked = frame => approvalEvent(frame, 'approval/asked') !== undefined

/** 这些帧里第一条 approval/decided 的结果 */
export const decidedOutcome = frames => frames.map(frame => approvalEvent(frame, 'approval/decided')).find(Boolean)?.outcome

/**
 * 等这个会话的待答审批有 count 条：日志里的 approval/asked 比应答者登记待答项早一点（中间隔着「本会话授权」那次查询），
 * 看到 asked 马上查列表可能还是空的。
 */
export async function pendingApprovals(host, sessionId, count = 1, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const listed = await host.call('GET', `/v1/sessions/${encodeURIComponent(sessionId)}/approvals`)
    if (listed.status !== 200 || listed.body.length >= count || Date.now() > deadline) return listed.body
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}
