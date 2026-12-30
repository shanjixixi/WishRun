import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { request as http } from 'node:http'
import { request as https } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { isAllowedOrigin, isAllowedHost } from '../../http.mjs'
import { heartbeatFrame } from '../../shared/stream-heartbeat.mjs'
import { failure, protectedLogin, reasonOf } from './common.mjs'

const privateRanges = new BlockList()
for (const prefix of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
  '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20']) {
  const [ip, mask] = prefix.split('/')
  privateRanges.addSubnet(ip, Number(mask), isIP(ip) === 4 ? 'ipv4' : 'ipv6')
}

export function publicAddress(address) {
  const family = isIP(address)
  if (family === 4) return !privateRanges.check(address)
  // Accept only global unicast IPv6. Also excludes IPv4-mapped and NAT64 literals.
  return family === 6 && /^[23][a-f0-9]{3}:/i.test(address) && !privateRanges.check(address, 'ipv6')
}

export function normalizeOrigin(value, external = true) {
  if (typeof value !== 'string' || value.length > 2048 || !/^https?:\/\/[^\s@\\/?#%]+\/?$/i.test(value.trim())) throw failure('invalid')
  let url
  try { url = new URL(value.trim()) } catch { throw failure('invalid') }
  if (url.port === '0') throw failure('invalid')
  if (external) {
    const name = url.hostname.replace(/\.$/, '')
    if (isIP(name) || name.length > 253 || !name.includes('.') || /(^|\.)(localhost|local|internal|arpa|invalid|onion)$/.test(name) ||
      !name.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw failure('unsafe')
    url.hostname = name
  }
  return url.origin
}

function bounded(promise, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const stop = () => reject(failure('timeout'))
    signal.addEventListener('abort', stop, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

// No ambient proxy, redirects, cookies or reused sockets. Resolve once per leg and dial the checked IP only.
export function fetchLeg(url, target, nonce, signal) {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:'
    const req = (secure ? https : http)(url, {
      agent: false, signal, autoSelectFamily: false, family: target.family,
      lookup: (_name, _opts, cb) => cb(null, target.address, target.family),
      servername: url.hostname, rejectUnauthorized: true,
      headers: { 'x-wishrun-probe': nonce, 'cache-control': 'no-store', connection: 'close' },
    }, res => {
      const fail = reason => { reject(failure(reason)); res.destroy() }
      if (res.socket.remoteAddress !== target.address || (res.statusCode >= 300 && res.statusCode < 400)) return fail('unsafe')
      if (res.statusCode !== 200) return fail(url.pathname === '/up' ? 'timeout' : url.pathname === '/api/auth/state' ? 'login' : 'sse')
      let data = ''
      res.setEncoding('utf8')
      res.on('error', reject)
      res.on('data', buf => {
        data += buf
        if (data.length > 16_384) fail('unsafe')
        if (url.pathname === '/api/messages' && data.includes('\n\n')) {
          resolve({ data, headers: res.headers })
          res.destroy()
        }
      })
      res.on('end', () => resolve({ data, headers: res.headers }))
    })
    req.on('error', err => reject(failure(/CERT|TLS|SSL|SELF_SIGNED|ISSUER/.test(err.code || '') ? 'tls' : 'timeout')))
    req.end()
  })
}

const streamPath = '/api/messages?hb=data'
export function endpointProbes({ up, getAuth, resolve = lookup, send = fetchLeg, timeout = 5000 }) {
  const pending = new Map()
  async function leg(origin, path, signal) {
    const url = new URL(path, origin)
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)])
    let addresses
    try { addresses = await bounded(resolve(url.hostname, { all: true, verbatim: true }), deadline) }
    catch { throw failure('timeout') }
    if (!addresses.length || addresses.some(a => !publicAddress(a.address))) throw failure('unsafe')
    const nonce = randomUUID()
    const proof = randomUUID()
    pending.set(nonce, { path, host: url.host, proof, deadline })
    try {
      const { headers, data } = await bounded(send(url, addresses[0], nonce, deadline), deadline)
      if (pending.has(nonce) || headers['x-wishrun-proof'] !== proof) throw failure('identity')
      if (path === streamPath) {
        if (!headers['content-type']?.startsWith('text/event-stream') || !data.startsWith('data: ') || !data.includes('\n\n')) throw failure('sse')
        return
      }
      return JSON.parse(data)
    } finally { pending.delete(nonce) }
  }

  async function probe(origin, signal, managed = false) {
    let identified = false, stage = 'timeout'
    try {
      origin = normalizeOrigin(origin)
      const result = await leg(origin, '/up', signal)
      if (!result.ok || result.pid !== up.pid || result.startedAt !== up.startedAt) throw failure('identity')
      identified = true
      if (managed) return { color: 'green' }
      stage = 'login'
      const state = await leg(origin, '/api/auth/state', signal)
      stage = 'sse'
      await leg(origin, streamPath, signal)
      if (!state.enabled || !protectedLogin(getAuth())) throw failure('auth')
      if (!origin.startsWith('https:')) throw failure('http')
      return { color: 'green' }
    } catch (err) {
      const reason = reasonOf(err, stage)
      const color = identified && !['unsafe', 'tls'].includes(reason) ? 'yellow' : 'red'
      return { color, reason: color === 'yellow' && reason !== 'auth' && reason !== 'http' ? stage : reason }
    }
  }

  // These single-use challenges can only return a liveness response, a boolean, or a synthetic heartbeat.
  // Do not attach to the real SSE broadcast or temporarily authorize normal requests to the candidate.
  function respond(req, res, json) {
    const nonce = req.headers['x-wishrun-probe']
    if (!nonce) return false
    const ticket = pending.get(nonce)
    const host = req.headers.host
    const policy = { allowedHosts: new Set([new URL('http://' + (ticket?.host || 'localhost')).hostname]) }
    if (!ticket || ticket.deadline.aborted || req.method !== 'GET' || req.url !== ticket.path ||
        host?.toLowerCase() !== ticket.host || !isAllowedHost(host, policy) ||
        (req.headers.origin && !isAllowedOrigin(req.headers.origin, host, policy)) || req.headers['sec-fetch-site'] === 'cross-site') {
      json(res, 403, { ok: false, code: 'HTTP_ORIGIN_FORBIDDEN' })
      return true
    }
    pending.delete(nonce)
    res.setHeader('x-wishrun-proof', ticket.proof)
    if (ticket.path === '/up') json(res, 200, up)
    else if (ticket.path === '/api/auth/state') json(res, 200, { ok: true, enabled: protectedLogin(getAuth()) })
    else {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' })
      res.write(heartbeatFrame({ instanceId: ticket.proof }))
      res.on('close', () => clearTimeout(timer))
      const timer = setTimeout(() => res.end(), timeout + 500).unref()
    }
    return true
  }
  return { probe, respond }
}
