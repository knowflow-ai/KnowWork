// 服务端可由镜像提供额外的宿主身份校验。未安装指定实现时禁止降级启动。
import { EPOCH } from './state.mjs'

const provider = process.env.KNOWWORK_HOST_ACCESS_PROVIDER
if (!provider && /^(1|true|on|yes|y|t)$/i.test(process.env.KNOWWORK_HOST_LEASE_ENABLED ?? '')) {
  throw new Error('未安装所配置的宿主身份校验模块')
}

export const hostAccess = provider ? (await import(provider)).createAccess(EPOCH) : {
  async headers() { return {} },
  check() {},
  accepts(headers) { return headers['x-knowwork-host-epoch'] === undefined },
}
