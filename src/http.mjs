// Pure HTTP Origin/Host security guards, path containment, MIME table, and LAN address helpers (G19).
import { isIPv6 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { normalize, resolve, sep } from 'node:path'

export const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
})

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

function stripBrackets(host) {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function canonicalHostname(hostname) {
  const lower = String(hostname || '').trim().toLowerCase()
  if (!lower) return ''
  if (lower.startsWith('[') && lower.endsWith(']')) return lower
  if (lower.endsWith('..')) return ''
  return lower.endsWith('.') ? lower.slice(0, -1) : lower
}

function parseIpv4Octets(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return null
  const out = []
  for (let i = 1; i <= 4; i++) {
    const n = Number(m[i])
    if (!Number.isInteger(n) || n < 0 || n > 255 || String(n) !== m[i]) return null
    out.push(n)
  }
  return out
}

function isPrivateOrLinkLocalIpv4(ip) {
  const octets = parseIpv4Octets(ip)
  if (!octets) return false
  const [a, b] = octets
  return (
    a === 127 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) || // RFC 6598 CGNAT (Tailscale / ZeroTier)
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  )
}

function expandIpv6(ip6) {
  if (!isIPv6(ip6)) return null
  let work = ip6.toLowerCase()
  if (work.includes('.')) {
    const lastColon = work.lastIndexOf(':')
    const v4 = parseIpv4Octets(work.slice(lastColon + 1))
    if (!v4) return null
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = work.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null
  const raw = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right]
  if (raw.length !== 8) return null
  const parts = []
  for (const seg of raw) {
    if (!/^[0-9a-f]{1,4}$/.test(seg)) return null
    parts.push(parseInt(seg, 16))
  }
  return parts
}

function isLanIpv6(ip6) {
  const parts = expandIpv6(ip6)
  if (!parts) return false
  const isLoopback = parts.slice(0, 7).every(p => p === 0) && parts[7] === 1
  if (isLoopback) return true
  if ((parts[0] & 0xfe00) === 0xfc00) return true // fc00::/7 (ULA)
  if ((parts[0] & 0xffc0) === 0xfe80) return true // fe80::/10 (link-local)
  const isV4Mapped = parts.slice(0, 5).every(p => p === 0) && parts[5] === 0xffff
  if (isV4Mapped) {
    const v4 = `${parts[6] >> 8}.${parts[6] & 0xff}.${parts[7] >> 8}.${parts[7] & 0xff}`
    return isPrivateOrLinkLocalIpv4(v4)
  }
  return false
}

function parseHostHeader(rawHost, protocol = 'http:') {
  if (typeof rawHost !== 'string') return null
  const trimmed = rawHost.trim()
  if (!trimmed || /\s/.test(trimmed)) return null
  try {
    const u = new URL(`${protocol}//${trimmed}`)
    if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null
    const hostname = canonicalHostname(u.hostname)
    if (!hostname) return null
    const port = u.port || (protocol === 'https:' ? '443' : '80')
    return { hostname, port }
  } catch {
    return null
  }
}

function parseOriginHeader(rawOrigin) {
  if (typeof rawOrigin !== 'string') return null
  const trimmed = rawOrigin.trim()
  if (!trimmed || /\s/.test(trimmed)) return null
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null
    const hostname = canonicalHostname(u.hostname)
    if (!hostname) return null
    const port = u.port || (u.protocol === 'https:' ? '443' : '80')
    return { protocol: u.protocol, hostname, port }
  } catch {
    return null
  }
}

/** True when `origin` is an http(s) loopback origin (127.0.0.1, localhost, or [::1] on any port). */
export function isLoopbackOrigin(origin) {
  const parsed = parseOriginHeader(origin)
  return parsed !== null && LOOPBACK_HOSTS.has(parsed.hostname)
}

/** True when `host` header is empty or points at a loopback host. */
export function isLoopbackHost(host) {
  if (typeof host !== 'string' || !host.trim()) return true
  const parsed = parseHostHeader(host)
  return parsed !== null && LOOPBACK_HOSTS.has(parsed.hostname)
}

/** True when a bind host argument resolves to a local loopback interface (not 0.0.0.0 / :: / LAN IP). */
export function isLoopbackBindHost(host) {
  const bare = stripBrackets(String(host || '').trim().toLowerCase())
  if (!bare || bare === 'localhost' || bare === '::1') return true
  const v4 = parseIpv4Octets(bare)
  return v4 !== null && v4[0] === 127
}

/** True when `hostname` is loopback, RFC1918 IPv4, link-local IPv4, IPv6 ULA/link-local, `.local` mDNS, or a single-label LAN hostname. */
export function isLanHostname(hostname) {
  const h = canonicalHostname(hostname)
  if (!h) return false
  if (LOOPBACK_HOSTS.has(h)) return true
  if (h.startsWith('[') || h.includes(':')) {
    return isLanIpv6(stripBrackets(h))
  }
  if (h.includes('.')) {
    if (isPrivateOrLinkLocalIpv4(h)) return true
    if (/^[0-9.]+$/.test(h)) return false
    const labels = h.split('.')
    return labels.length >= 2 && labels[labels.length - 1] === 'local' && labels.every(l => DNS_LABEL_RE.test(l))
  }
  return !/^\d+$/.test(h) && DNS_LABEL_RE.test(h)
}

/** Parse comma-separated or array allowed hostnames into a normalized Set. */
export function parseAllowedHosts(input) {
  const out = new Set()
  const items = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(',')
      : []
  for (const raw of items) {
    const trimmed = String(raw || '').trim()
    if (!trimmed) continue
    const candidate = trimmed.includes(':') && !trimmed.startsWith('[') && isIPv6(trimmed)
      ? `[${trimmed}]`
      : trimmed
    const parsed = parseHostHeader(candidate)
    if (parsed) out.add(parsed.hostname)
  }
  return out
}

/** Max entries / chars accepted for the persisted `allowedHosts` setting (#71). */
export const MAX_ALLOWED_HOSTS = 32
export const MAX_ALLOWED_HOSTS_CHARS = 2000

function parseAllowedHostEntry(raw) {
  let s = String(raw || '').trim()
  // Tolerate a pasted origin (`https://ic.example.com/`), nothing more: no path, query, userinfo or wildcard.
  s = s.replace(/^https?:\/\//i, '').replace(/\/$/, '')
  if (!s || /[\s*/?#@\\%]/.test(s)) return null
  const bracketed = s.startsWith('[')
  if (!bracketed && s.includes(':') && isIPv6(s)) s = `[${s}]`
  const parsed = parseHostHeader(s)
  if (!parsed) return null
  const h = parsed.hostname
  if (h.startsWith('[')) return isIPv6(stripBrackets(h)) ? h : null
  // The WHATWG URL parser rewrites shorthand IPv4 (`1.2.3` → `1.2.0.3`); only accept a literal dotted quad.
  const rawHostPart = s.replace(/:\d+$/, '').toLowerCase().replace(/\.$/, '')
  if (/^[0-9.]+$/.test(rawHostPart)) return parseIpv4Octets(rawHostPart) && h === rawHostPart ? h : null
  const labels = h.split('.')
  if (labels.some(l => !DNS_LABEL_RE.test(l))) return null
  if (/^\d+$/.test(labels[labels.length - 1])) return null
  return h
}

/**
 * Strictly validate an allowed-hosts list (settings page input): comma / whitespace / newline separated,
 * each entry a hostname or IP with an optional port. Ports are accepted but dropped because the guard
 * matches the hostname on any port. Returns the canonical, deduplicated hostnames plus every rejected entry.
 */
export function normalizeAllowedHostsInput(input) {
  const items = Array.isArray(input) ? input : String(input ?? '').split(/[,，;；\s]+/)
  const hosts = []
  const invalid = []
  for (const raw of items) {
    const trimmed = String(raw ?? '').trim()
    if (!trimmed) continue
    const host = parseAllowedHostEntry(trimmed)
    if (host) {
      if (!hosts.includes(host)) hosts.push(host)
    } else {
      invalid.push(trimmed)
    }
  }
  return { hosts, invalid }
}

function toAllowedHostSet(allowedHosts) {
  if (allowedHosts instanceof Set) return allowedHosts
  return parseAllowedHosts(allowedHosts)
}

function isTrustedHostname(hostname, { allowLan = false, allowedHosts = new Set() } = {}) {
  if (LOOPBACK_HOSTS.has(hostname)) return true
  if (allowedHosts.has(hostname)) return true
  return Boolean(allowLan && isLanHostname(hostname))
}

/** Validate an HTTP `Host` header under loopback-only or LAN/allowlist policy. */
export function isAllowedHost(host, { allowLan = false, allowedHosts } = {}) {
  const allowedSet = toAllowedHostSet(allowedHosts)
  if (!allowLan && allowedSet.size === 0) return isLoopbackHost(host)
  if (typeof host !== 'string' || !host.trim()) return true
  const parsed = parseHostHeader(host)
  return parsed !== null && isTrustedHostname(parsed.hostname, { allowLan, allowedHosts: allowedSet })
}

/** Validate an HTTP `Origin` header against the request's `Host` header and policy. */
export function isAllowedOrigin(origin, host, { allowLan = false, allowedHosts } = {}) {
  const allowedSet = toAllowedHostSet(allowedHosts)
  if (!allowLan && allowedSet.size === 0) return isLoopbackOrigin(origin)
  const parsedOrigin = parseOriginHeader(origin)
  if (!parsedOrigin) return false
  if (!isTrustedHostname(parsedOrigin.hostname, { allowLan, allowedHosts: allowedSet })) return false
  // #71: an explicitly allowlisted origin (public domain in front of a reverse proxy) is trusted even when the
  // proxy rewrites Host to the upstream address (nginx's default `Host: $proxy_host` = 127.0.0.1:47100).
  // The Host header itself is still checked separately by isAllowedHost.
  if (allowedSet.has(parsedOrigin.hostname)) return true
  if (typeof host === 'string' && host.trim()) {
    const parsedHost = parseHostHeader(host, parsedOrigin.protocol)
    if (!parsedHost) return false
    if (parsedOrigin.hostname === parsedHost.hostname && parsedOrigin.port === parsedHost.port) return true
    return LOOPBACK_HOSTS.has(parsedOrigin.hostname) && LOOPBACK_HOSTS.has(parsedHost.hostname)
  }
  return true
}

/** Format an IPv4/IPv6/hostname for use inside a URL authority. */
export function formatHostForUrl(host) {
  const h = String(host || '127.0.0.1').trim()
  return h.includes(':') && !h.startsWith('[') ? `[${h}]` : h
}

/** List reachable LAN HTTP URLs for a bound address/port (used in startup logs when bound to a non-loopback host). */
export function listLanUrls({ address, port, interfaces = networkInterfaces() }) {
  const urls = []
  const seen = new Set()
  const push = host => {
    const formatted = formatHostForUrl(host)
    if (seen.has(formatted)) return
    seen.add(formatted)
    urls.push(`http://${formatted}:${port}`)
  }
  const addr = stripBrackets(String(address || '').trim())
  if (addr && addr !== '0.0.0.0' && addr !== '::') {
    push(addr)
    return urls
  }
  const all = Object.values(interfaces || {})
  for (const list of all) {
    for (const entry of list || []) {
      if (!entry || entry.internal || !entry.address) continue
      const isV4 = entry.family === 'IPv4' || entry.family === 4
      if (isV4) push(entry.address)
    }
  }
  if (urls.length === 0) {
    for (const list of all) {
      for (const entry of list || []) {
        if (!entry || entry.internal || !entry.address) continue
        const isV6 = entry.family === 'IPv6' || entry.family === 6
        if (isV6 && !entry.address.toLowerCase().startsWith('fe80:')) push(entry.address)
      }
    }
  }
  return urls
}

/** Resolve `rel` under `base`; null when it escapes `base`. */
export function safeJoin(base, rel) {
  const target = resolve(base, normalize('.' + sep + rel))
  return target === base || target.startsWith(base + sep) ? target : null
}
