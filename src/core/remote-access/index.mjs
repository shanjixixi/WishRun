import { randomUUID } from 'node:crypto'
import { isLoopbackHost, isLoopbackOrigin, parseAllowedHosts } from '../../http.mjs'
import { failure, protectedLogin, reasonOf, reasons } from './common.mjs'
import { endpointProbes, normalizeOrigin } from './external-endpoints.mjs'
import { goPage, lanListeners } from './lan.mjs'
import { nameservers } from './cloudflare-api.mjs'
import { tunnelManager } from './tunnel-manager.mjs'

export const loopbackPeer = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
export const requestHost = req => [...parseAllowedHosts([req.headers.host])][0]

export function resolveBoardOrigin(config, entries, fallback) {
  if (config.mode === 'manual') return { origin: config.manual, fallback: false }
  const entry = config.mode === 'selected' ? entries.find(row => row.id === config.selected) : entries[0]
  return { origin: entry?.origin || entries[0]?.origin || fallback, fallback: !entry }
}

export function createRemoteAccess({ core, dataDir, up, handler, policy, broadcast, access, options = {} }) {
  const { db } = core
  const sql = db.db
  const address = core.orchestrator.notificationAddress
  const getAuth = () => db.getAuthConfig()
  const lifetime = new AbortController()
  const { signal } = lifetime
  const probes = endpointProbes({ ...options.network, up, getAuth })
  const lan = lanListeners(handler, options.interfaces)
  const local = req => loopbackPeer(req) && !!req.headers.host && isLoopbackHost(req.headers.host) &&
    (!req.headers.origin || isLoopbackOrigin(req.headers.origin))
  const checks = new Map()
  let stopRevision = 0
  function disconnect() {
    stopRevision++
    return tunnel.disconnect()
  }
  let base, fallback, config, stored = false, timer, authTimer, changing = false, probing = false
  const entries = () => {
    const t = tunnel.current()
    return [
      ...(t.origin ? [{ id: 'cloudflare', origin: t.origin }] : []),
      ...config.external.filter(e => e.color === 'green'),
    ]
  }
  function publish() {
    const live = entries()
    policy(live, lan.status().added)
    if (stored) {
      const effective = resolveBoardOrigin(config, live, fallback).origin
      try {
        db.withTransaction('remote_access', () => {
          sql.prepare('INSERT OR REPLACE INTO remote_access (id, config) VALUES (1, ?)').run(JSON.stringify(config))
          address.write(effective)
        })
        address.committed(effective)
      } catch (err) {
        // In particular, never keep emitting a dead automatic address after a failed write.
        address.committed(fallback)
        throw err
      }
    }
    if (signal.aborted) return
    // Local-only kernels need no polling, outbound DNS requests or periodic database work.
    const watchNetwork = config.lan || config.external.length > 0
    const watchLogin = live.length > 0 || !['disconnected', 'error'].includes(tunnel.current().phase)
    if (watchNetwork && !timer) timer = setInterval(() => recheck().catch(() => {}), 60_000).unref()
    if (!watchNetwork && timer) { clearInterval(timer); timer = null }
    if (watchLogin && !authTimer) authTimer = setInterval(() => Promise.resolve().then(revokeUnsafe).catch(() => {}), 1000).unref()
    if (!watchLogin && authTimer) { clearInterval(authTimer); authTimer = null }
    broadcast({ type: 'core.remote.updated' })
  }
  function update(patch) {
    const previous = config, wasStored = stored
    config = { ...config, ...patch }
    stored = true
    try { publish() } catch (err) {
      config = previous
      stored = wasStored
      policy(entries(), lan.status().added)
      throw err
    }
  }
  const tunnel = tunnelManager({
    ...options, dataDir, getAuth, read: () => config, update,
    probe: probes.probe, changed: publish,
    listenPort: () => ['127.0.0.1', '0.0.0.0', '::'].includes(base.address) && base.port,
  })

  function status() {
    if (!stored) {
      config.manual = address.read()
      config.mode = config.manual ? 'manual' : 'follow'
    }
    return {
      access: access(), revision: config.revision, mode: config.mode, selected: config.selected, manual: config.manual,
      board: resolveBoardOrigin(config, entries(), fallback),
      lan: { enabled: config.lan, ...lan.status() }, preference: config.preference, port: base.port,
      tunnel: tunnel.status(), external: config.external, entries: entries(), protected: protectedLogin(getAuth()),
    }
  }
  async function check(origin) {
    const old = config.external.find(e => e.origin === origin)
    if (checks.has(origin) || checks.size >= 4) throw failure('busy', 409)
    const controller = new AbortController()
    checks.set(origin, controller)
    try {
      const result = await probes.probe(origin, AbortSignal.any([signal, controller.signal]))
      signal.throwIfAborted()
      controller.signal.throwIfAborted()
      if (!old && result.color === 'red') return { origin, ...result }
      const row = { id: old?.id || randomUUID(), origin, ...result, checkedAt: Date.now() }
      const external = old ? config.external.map(e => e.id === old.id ? row : e) : [...config.external, row]
      update({ external })
      return row
    } finally { checks.delete(origin) }
  }
  async function recheck() {
    if (probing || signal.aborted) return
    probing = true
    try {
      if (config.lan && !changing) {
        const before = lan.status()
        const next = await lan.sync(base, true)
        if (signal.aborted) return
        if (next.urls.join() !== before.urls.join() || next.errors.join() !== before.errors.join()) publish()
      }
      for (const row of [...config.external]) {
        if (signal.aborted) return
        if (config.external.includes(row) && !checks.has(row.origin)) await check(row.origin)
      }
    } finally { probing = false }
  }

  function revokeUnsafe() {
    if (signal.aborted || !entries().length && ['disconnected', 'error'].includes(tunnel.current().phase)) return
    if (!protectedLogin(getAuth())) {
      const stopping = disconnect()
      if (config.external.some(e => e.color === 'green')) {
        update({ external: config.external.map(e => e.color === 'green' ? { ...e, color: 'yellow', reason: 'auth' } : e) })
      }
      return stopping
    }
  }
  async function start(bound) {
    base = bound
    fallback = 'http://127.0.0.1:' + base.port
    sql.exec('CREATE TABLE IF NOT EXISTS remote_access (id INTEGER PRIMARY KEY CHECK (id=1), config TEXT NOT NULL)')
    const row = sql.prepare('SELECT config FROM remote_access WHERE id=1').get()
    stored = !!row
    config = {
      revision: 0, mode: address.read() ? 'manual' : 'follow', selected: '', manual: address.read(),
      lan: false, preference: 'lan_first', resources: {}, external: [], ...(row && JSON.parse(row.config)), stopped: true,
    }
    config.external = config.external.map(e => ({ ...e, color: 'checking', reason: '' }))
    await lan.sync(base, config.lan)
    publish()
    if (config.external.length) void recheck().catch(() => {})
  }

  async function preferences(body) {
    if (body.revision !== config.revision) throw failure('stale', 409)
    const patch = { revision: config.revision + 1 }
    if ('preference' in body) {
      if (!['lan_first', 'always_public'].includes(body.preference)) throw failure('invalid')
      patch.preference = body.preference
    }
    if ('mode' in body) {
      if (!['manual', 'selected', 'follow'].includes(body.mode)) throw failure('invalid')
      patch.mode = body.mode
      patch.selected = ''
      if (body.mode === 'manual') patch.manual = normalizeOrigin(body.manual, false)
      if (body.mode === 'selected') {
        if (!entries().some(e => e.id === body.selected)) throw failure('invalid')
        patch.selected = body.selected
      }
    }
    if ('lan' in body) {
      if (typeof body.lan !== 'boolean') throw failure('invalid')
      const { urls } = await lan.sync(base, body.lan)
      if (body.lan && !urls.length) throw failure('lan')
      patch.lan = body.lan
    }
    signal.throwIfAborted()
    try { update(patch) } catch (err) {
      if ('lan' in patch) await lan.sync(base, config.lan)
      throw err
    }
  }
  async function action(name, body, req, auth) {
    const cf = ['validate', 'zones', 'inspect', 'connect', 'disconnect', 'reconnect'].includes(name)
    if (cf && (!auth.session || !protectedLogin(getAuth()))) throw failure('auth', 403)
    if (!auth.session && !local(req)) throw failure('auth', 403)
    if (name === 'validate' && !(local(req) || req.socket.encrypted || (trusted(req) && req.headers['x-forwarded-proto'] === 'https'))) {
      throw failure('secure', 403)
    }
    signal.throwIfAborted()
    if (!stored) status()
    const cancellingCheck = name === 'remove' && config.external.some(e => e.id === body.id && checks.has(e.origin))
    if (changing && name !== 'disconnect' && !cancellingCheck) throw failure('busy', 409)
    if (name === 'remove') {
      const row = config.external.find(e => e.id === body.id)
      if (!row) throw failure('invalid')
      checks.get(row.origin)?.abort()
      const patch = { external: config.external.filter(e => e.id !== row.id) }
      if (config.selected === row.id) Object.assign(patch, { mode: 'follow', selected: '', revision: config.revision + 1 })
      update(patch)
      return
    }
    if (name === 'disconnect') return disconnect()
    changing = true
    try {
      switch (name) {
        case 'ns': return { servers: await nameservers(body.domain, options.apiOptions?.lookupNs) }
        case 'validate':
          if (typeof body.token !== 'string' || !body.token.trim()) throw failure('token')
          return { zones: await tunnel.validate(body.token.trim(), signal) }
        case 'zones': return { zones: await tunnel.validate('', signal) }
        case 'inspect': return { zone: await tunnel.inspect(body.zoneId, signal) }
        case 'connect': case 'reconnect': {
          const selection = name === 'connect' ? { zoneId: body.zoneId, prefix: body.prefix } : config.selection
          const previousStop = stopRevision
          const old = tunnel.current()
          if (old.phase === 'connected' && name === 'reconnect') await tunnel.disconnect()
          signal.throwIfAborted()
          if (stopRevision !== previousStop) throw failure('stale', 409)
          await tunnel.connect(selection)
          return
        }
        case 'detect': return { result: await check(normalizeOrigin(body.origin)) }
        case 'preferences': return await preferences(body)
        default: throw failure('invalid')
      }
    } finally { changing = false }
  }
  function trusted(req) {
    return loopbackPeer(req) && entries().some(e => new URL(e.origin).hostname === requestHost(req))
  }
  return {
    start, trusted, revokeUnsafe, respond: probes.respond,
    disconnect,
    async handle(req, res, path, auth, readJsonBody, json) {
      try {
        if (req.method === 'GET' && path === '/api/remote-access') return json(res, 200, { ok: true, ...status() })
        if (req.method !== 'POST' || !/^application\/json\b/i.test(req.headers['content-type'] || '')) throw failure('invalid')
        let input
        try { input = await readJsonBody(req) } catch { throw failure('invalid') }
        if (!input || Array.isArray(input) || typeof input !== 'object') throw failure('invalid')
        const fresh = auth()
        if (!fresh.allowed) throw failure('auth', 403)
        const more = await action(path.slice('/api/remote-access/'.length), input, req, fresh)
        return json(res, 200, { ok: true, ...status(), ...more })
      } catch (err) {
        const reason = reasonOf(err)
        return json(res, err.status || 400, { ok: false, code: failure(reason).code, reason, error: reasons[reason] })
      }
    },
    go(req, res, loggedIn, shell, json) {
      const entry = entries().find(e => new URL(e.origin).host === req.headers.host?.toLowerCase())
      if (!entry || req.url !== '/go') return json(res, 403, { ok: false, code: 'HTTP_ORIGIN_FORBIDDEN' })
      if (!loggedIn) return shell()
      return goPage(res, entry.origin, lan.status().urls[0], config.preference, /^en/i.test(req.headers['accept-language']))
    },
    async close() {
      clearInterval(timer)
      clearInterval(authTimer)
      lifetime.abort()
      await Promise.all([config && tunnel.disconnect(), lan.close()])
    },
  }
}
