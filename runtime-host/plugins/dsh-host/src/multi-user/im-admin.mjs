/**
 * 个人助理的管理接口（宿主 HTTP 的 /v1/im/…，http-host.mjs 转过来，宿主令牌）：业务服务替人扫码建机器人、列出、检查、
 * 启停、移除。官方接入服务（ctx.imConnector）的方法不分人，这里按业务服务传来的属主过滤和记账（属主账本 IM_BOT）；
 * 谁能做什么（只看自己的、管理员看全空间、空间开没开这项功能）由业务服务判，宿主不判。
 *
 * - 扫码：官方 provision 是一个要等人扫码的长调用。这里在内存里记着每一次的进度（二维码链接、验证码、结果），业务服务轮询；
 *   宿主重启时进行中的扫码作废。参数照官方扫码创建：飞书、admitOwner（扫码人是唯一能和它对话的人）、可以往聊天里发；
 *   分派会话的预设是一个没登记的名字，消息由路由插件（im.mjs）先激活主人的对话再交给官方，官方共用那个智能体；
 * - 填已有应用的凭据：照官方 create（App ID 和密钥），分派会话同扫码。官方这样建的机器人没有创建者，接纳名单先放占位、
 *   谁都不理，主人私聊发绑定码认领（im-binding.mjs）；绑定码这里发，待绑定的可以重新发；
 * - 移除：照官方 remove（停掉、删记录和密钥，飞书上的应用保留），账本那一笔一起删；主人名下的对话留着。
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { HostError } from '../intake.mjs'
import { IM_BOT } from './im.mjs'
import { bindings as sharedBindings, isUnbound, UNBOUND } from './im-binding.mjs'

// 分派会话的预设：故意没登记（见 im.mjs 第 3 条）
const UNREGISTERED_PRESET = 'knowwork-im-assistant'
const LABEL_MAX = 64
const SECRET_MAX = 512
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/
// 扫码结束后进度还留多久（业务服务轮询到结果就够了）
const FINISHED_TTL_MS = 10 * 60_000

function ownerOf(value) {
  const workspaceId = typeof value?.workspaceId === 'string' ? value.workspaceId : ''
  const userId = typeof value?.userId === 'string' ? value.userId : ''
  if (!ID_RE.test(workspaceId) || !ID_RE.test(userId)) throw new HostError(400, 'invalid_request', 'owner 要有 workspaceId 和 userId')
  return { workspaceId, userId }
}

function idOf(value, what) {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new HostError(400, 'invalid_request', `${what} 不合法`)
  return value
}

function labelOf(value) {
  const label = typeof value === 'string' ? value.trim() : ''
  if (label.length === 0 || label.length > LABEL_MAX) throw new HostError(400, 'invalid_request', `label 要 1 到 ${LABEL_MAX} 个字`)
  return label
}

const messageOf = error => (error instanceof Error ? error.message : String(error))

/** 官方接入服务的错误码 → 给业务服务的（conflict：这个应用已经有机器人了） */
function hostErrorOf(error) {
  if (error?.code === 'conflict') return new HostError(409, 'bot_conflict', '这个飞书应用已经接成机器人了')
  if (error?.code === 'configuration') return new HostError(400, 'invalid_request', messageOf(error))
  if (error?.code === 'unavailable') return new HostError(503, 'im_unavailable', messageOf(error))
  return error
}

/** 官方运行状态 → 给业务服务的形状（不带官方的连接对象） */
function stateView(state) {
  if (state?.kind === 'failed') return { kind: 'failed', error: state.error }
  if (state?.kind === 'running') return { kind: 'running', ...state.avatar ? { avatar: state.avatar } : {} }
  return { kind: String(state?.kind ?? 'unknown') }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ now?: () => number, dshHome?: string }} [options]
 */
export function createImAdmin(ctx, options = {}) {
  const now = options.now ?? Date.now
  const dshHome = options.dshHome ?? process.env.DSH_HOME ?? '/tmp'
  const bindings = options.bindings ?? sharedBindings
  const provisions = new Map()

  /** 接纳规则：只放 users 里的人，可以往聊天里发，分派会话交给路由插件（im.mjs 第 3 条） */
  const accessFor = users => ({
    chats: [], users, writable: true,
    dispatch: { agentPreset: UNREGISTERED_PRESET, provider: 'knowwork-gateway', model: 'default', cwd: join(dshHome, 'im-assistant') },
  })

  function services() {
    const connector = ctx.get('imConnector')
    const owners = ctx.get('knowworkOwners')
    if (connector === undefined || owners === undefined) throw new HostError(503, 'im_unavailable', '宿主没有挂官方 IM')
    return { connector, owners }
  }

  /**
   * 机器人建好后记到主人名下；账本没记上就把机器人删掉再报错：不在账本里的机器人列不出来、管不了（官方 remove 照旧保留
   * 飞书上的应用，主人可以用填凭据的方式再接）。
   */
  async function assignOrRemove(connector, owners, bot, owner) {
    try {
      await owners.assign(IM_BOT, bot.id, owner)
    } catch (error) {
      await connector.remove(bot.id).catch(removal => {
        ctx.logger.warn('im assistant: could not remove unrecorded bot %s: %s', bot.id, messageOf(removal))
      })
      throw error
    }
  }

  function sweep() {
    for (const [id, run] of provisions) {
      if (run.finishedAt !== undefined && now() - run.finishedAt > FINISHED_TTL_MS) provisions.delete(id)
    }
  }

  function provisionView(id) {
    const run = provisions.get(id)
    if (run === undefined) throw new HostError(404, 'provision_not_found', '这次扫码不存在或已过期')
    // 带上发起人：业务服务据此只让发起扫码的那个人看进度、放弃
    return {
      id, state: run.state, owner: run.owner, ...run.url ? { url: run.url } : {}, ...run.code ? { code: run.code } : {},
      ...run.botId ? { botId: run.botId } : {}, ...run.error ? { error: run.error } : {},
      ...run.errorCode ? { errorCode: run.errorCode } : {},
    }
  }

  function startProvision(body) {
    const { connector, owners } = services()
    const owner = ownerOf(body?.owner)
    const label = labelOf(body?.label)
    sweep()
    const id = randomUUID()
    const controller = new AbortController()
    const run = { owner, state: 'waiting', controller }
    provisions.set(id, run)
    const finish = changes => Object.assign(run, changes, { finishedAt: now() })
    const request = {
      platform: 'lark',
      label,
      options: { platform: 'feishu' },
      enabled: true,
      access: accessFor([]),
      admitOwner: true,
      signal: controller.signal,
      interaction: {
        notify: notice => { run.url = notice?.url ?? run.url; run.code = notice?.code ?? run.code },
        prompt: async () => { throw new Error('扫码过程中官方要求填写信息，个人助理不支持') },
      },
    }
    // 扫码完成、记账本，哪一步出错都落到 failed（记账本出错时 assignOrRemove 已删掉机器人）
    void (async () => {
      try {
        const bot = await connector.provision(request)
        await assignOrRemove(connector, owners, bot, owner)
        finish({ state: 'done', botId: bot.id })
        ctx.logger.info('im assistant: bot %s created for %s:%s', bot.id, owner.workspaceId, owner.userId)
      } catch (error) {
        // 官方飞书注册的错误码（denied 在飞书里取消、expired 二维码过期、protocol）：业务服务据此说给人听
        const errorCode = typeof error?.code === 'string' ? error.code : undefined
        finish({ state: controller.signal.aborted ? 'cancelled' : 'failed', error: messageOf(error), errorCode })
      }
    })()
    return provisionView(id)
  }

  function cancelProvision(id) {
    const run = provisions.get(id)
    if (run === undefined) throw new HostError(404, 'provision_not_found', '这次扫码不存在或已过期')
    if (run.state === 'waiting') run.controller.abort(new Error('业务服务放弃了这次扫码'))
    return { id, cancelled: run.state === 'waiting' }
  }

  async function botView(connector, id, owner) {
    const bot = await connector.get(id)
    if (bot === undefined) return undefined
    return {
      id, label: bot.label, platform: bot.platform, appId: bot.appId, enabled: bot.enabled, owner,
      // 填凭据建的还没认主人（im-binding.mjs）
      bound: !isUnbound(bot.access),
      createdAt: bot.createdAt, state: stateView(await connector.state(id)),
    }
  }

  /** 用已有应用的凭据建机器人，记到主人名下，发第一个绑定码 */
  async function createBot(body) {
    const { connector, owners } = services()
    const owner = ownerOf(body?.owner)
    const label = labelOf(body?.label)
    const appId = idOf(typeof body?.appId === 'string' ? body.appId.trim() : body?.appId, 'appId')
    const secret = typeof body?.secret === 'string' ? body.secret.trim() : ''
    if (secret.length === 0 || secret.length > SECRET_MAX) throw new HostError(400, 'invalid_request', `secret 要 1 到 ${SECRET_MAX} 个字符`)
    let bot
    try {
      bot = await connector.create({
        platform: 'lark', label, appId, secret, options: { platform: 'feishu' }, enabled: true, access: accessFor([UNBOUND]),
      })
    } catch (error) {
      throw hostErrorOf(error)
    }
    await assignOrRemove(connector, owners, bot, owner)
    ctx.logger.info('im assistant: bot %s created from an existing app for %s:%s', bot.id, owner.workspaceId, owner.userId)
    return { bot: await botView(connector, bot.id, owner), binding: bindings.issue(bot.id) }
  }

  /** 待绑定的机器人重新发一个绑定码（旧的作废） */
  async function issueBinding(id) {
    const { view } = await ownedBot(id)
    if (view.bound) throw new HostError(409, 'bot_bound', '这个个人助理已经绑定主人了')
    return bindings.issue(id)
  }

  async function listBots(query) {
    const { connector, owners } = services()
    const workspaceId = idOf(query.get('workspaceId'), 'workspaceId')
    const userId = query.get('userId') === null ? undefined : idOf(query.get('userId'), 'userId')
    const mine = (await owners.owned(IM_BOT))
      .filter(([, owner]) => owner.workspaceId === workspaceId && (userId === undefined || owner.userId === userId))
    const views = await Promise.all(mine.map(([id, owner]) => botView(connector, id, owner)))
    return views.filter(view => view !== undefined)
  }

  async function ownedBot(id) {
    const { connector, owners } = services()
    const owner = await owners.ownerOf(IM_BOT, id)
    const view = owner === undefined ? undefined : await botView(connector, id, owner)
    if (view === undefined) throw new HostError(404, 'bot_not_found', '没有这个个人助理')
    return { connector, owners, view }
  }

  async function checkBot(id) {
    const { connector } = await ownedBot(id)
    return await connector.check(id)
  }

  async function updateBot(id, body) {
    if (typeof body?.enabled !== 'boolean') throw new HostError(400, 'invalid_request', '只能改 enabled')
    const { connector } = await ownedBot(id)
    await connector.update(id, { enabled: body.enabled })
    return (await ownedBot(id)).view
  }

  async function removeBot(id) {
    const { connector, owners } = await ownedBot(id)
    await connector.remove(id)
    await owners.release(IM_BOT, id)
    bindings.forget(id)
    return { id, removed: true }
  }

  /**
   * @param {string} method
   * @param {string} path /v1/im/… 之后的部分已在 URL 里
   * @param {URLSearchParams} query
   * @param {() => Promise<any>} body
   */
  async function handle(method, path, query, body) {
    if (method === 'POST' && path === '/v1/im/provisions') return [201, startProvision(await body())]
    const provision = /^\/v1\/im\/provisions\/([^/]+)$/.exec(path)
    if (provision !== null) {
      const id = idOf(decodeURIComponent(provision[1]), '扫码编号')
      if (method === 'GET') return [200, provisionView(id)]
      if (method === 'DELETE') return [200, cancelProvision(id)]
    }
    if (method === 'GET' && path === '/v1/im/bots') return [200, await listBots(query)]
    if (method === 'POST' && path === '/v1/im/bots') return [201, await createBot(await body())]
    const bot = /^\/v1\/im\/bots\/([^/]+)(?:\/(check|binding))?$/.exec(path)
    if (bot !== null) {
      const id = idOf(decodeURIComponent(bot[1]), '机器人编号')
      if (bot[2] === 'check' && method === 'GET') return [200, await checkBot(id)]
      if (bot[2] === 'binding' && method === 'POST') return [201, await issueBinding(id)]
      if (bot[2] === undefined && method === 'GET') return [200, (await ownedBot(id)).view]
      if (bot[2] === undefined && method === 'PATCH') return [200, await updateBot(id, await body())]
      if (bot[2] === undefined && method === 'DELETE') return [200, await removeBot(id)]
    }
    throw new HostError(404, 'not_found', '路径不存在')
  }

  return { handle }
}
