/**
 * 云端对话的文件页（业务服务转给本人）：按会话列目录、全工作区搜索，以及文件标签看文件变没变的版本号（stat）。直接调官方
 * 工作区文件服务（@deepseek-ai/dsh-api-workspace-files 0.4.0-rc.1 的 workspaceFiles：scopeOf → list / search / stat），
 * 规则全在官方：
 * 目录只能在会话工作目录里列，搜索只在工作目录里找、结果是相对路径，条目、匹配、时长都有官方的上限。
 * 官方服务读的是 ctx.fs（会话容器），搜索的 ripgrep 经 ctx.subprocess 在会话容器里跑（remote-subprocess 换成容器里的 rg）。
 * 容器没起时不在这里起：业务服务先查容器在不在，不在就不来问。
 */
import { posix } from 'node:path'
import { HostError } from './intake.mjs'
import { getSession } from './state.mjs'

const MAX_PATH = 4096
const MAX_QUERY = 500
const MAX_EXCLUDED = 200

/** 官方的错误码 → HTTP（dsh-api-workspace-files 抛的那几种）：请求的问题 400、找不到 404、超时取消 504、搜索跑不起来 502，
 * 别的（官方内部错误）500。错误码原样带回去，业务服务按码给人看的说明 */
const STATUS = new Map([
  ['gateway/bad-request', 400],
  ['workspace-file/outside-workspace', 400],
  ['workspace-file/not-directory', 400],
  ['workspace-file/not-regular-file', 400],
  ['workspace-file/not-found', 404],
  ['session/not-found', 404],
  ['workspace-file/host-unavailable', 503],
  ['gateway/cancelled', 504],
  ['workspace-file/search-failed', 502],
])
const statusOf = code => STATUS.get(code) ?? 500

/** 官方服务读的是 ctx.fs（我们的 remote-fs.mjs，进会话容器），文件系统那一层的错误码原样透上来：换成官方工作区文件的码，
 * 业务服务只认一套。越出会话工作目录是 remote-fs 拦下的（FS_PERMISSION_DENIED） */
const FS_CODES = new Map([
  ['FS_PERMISSION_DENIED', 'workspace-file/outside-workspace'],
  ['FS_SANDBOX_DENIED', 'workspace-file/outside-workspace'],
  ['FS_NOT_FOUND', 'workspace-file/not-found'],
  ['FS_NOT_DIRECTORY', 'workspace-file/not-directory'],
  ['FS_ABORTED', 'gateway/cancelled'],
])

function hostErrorOf(error) {
  if (error instanceof HostError) return error
  const code = FS_CODES.get(error?.code) ?? error?.code
  return new HostError(statusOf(code), typeof code === 'string' ? code : 'workspace_files_failed',
    error instanceof Error ? error.message : String(error))
}

function searchRequestOf(body) {
  const { query, excludedPaths = [], includeHidden = false, respectGitignore = true } = body ?? {}
  if (typeof query !== 'string' || query.length === 0 || query.length > MAX_QUERY) {
    throw new HostError(400, 'invalid_request', `query 要是 1～${MAX_QUERY} 字的字符串`)
  }
  if (!Array.isArray(excludedPaths) || excludedPaths.length > MAX_EXCLUDED
    || excludedPaths.some(path => typeof path !== 'string' || path.length > MAX_PATH)) {
    throw new HostError(400, 'invalid_request', 'excludedPaths 要是字符串数组')
  }
  if (typeof includeHidden !== 'boolean' || typeof respectGitignore !== 'boolean') {
    throw new HostError(400, 'invalid_request', 'includeHidden、respectGitignore 要是布尔值')
  }
  return { query, excludedPaths, includeHidden, respectGitignore }
}

export function createWorkspaceFiles(ctx) {
  const service = () => {
    const files = ctx.get('workspaceFiles')
    if (files === undefined) throw new HostError(503, 'workspace_files_unavailable', '工作区文件服务没有挂上')
    return files
  }
  const scopeOf = async (files, sessionId, signal) => {
    // 官方按磁盘上存着的会话也认得出工作目录，但没打开的会话（宿主重启过、空闲释放了）手上没有沙箱令牌，读不到容器：
    // 照「会话不在」报，业务服务据此先恢复打开再来问
    if (getSession(sessionId) === undefined) throw new HostError(404, 'session_not_found', `会话没有打开：${sessionId}`)
    const scope = await files.scopeOf(sessionId, signal)
    if (scope === undefined) throw new HostError(404, 'session_not_found', `会话不存在：${sessionId}`)
    return scope
  }
  /** 官方只收绝对路径（带在哪个执行主机上）：页面给的是相对会话工作目录的，按官方给的那个根补全；根目录是空串。
   *  越出工作目录的（../）照样补全交过去，由官方与会话容器拦 */
  const locationOf = (scope, path) => {
    const [{ host, rootDir }] = scope.roots
    return { path: posix.resolve(rootDir, path), ...(host.kind === 'exec-host' ? { hostId: host.id } : {}) }
  }
  return {
    async list(sessionId, path) {
      if (typeof path !== 'string' || path.length > MAX_PATH) throw new HostError(400, 'invalid_request', 'path 太长')
      const files = service()
      const signal = AbortSignal.timeout(60_000)
      try {
        const scope = await scopeOf(files, sessionId, signal)
        return await files.list(scope, locationOf(scope, path), signal)
      } catch (error) {
        throw hostErrorOf(error)
      }
    },
    /**
     * 一个文件的版本号与大小（官方 stat：不读内容；版本号是官方给的不透明记号，只拿来比）。文件标签据此判断文件变没变，
     * 变了才重新读（官方文件预览 useResource 的做法）
     */
    async stat(sessionId, path) {
      if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH) {
        throw new HostError(400, 'invalid_request', 'path 要是 1～4096 字的字符串')
      }
      const files = service()
      const signal = AbortSignal.timeout(60_000)
      try {
        const scope = await scopeOf(files, sessionId, signal)
        const info = await files.stat(scope, locationOf(scope, path), signal)
        return { version: info.version, size: info.bytes ?? null }
      } catch (error) {
        throw hostErrorOf(error)
      }
    },
    async search(sessionId, body) {
      const request = searchRequestOf(body)
      const files = service()
      const signal = AbortSignal.timeout(60_000)
      try {
        const scope = await scopeOf(files, sessionId, signal)
        return await files.search(scope, locationOf(scope, ''), request, signal)
      } catch (error) {
        throw hostErrorOf(error)
      }
    },
  }
}
