/**
 * 业务服务宿主存储接口的测试桩（照 server/src/knowwork_server/host_storage/api.py，在内存里）：整单元读、导入（已有 409；带 replaces 时只在
 * 版本对得上才整份换）、
 * 按条写删（删了才盖版本戳）、写全局，宿主令牌。units 直接看存了什么；start(port) 可以指定端口（测业务服务晚起）。
 */

import { createServer } from 'node:http'

/** @param {{ token: string, port?: number }} options */
export async function startStorageStub({ token, port = 0 }) {
  /** @type {Map<string, { version: number, global: unknown, tables: Record<string, Record<string, unknown>> }>} */
  const units = new Map()
  const requests = []
  const stamp = (name, version) => {
    const unit = units.get(name) ?? { version, global: null, tables: {} }
    unit.version = version
    units.set(name, unit)
    return unit
  }
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = raw ? JSON.parse(raw) : undefined
    requests.push({ method: req.method, path: req.url, body })
    const reply = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(payload === undefined ? '' : JSON.stringify(payload))
    }
    if (req.headers.authorization !== `Bearer ${token}`) return reply(401, { detail: '宿主令牌无效' })
    const url = new URL(req.url, 'http://stub')
    const match = /^\/internal\/host\/v1\/storage\/([a-z][a-z0-9_]*)(?:\/(record|delete|global))?$/.exec(url.pathname)
    if (match === null) return reply(404, { detail: 'not found' })
    const [, name, action] = match
    if (req.method === 'GET' && action === undefined) {
      const unit = units.get(name)
      return unit === undefined ? reply(404, { detail: '没有这个单元' }) : reply(200, { name, ...structuredClone(unit) })
    }
    if (req.method === 'PUT' && action === undefined) {
      const replaces = url.searchParams.get('replaces')
      const conflict = replaces === null ? units.has(name) : units.get(name)?.version !== Number(replaces)
      if (conflict) return reply(409, { detail: '已经有这个单元，或版本对不上' })
      units.set(name, { version: body.version, global: body.global ?? null, tables: structuredClone(body.tables ?? {}) })
      return reply(201)
    }
    if (req.method === 'PUT' && action === 'record') {
      const unit = stamp(name, body.version)
      unit.tables[body.table] = { ...unit.tables[body.table], [body.key]: body.value }
      return reply(204)
    }
    if (req.method === 'POST' && action === 'delete') {
      const rows = units.get(name)?.tables[body.table] ?? {}
      const gone = body.keys.filter(key => key in rows)
      if (gone.length > 0) {
        const unit = stamp(name, body.version)
        unit.tables[body.table] = Object.fromEntries(Object.entries(rows).filter(([key]) => !gone.includes(key)))
      }
      return reply(200, { deleted: gone.length })
    }
    if (req.method === 'PUT' && action === 'global') {
      stamp(name, body.version).global = body.value
      return reply(204)
    }
    return reply(405, { detail: 'method not allowed' })
  })
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve))
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/internal/host/v1`,
    port: server.address().port,
    units,
    requests,
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve) }),
  }
}
