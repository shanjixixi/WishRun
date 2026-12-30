import { Resolver } from 'node:dns/promises'
import { randomUUID } from 'node:crypto'
import { failure } from './common.mjs'

const id = value => {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) throw failure('invalid')
  return value
}
const domain = value => String(value || '').toLowerCase().replace(/\.$/, '')
const labels = name => name.length <= 253 && name.split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))
export function validPrefix(prefix) {
  if (!prefix || !labels(prefix)) throw failure('invalid')
}
function fullName(prefix, zone) {
  const name = String(prefix || '').trim().toLowerCase() + '.' + zone
  if (!prefix || !labels(name)) throw failure('invalid')
  return name
}
export async function nameservers(input, lookup = name => new Resolver({ timeout: 2500, tries: 2 }).resolveNs(name)) {
  const name = domain(input)
  if (!labels(name) || !name.includes('.') || /^\d+$/.test(name.split('.').at(-1))) throw failure('invalid')
  try {
    return [...new Set((await lookup(name)).map(domain))].sort()
  } catch { throw failure('ns') }
}

// The API root can only be injected by the composition root, never by an HTTP request.
export function cloudflare(token, { base = 'https://api.cloudflare.com/client/v4', lookupNs } = {}) {
  if (!token || !/^[\x21-\x7e]{1,512}$/.test(token)) throw failure('token')
  async function call(path, stage, { method = 'GET', body, signal } = {}) {
    const timeout = AbortSignal.timeout(15_000)
    let res, data
    try {
      res = await fetch(base + path, {
        method, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      data = await res.json()
    } catch { throw failure('upstream', 502) }
    if (res.status === 429) throw failure('limited', 429)
    if (res.status === 401) throw failure('token')
    if (res.status >= 500) throw failure('upstream', 502)
    if (!res.ok || !data?.success) throw failure(res.status === 409 ? 'conflict' : stage)
    return data
  }
  async function zones(signal) {
    if ((await call('/user/tokens/verify', 'token', { signal })).result?.status !== 'active') throw failure('token')
    const list = []
    for (let page = 1; ; page++) {
      const data = await call('/zones?per_page=50&page=' + page, 'zones', { signal })
      for (const z of data.result) {
        list.push({ id: id(z.id), name: domain(z.name), active: z.status === 'active' && z.type === 'full' && !!z.account?.id })
      }
      if (page >= (data.result_info?.total_pages || 1)) break
      if (page >= 200) throw failure('zones')
    }
    if (!list.length) throw failure('zones')
    return list
  }
  async function inspect(zoneId, signal) {
    const { result: z } = await call('/zones/' + id(zoneId), 'zones', { signal })
    if (z?.id !== zoneId || !z.account?.id || !labels(domain(z.name))) throw failure('zone')
    const name = domain(z.name)
    const assigned = (z.vanity_name_servers?.length ? z.vanity_name_servers : z.name_servers || []).map(domain).sort()
    const actual = await nameservers(name, lookupNs)
    return {
      name, zoneId, account: id(z.account.id), actual, assigned, active: z.type === 'full' && z.status === 'active',
      delegated: assigned.length > 0 && assigned.join() === actual.join(),
    }
  }

  // Record IDs as soon as they exist. A failed request never grants ownership of an arbitrary same-name record.
  async function stage({ zoneId, prefix, port, resources, save, signal, expectedAccount }) {
    const zone = await inspect(zoneId, signal)
    if (!zone.active) throw failure('zone')
    if (!zone.delegated) throw failure('ns')
    const host = fullName(prefix, zone.name)
    const account = zone.account
    if (expectedAccount && expectedAccount !== account) throw failure('conflict')
    const owned = Object.hasOwn(resources, account) ? resources[account] : null
    const tunnels = '/accounts/' + account + '/cfd_tunnel'
    const dns = key => '/zones/' + id(key) + '/dns_records'
    const request = async (path, scope, method, body, abort = signal) =>
      (await call(path, scope, { method, body, signal: abort })).result
    const resource = { ...owned, name: owned?.name || 'infinite-code-' + randomUUID() }
    const previous = resource.record
    if (resource.pending && resource.pending.host !== host) {
      const stale = resource.pending
      const found = await request(dns(stale.zoneId) + '?name=' + encodeURIComponent(stale.host), 'dns')
      if (found.length) throw failure('cleanup')
    }
    const records = await request(dns(zoneId) + '?name=' + encodeURIComponent(host), 'dns')
    const marker = resource.name
    const current = records.find(r => domain(r.name) === host)
    if (records.length && (records.length !== 1 || current?.type !== 'CNAME' || current.comment !== marker ||
        (current.id !== previous?.id && current.name !== resource.pending?.host))) throw failure('conflict', 409)

    if (!resource.tunnelId) {
      const matches = await request(tunnels + '?is_deleted=false&name=' + marker, 'tunnel')
      if (matches.length && (!owned?.creating || matches.length !== 1 || matches[0].name !== marker)) throw failure('conflict')
      save(account, { ...resource, creating: true })
      const created = matches[0] || await request(tunnels, 'tunnel', 'POST', { name: marker, config_src: 'cloudflare' })
      resource.tunnelId = id(created.id)
      resource.creating = false
      save(account, resource)
    }
    const url = tunnels + '/' + id(resource.tunnelId)
    const detail = await request(url, 'tunnel')
    if (detail.name !== marker || detail.deleted_at || detail.config_src === 'local') throw failure('conflict')
    const configPath = url + '/configurations'
    const target = resource.tunnelId + '.cfargotunnel.com'
    if (current && domain(current.content) !== target) throw failure('conflict')
    const service = 'http://127.0.0.1:' + port
    const config = names => ({ ingress: [...names.map(hostname => ({ hostname, service })), { service: 'http_status:404' }] })
    const prior = previous ? [previous.host] : []
    const both = [...new Set([host, ...prior])]
    // Read back before a replacement or compensation. Never overwrite another operator's rules.
    const load = async abort => (await request(configPath, 'tunnel', 'GET', undefined, abort)).config
    const same = (live, want) => {
      const rules = live?.ingress
      return Array.isArray(rules) && rules.length === want.ingress.length &&
        !Object.keys(live.originRequest || {}).length && !live['warp-routing']?.enabled &&
        rules.every((rule, i) => rule.hostname === want.ingress[i].hostname && rule.service === want.ingress[i].service &&
          !rule.path && !Object.keys(rule.originRequest || {}).length)
    }
    let last = owned?.tunnelId && (previous || resource.pending || owned.configured) ? await load(signal) : null
    const original = last
    if (last) {
      const known = [previous, resource.pending].filter(Boolean)
      const hosts = last.ingress?.slice(0, -1) || []
      if (hosts.length > known.length || !hosts.every(rule => known.some(r => r.host === rule.hostname &&
        [previous?.port, resource.pending?.port].some(p => rule.service === 'http://127.0.0.1:' + p))) ||
        last.ingress?.at(-1)?.service !== 'http_status:404' || last.ingress.at(-1).hostname ||
        last.ingress.some(r => r.path || Object.keys(r.originRequest || {}).length) ||
        Object.keys(last.originRequest || {}).length || last['warp-routing']?.enabled) throw failure('conflict')
    }
    async function put(next, abort) {
      if (same(last, next)) return
      if (last && !same(await load(abort), last)) throw failure('conflict')
      await request(configPath, 'tunnel', 'PUT', { config: next }, abort)
      last = next
    }
    const remove = async record => {
      const path = dns(record.zoneId) + '/' + id(record.id)
      const live = await request(path, 'dns', 'GET', undefined, null)
      if (live.comment !== marker || domain(live.name) !== record.host || live.type !== 'CNAME' ||
          domain(live.content) !== target || !live.proxied) throw failure('cleanup')
      await request(path, 'dns', 'DELETE', undefined, null)
    }
    const record = { host, zoneId, prefix, port, id: current?.id }
    let configured = false
    let created = Boolean(current && current.id !== previous?.id && resource.pending?.host === host)
    const rollback = async () => {
      if (created) await remove(record)
      if (configured) await put(original || config(prior), null)
      // A lost POST response may have created the CNAME. Keep the marker until a retry can reconcile it.
      if (record.id || !configured) save(account, { ...resource, pending: null })
    }
    try {
      save(account, { ...resource, pending: record })
      await put(config(both))
      resource.configured = true
      configured = true
      const body = { type: 'CNAME', name: host, content: target, proxied: true, comment: marker }
      if (!current) {
        record.id = id((await request(dns(zoneId), 'dns', 'POST', body)).id)
        created = true
      } else if (!current.proxied) {
        await request(dns(zoneId) + '/' + id(current.id), 'dns', 'PATCH', body)
      }
      save(account, { ...resource, pending: record })
      const secret = await request(url + '/token', 'tunnel')
      if (typeof secret !== 'string' || !secret) throw failure('tunnel')
      return {
        account, origin: 'https://' + host, secret, rollback,
        async commit() {
          if (previous && previous.host !== host) {
            await put(config([host]))
            await remove(previous)
          }
          save(account, { ...resource, record, pending: null })
        },
      }
    } catch (err) {
      try { await rollback() } catch { throw failure('cleanup') }
      throw err
    }
  }

  return { zones, inspect, stage }
}
