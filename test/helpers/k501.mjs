// In-memory provider with a real local HTTP boundary. No public network or credentials.
import { createServer, request } from 'node:http'
import { once, EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'

export async function fakeProvider() {
  const zone = { id: 'zone1', account: { id: 'account1' }, name: 'example.com', status: 'active', type: 'full', name_servers: ['ns.example.org'] }
  const api = { records: [], calls: [], zone, secret: randomUUID(), token: randomUUID(), launches: [], children: [] }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const path = url.pathname
    const reply = (result, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ result, success: status === 200 }))
    }
    if (req.headers.authorization !== 'Bearer ' + api.token) return reply(null, 401)
    let text = ''
    for await (const chunk of req) text += chunk
    const body = text ? JSON.parse(text) : null
    const method = req.method
    api.calls.push({ method, path, body })
    if (api.deny && path.includes(api.deny)) return reply(api.token, 403)
    if (path === '/user/tokens/verify') return reply({ status: 'active' })
    if (path === '/zones') return reply([zone])
    if (path === '/zones/zone1') return reply(zone)
    if (path === '/accounts/account1/cfd_tunnel') {
      if (method === 'POST') {
        api.tunnel = { ...body, id: 't1' }
        return reply(api.tunnel)
      }
      return reply(api.tunnel ? [api.tunnel] : [])
    }
    if (path.endsWith('/t1')) return reply(api.tunnel)
    if (path.endsWith('/token')) return reply(api.secret)
    if (path.endsWith('/configurations')) {
      if (method === 'PUT') api.config = body.config
      return reply({ config: api.config })
    }
    if (path.endsWith('/dns_records')) {
      if (method === 'POST') {
        const item = { ...body, id: randomUUID() }
        api.records.push(item)
        return reply(item)
      }
      return reply(api.records.filter(r => r.name === url.searchParams.get('name')))
    }
    const record = api.records.find(r => path.endsWith('/' + r.id))
    if (record) {
      if (method === 'DELETE') api.records = api.records.filter(r => r !== record)
      if (method === 'PATCH') Object.assign(record, body)
      return reply(record)
    }
    return reply(null, 404)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  api.options = {
    apiOptions: { base: 'http://127.0.0.1:' + server.address().port, lookupNs: async () => ['ns.example.org'] },
    binary: { ensure: async () => 'fixture', status: () => ({ phase: 'cached' }) },
    launch(file, args, options) {
      api.launches.push({ file, args, options })
      const child = Object.assign(new EventEmitter(), {
        pid: 1, exitCode: null, kill(signal) {
          this.signalCode = signal
          this.emit('close', null, signal)
        },
      })
      api.children.push(child)
      return child
    },
  }
  api.close = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
  return api
}

// A loopback stand-in for a public reverse proxy. Inject only the DNS and transport layers.
export function forwarder(getPort) {
  const requests = []
  const network = {
    requests,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    send(url, target, nonce, signal) {
      requests.push([url.origin, url.pathname, target.address])
      return new Promise((resolve, reject) => {
        const req = request({
          hostname: '127.0.0.1', port: getPort(), path: url.pathname + url.search, signal, agent: false,
          headers: { host: url.host, 'x-wishrun-probe': nonce },
        }, res => {
          const headers = res.headers
          const sse = url.pathname === '/api/messages'
          res.on('error', reject)
          let data = ''
          res.on('data', buf => {
            data += buf
            if (sse && data.includes('\n\n')) {
              resolve({ data: url.hostname.startsWith('slow.') ? '' : data, headers })
              res.destroy()
            }
          })
          res.on('end', () => {
            if (url.hostname.startsWith('other.') && url.pathname === '/up') {
              data = JSON.stringify({ ...JSON.parse(data), pid: process.pid + 1 })
            }
            resolve({ headers, data })
          })
        })
        req.on('error', reject)
        req.end()
      })
    },
  }
  return network
}
