/**
 * 模拟业务服务的宿主凭据记录接口（server 的 host_credentials/api.py）：内存里存，按版本比较后写（对不上 409），宿主令牌。
 * beforeWrite：每次写之前调一下，测试用它在中间插一次别人的改动。
 */

import { createServer } from 'node:http'

export async function startCredentialsStub({ token, beforeWrite } = {}) {
  const records = new Map()
  const requests = []
  const server = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(body === undefined ? '' : JSON.stringify(body))
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    requests.push({ method: req.method, url: req.url })
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { detail: '令牌不对' })
    const path = req.url.replace(/^\/credentials\/records/, '')
    if (req.method === 'GET' && path === '') {
      return send(200, [...records].sort(([a], [b]) => a.localeCompare(b)).map(([key, { record }]) => ({ key, kind: record.kind })))
    }
    const key = path.replace(/^\//, '')
    if (req.method === 'GET') return records.has(key) ? send(200, records.get(key)) : send(404, { detail: '没有这条记录' })
    if (req.method === 'DELETE') return send(200, { deleted: records.delete(key) })
    if (req.method === 'PUT') {
      await beforeWrite?.(key, records)
      const { record, version } = JSON.parse(raw)
      const current = records.get(key)
      if ((current?.version ?? null) !== version) return send(409, { detail: '记录已经变了，重读再写' })
      records.set(key, { record, version: (version ?? 0) + 1 })
      return send(200, { version: (version ?? 0) + 1 })
    }
    return send(405, {})
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    records,
    requests,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}
