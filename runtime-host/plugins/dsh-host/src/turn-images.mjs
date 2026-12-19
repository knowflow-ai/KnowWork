/**
 * 这一轮直接给模型看的图（服务端宿主）：业务服务在模型能看图时给附件标上 imageMediaType（attachment-handles.mjs），
 * 这里照官方 dsh-tool-fs 0.2.3-alpha.4 的 read_image 的路子把图存进官方附件存储：经宿主的 ctx.fs（remote-fs.mjs，
 * 就是这段对话的会话容器）读出 input/ 里的原图，交给 ctx.attachments.saveImage（校验、规范化、持久保存），
 * 换来的图片引用作为官方图片块放进这条用户消息，之后几轮的请求官方照样带上它。
 *
 * - 附件在发消息前已经由业务服务放进会话容器（附件认领时），所以这时读得到；
 * - 读的上限照 read_image：单张不超过附件存储的单图上限和单条消息上限里小的那个；
 * - 某张图读不出、存不进（损坏、像素太多、部署不收这种格式）：这一张就不放图，照看不了图的给（文件说明、识别出的文字
 *   还在，模型能看图也还能自己 read_image），不让整条消息失败；
 * - 一轮最多花 IMAGE_BUDGET_MS 存图：宿主存好图才回应「发消息」，业务服务等这个回应最多 30 秒（host_client 的
 *   CONTROL_TIMEOUT），超时它当这一轮失败、宿主却可能随后照样发出去。预算用完还没轮到的图照只给说明处理，读文件也带剩下的时间；
 * - 没挂官方附件存储或文件服务时一张也不放（官方 read_image 同样要它们）。附件存储、文件服务都按需 ctx.get 取
 *   （宿主插件没声明依赖它们，直接 ctx.fs 会被 cordis 拦下）。
 * 桌面端本机宿主不收业务服务的附件，不用它。
 */
import { hostMount } from './workpath.mjs'

/** 一轮存图最多花多久（毫秒），远小于业务服务等「发消息」回应的 30 秒 */
export const IMAGE_BUDGET_MS = 15_000

/**
 * @param {object} ctx 宿主插件的上下文（取 attachments 与 fs 两个服务）
 * @param {{ warn: Function }} log
 * @param {{ budgetMs?: number, now?: () => number }} [options] 测试换预算与时钟
 * @returns {(sessionId: string, files: readonly object[]) => Promise<Map<object, object>>}
 */
export function createTurnImages(ctx, log, { budgetMs = IMAGE_BUDGET_MS, now = Date.now } = {}) {
  return async function imagesOf(sessionId, files) {
    const shown = new Map()
    const wanted = files.filter((file) => file.image !== undefined)
    if (wanted.length === 0) return shown
    const attachments = ctx.get('attachments')
    const fs = ctx.get('fs')
    if (attachments === undefined || fs === undefined) return shown
    const limits = attachments.imageLimits
    const cap = Math.min(limits.maxImageBytes, limits.maxMessageImageBytes)
    const deadline = now() + budgetMs
    for (const file of wanted) {
      if (!limits.mediaTypes.includes(file.image.mediaType)) continue
      const left = deadline - now()
      if (left <= 0) {
        log.warn('image %s of session %s goes to the model as a file only: out of time for images this turn', file.name, sessionId)
        continue
      }
      try {
        const target = await fs.resolve(hostMount(sessionId).at(file.image.at))
        const data = await fs.readBytes(target, AbortSignal.timeout(left), cap)
        shown.set(file, await attachments.saveImage({ data, mediaType: file.image.mediaType, name: file.name }))
      } catch (error) {
        log.warn('image %s of session %s goes to the model as a file only: %s', file.name, sessionId,
          error instanceof Error ? error.message : String(error))
      }
    }
    return shown
  }
}
