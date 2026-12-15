// #72 Single-user login for the workbench HTTP server (zero dependencies: node:crypto only).
//
// Shape (modelled on Hermes Web UI's HERMES_DASHBOARD_BASIC_AUTH_USERNAME / _PASSWORD / _SECRET):
//   - the password is stored as `scrypt$<N>$<r>$<p>$<saltB64>$<hashB64>` (random 16-byte salt, params in the
//     string so they can be raised later without breaking old hashes); plaintext is never stored or logged;
//   - a session is a stateless signed cookie: base64url(JSON{u,exp}) + "." + base64url(HMAC-SHA256(payload, secret));
//     rotating settings.auth_secret ("登出所有会话") invalidates every cookie at once;
//   - failed logins are rate limited per `ip|username` (5 failures → 60 s lock, 1000-entry cap, oldest evicted);
//     a locked key is rejected before scrypt runs, so a flood cannot burn CPU;
//   - the config is read from the database on every request (one-row SELECT), so edits apply immediately.
//
// Off by default: with auth_enabled = 0 the gate lets every request through untouched.
import { createHash, createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'

export const AUTH_COOKIE_NAME = 'ic_session'
/** N = 2^15, r = 8, p = 1 → 32 MiB per hash (OWASP floor is 2^17 with r = 8; 2^15 keeps a login near 100 ms). */
export const SCRYPT_DEFAULTS = Object.freeze({ N: 32768, r: 8, p: 1, keylen: 64, saltBytes: 16 })
export const LOGIN_RATE_LIMIT = Object.freeze({ maxFails: 5, lockMs: 60 * 1000, maxEntries: 1000 })
/** Concurrent scrypt runs across all keys; beyond this a login is refused (429) instead of queued. */
export const MAX_CONCURRENT_LOGINS = 8
export const DEFAULT_SESSION_DAYS = 7
export const MIN_SESSION_DAYS = 1
export const MAX_SESSION_DAYS = 365
export const MIN_PASSWORD_LENGTH = 8
export const MAX_PASSWORD_LENGTH = 256
export const MAX_USERNAME_LENGTH = 64
export const INVALID_CREDENTIALS_MESSAGE = '用户名或密码错误'

/** Endpoints reachable without a session (exact method + decoded path). Everything else under /api needs one. */
export const PUBLIC_AUTH_ROUTES = Object.freeze([
  Object.freeze({ method: 'POST', path: '/api/login' }),
  Object.freeze({ method: 'POST', path: '/api/logout' }),
  Object.freeze({ method: 'GET', path: '/api/auth/state' }),
])

const DAY_MS = 24 * 60 * 60 * 1000
const SCRYPT_LIMITS = Object.freeze({ minLogN: 10, maxLogN: 20, maxR: 32, maxP: 16, minKeylen: 16, maxKeylen: 128 })

function authError(message, status, code) {
  return Object.assign(new Error(message), { status, code })
}

const b64url = buf => Buffer.from(buf).toString('base64url')

function scryptAsync(password, salt, keylen, { N, r, p }) {
  return new Promise((ok, fail) => {
    scryptCallback(password, salt, keylen, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 }, (err, key) => {
      if (err) fail(err)
      else ok(key)
    })
  })
}

/** Hash a password into the scrypt string described in the header comment (params, salt and hash, `$`-separated). */
export async function hashPassword(password, params = SCRYPT_DEFAULTS) {
  const { N, r, p, keylen, saltBytes } = { ...SCRYPT_DEFAULTS, ...params }
  const salt = randomBytes(saltBytes)
  const hash = await scryptAsync(String(password), salt, keylen, { N, r, p })
  return `scrypt$${N}$${r}$${p}$${b64url(salt)}$${b64url(hash)}`
}

/** Parse a stored hash; null when malformed or outside sane parameter bounds. */
export function parsePasswordHash(encoded) {
  const parts = String(encoded || '').split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null
  const [N, r, p] = parts.slice(1, 4).map(v => (/^\d+$/.test(v) ? Number(v) : NaN))
  const logN = Math.log2(N)
  if (!Number.isInteger(logN) || logN < SCRYPT_LIMITS.minLogN || logN > SCRYPT_LIMITS.maxLogN) return null
  if (!Number.isInteger(r) || r < 1 || r > SCRYPT_LIMITS.maxR) return null
  if (!Number.isInteger(p) || p < 1 || p > SCRYPT_LIMITS.maxP) return null
  const salt = Buffer.from(parts[4], 'base64url')
  const hash = Buffer.from(parts[5], 'base64url')
  if (salt.length < 8 || hash.length < SCRYPT_LIMITS.minKeylen || hash.length > SCRYPT_LIMITS.maxKeylen) return null
  return { N, r, p, salt, hash }
}

// Used when no (valid) hash is stored, so a login against an unconfigured account costs the same scrypt work.
const DUMMY_HASH = Object.freeze({
  N: SCRYPT_DEFAULTS.N,
  r: SCRYPT_DEFAULTS.r,
  p: SCRYPT_DEFAULTS.p,
  salt: randomBytes(SCRYPT_DEFAULTS.saltBytes),
  hash: randomBytes(SCRYPT_DEFAULTS.keylen),
})

/** Always runs one scrypt derivation, then compares with timingSafeEqual. */
export async function verifyPassword(password, encoded) {
  const parsed = parsePasswordHash(encoded)
  const target = parsed || DUMMY_HASH
  const derived = await scryptAsync(String(password ?? ''), target.salt, target.hash.length, target)
  const same = timingSafeEqual(derived, target.hash)
  return Boolean(parsed) && same
}

/** Constant-time string equality: both sides are SHA-256'd first so lengths never differ. */
export function constantTimeEqual(a, b) {
  const da = createHash('sha256').update(String(a ?? ''), 'utf8').digest()
  const db = createHash('sha256').update(String(b ?? ''), 'utf8').digest()
  return timingSafeEqual(da, db)
}

export function generateAuthSecret() {
  return b64url(randomBytes(32))
}

function hmac(payloadB64, secret) {
  return createHmac('sha256', String(secret)).update(payloadB64).digest()
}

/** Sign `{u, exp}` with the auth secret. */
export function signSessionToken({ u, exp }, secret) {
  if (!secret) throw new Error('signSessionToken: secret is required')
  const payloadB64 = b64url(JSON.stringify({ u: String(u), exp: Number(exp) }))
  return `${payloadB64}.${b64url(hmac(payloadB64, secret))}`
}

/** Returns `{u, exp}` when the signature matches and the token has not expired, else null. */
export function verifySessionToken(token, secret, now = Date.now()) {
  if (!secret || typeof token !== 'string' || token.length > 2048) return null
  const dot = token.indexOf('.')
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null
  const payloadB64 = token.slice(0, dot)
  const given = Buffer.from(token.slice(dot + 1), 'base64url')
  const expected = hmac(payloadB64, secret)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  let payload
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!payload || typeof payload.u !== 'string' || !Number.isFinite(payload.exp)) return null
  if (payload.exp <= now) return null
  return { u: payload.u, exp: payload.exp }
}

export function parseCookies(header) {
  const out = {}
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    if (!name || Object.prototype.hasOwnProperty.call(out, name)) continue
    out[name] = part.slice(eq + 1).trim()
  }
  return out
}

export function buildSessionCookie(token, { maxAgeSec, secure = false } = {}) {
  const attrs = [`${AUTH_COOKIE_NAME}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`]
  if (secure) attrs.push('Secure')
  return attrs.join('; ')
}

export function buildClearCookie({ secure = false } = {}) {
  const attrs = [`${AUTH_COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0']
  if (secure) attrs.push('Secure')
  return attrs.join('; ')
}

export function normalizeUsername(raw) {
  const v = String(raw ?? '').trim()
  if (!v) throw authError('用户名不能为空', 400, 'RPC_BAD_INPUT')
  if ([...v].length > MAX_USERNAME_LENGTH) throw authError(`用户名最多 ${MAX_USERNAME_LENGTH} 个字符`, 400, 'RPC_BAD_INPUT')
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(v)) throw authError('用户名不能含控制字符', 400, 'RPC_BAD_INPUT')
  return v
}

export function assertPasswordAcceptable(raw) {
  const v = String(raw ?? '')
  const n = [...v].length
  if (n < MIN_PASSWORD_LENGTH) throw authError(`密码至少 ${MIN_PASSWORD_LENGTH} 个字符`, 400, 'RPC_BAD_INPUT')
  if (n > MAX_PASSWORD_LENGTH) throw authError(`密码最多 ${MAX_PASSWORD_LENGTH} 个字符`, 400, 'RPC_BAD_INPUT')
  return v
}

export function normalizeSessionDays(raw) {
  const n = Number(raw)
  if (!Number.isInteger(n) || n < MIN_SESSION_DAYS || n > MAX_SESSION_DAYS) {
    throw authError(`会话有效期须为 ${MIN_SESSION_DAYS}–${MAX_SESSION_DAYS} 之间的整数天`, 400, 'RPC_BAD_INPUT')
  }
  return n
}

/**
 * Failed-login limiter keyed by `ip|username`. `begin` reserves an attempt (in-flight attempts count toward the
 * limit, so parallel requests cannot all slip past the check); `fail` / `succeed` settle it.
 */
export function createLoginLimiter({
  maxFails = LOGIN_RATE_LIMIT.maxFails,
  lockMs = LOGIN_RATE_LIMIT.lockMs,
  maxEntries = LOGIN_RATE_LIMIT.maxEntries,
  now = Date.now,
} = {}) {
  const entries = new Map() // key -> { fails, inflight, lockedUntil }

  const live = key => {
    const e = entries.get(key)
    if (e && e.lockedUntil && e.lockedUntil <= now()) {
      // Lock served: start over with a clean count (the entry keeps its insertion slot only if still in flight).
      if (e.inflight > 0) {
        e.fails = 0
        e.lockedUntil = 0
        return e
      }
      entries.delete(key)
      return null
    }
    return e || null
  }

  const ensure = key => {
    let e = live(key)
    if (e) return e
    while (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value
      entries.delete(oldest)
    }
    e = { fails: 0, inflight: 0, lockedUntil: 0 }
    entries.set(key, e)
    return e
  }

  return {
    /** `{locked:true, retryAfterMs}` when this key must be refused without running scrypt. */
    check(key) {
      const e = live(key)
      if (!e) return { locked: false, retryAfterMs: 0 }
      if (e.lockedUntil > now()) return { locked: true, retryAfterMs: e.lockedUntil - now() }
      if (e.fails + e.inflight >= maxFails) return { locked: true, retryAfterMs: lockMs }
      return { locked: false, retryAfterMs: 0 }
    },
    begin(key) {
      ensure(key).inflight += 1
    },
    fail(key) {
      const e = ensure(key)
      e.inflight = Math.max(0, e.inflight - 1)
      e.fails += 1
      if (e.fails >= maxFails && !(e.lockedUntil > now())) e.lockedUntil = now() + lockMs
      return { fails: e.fails, locked: e.lockedUntil > now() }
    },
    succeed(key) {
      entries.delete(key)
    },
    size: () => entries.size,
    has: key => entries.has(key),
  }
}

function firstHeader(v) {
  return String(Array.isArray(v) ? v[0] : (v ?? '')).split(',')[0].trim()
}

/**
 * Per-server auth gate + /api/login, /api/logout, /api/auth/* handlers.
 * @param {{ db: { getAuthConfig: Function, updateAuthConfig: Function }, trustProxy?: boolean, log?: object,
 *           now?: () => number, limiter?: object, maxConcurrentLogins?: number, verifyPasswordFn?: Function }} opts
 */
export function createAuthGate({
  db,
  trustProxy = false,
  log = null,
  now = Date.now,
  limiter = createLoginLimiter({ now }),
  maxConcurrentLogins = MAX_CONCURRENT_LOGINS,
  verifyPasswordFn = verifyPassword, // injectable so tests can count scrypt runs
  onSessionsRevoked = null,
} = {}) {
  if (!db || typeof db.getAuthConfig !== 'function' || typeof db.updateAuthConfig !== 'function') {
    throw new Error('createAuthGate: db with getAuthConfig/updateAuthConfig is required')
  }
  let loginsInFlight = 0

  const notifyRevoked = () => {
    try { onSessionsRevoked?.() } catch {}
  }

  const readConfig = () => db.getAuthConfig()

  const isSecure = req => Boolean(req.socket?.encrypted)
    || (trustProxy && firstHeader(req.headers['x-forwarded-proto']).toLowerCase() === 'https')

  const clientIp = req => (trustProxy && lastForwardedHop(req.headers['x-forwarded-for']))
    || String(req.socket?.remoteAddress || '')

  const ensureSecret = cfg => {
    if (cfg.secret) return cfg.secret
    return db.updateAuthConfig({ secret: generateAuthSecret() }).secret
  }

  /** Session carried by the request, or null. Never throws on bad cookies. */
  const sessionOf = (req, cfg) => {
    if (!cfg.enabled || !cfg.secret || !cfg.username) return null
    const token = parseCookies(req.headers.cookie)[AUTH_COOKIE_NAME]
    if (!token) return null
    const payload = verifySessionToken(token, cfg.secret, now())
    if (!payload || !constantTimeEqual(payload.u, cfg.username)) return null
    return { username: cfg.username, expiresAt: payload.exp }
  }

  const issueCookie = (req, cfg) => {
    const secret = ensureSecret(cfg)
    const days = cfg.sessionDays || DEFAULT_SESSION_DAYS
    const expiresAt = now() + days * DAY_MS
    const token = signSessionToken({ u: cfg.username, exp: expiresAt }, secret)
    return { cookie: buildSessionCookie(token, { maxAgeSec: days * 86400, secure: isSecure(req) }), expiresAt }
  }

  const publicState = (cfg, session) => {
    const visible = !cfg.enabled || Boolean(session)
    return {
      enabled: cfg.enabled,
      authenticated: Boolean(session),
      username: visible ? cfg.username : '',
      expiresAt: session ? session.expiresAt : null,
      sessionDays: cfg.sessionDays || DEFAULT_SESSION_DAYS,
      hasPassword: visible ? Boolean(parsePasswordHash(cfg.passwordHash)) : false,
    }
  }

  /** Rate-limited password check shared by login and credential changes. Throws 429/401 on refusal. */
  const checkCredentials = async (req, cfg, username, password) => {
    const key = `${clientIp(req)}|${String(username).slice(0, 128)}`
    const lock = limiter.check(key)
    if (lock.locked) {
      throw Object.assign(new Error(`登录失败次数过多，请 ${Math.ceil(lock.retryAfterMs / 1000)} 秒后再试`), {
        status: 429,
        code: 'AUTH_RATE_LIMITED',
        retryAfterSec: Math.max(1, Math.ceil(lock.retryAfterMs / 1000)),
      })
    }
    if (loginsInFlight >= maxConcurrentLogins) {
      throw Object.assign(new Error('登录请求过多，请稍后再试'), { status: 429, code: 'AUTH_RATE_LIMITED', retryAfterSec: 1 })
    }
    limiter.begin(key)
    loginsInFlight += 1
    let ok = false
    try {
      const pw = String(password ?? '')
      const userOk = Boolean(cfg.username) && constantTimeEqual(username, cfg.username)
      // Over-long input is refused without scrypt (its length is already known to the sender).
      const passOk = [...pw].length <= MAX_PASSWORD_LENGTH ? await verifyPasswordFn(pw, cfg.passwordHash) : false
      ok = userOk && passOk
    } finally {
      loginsInFlight -= 1
      if (ok) limiter.succeed(key)
      else {
        const st = limiter.fail(key)
        // Never log the username or password: a password typed into the username box would land in the log.
        log?.warn?.('[auth] login failed', { ip: clientIp(req), fails: st.fails, locked: st.locked })
      }
    }
    if (!ok) throw Object.assign(new Error(INVALID_CREDENTIALS_MESSAGE), { status: 401, code: 'AUTH_INVALID_CREDENTIALS' })
  }

  const sendAuthError = (sendJson, res, err) => {
    const status = err?.status || 500
    if (err?.retryAfterSec) res.setHeader('retry-after', String(err.retryAfterSec))
    const body = { ok: false, error: String(err?.message || err), code: typeof err?.code === 'string' && err.code ? err.code : 'RPC_INTERNAL_ERROR' }
    if (err?.retryAfterSec) body.retryAfterSec = err.retryAfterSec
    return sendJson(res, status, body)
  }

  const isPublicRoute = (method, path) => PUBLIC_AUTH_ROUTES.some(r => r.method === method && r.path === path)

  return {
    readConfig,
    isPublicRoute,
    /**
     * The gate. Returns `{ allowed, cfg, session }`. Disabled → always allowed (cookie not even parsed).
     * Enabled → allowed only for PUBLIC_AUTH_ROUTES or a valid, unexpired, correctly signed cookie.
     */
    check(req, path) {
      const cfg = readConfig()
      if (!cfg.enabled) return { allowed: true, cfg, session: null }
      const session = sessionOf(req, cfg)
      return { allowed: Boolean(session) || isPublicRoute(req.method, path), cfg, session }
    },
    /** Handles the auth endpoints; returns true when the request was answered. */
    async handle(req, res, path, { cfg, session }, { readJsonBody, sendJson }) {
      const method = req.method
      if (method === 'GET' && path === '/api/auth/state') {
        return sendJson(res, 200, { ok: true, ...publicState(cfg, session) }), true
      }
      if (method === 'POST' && path === '/api/logout') {
        if (cfg.enabled) res.setHeader('set-cookie', buildClearCookie({ secure: isSecure(req) }))
        return sendJson(res, 200, { ok: true }), true
      }
      if (method === 'POST' && path === '/api/login') {
        try {
          if (!cfg.enabled) throw authError('登录未开启', 400, 'RPC_BAD_INPUT')
          const body = await readJsonBody(req)
          const username = typeof body?.username === 'string' ? body.username.trim() : ''
          const password = typeof body?.password === 'string' ? body.password : ''
          await checkCredentials(req, cfg, username, password)
          const fresh = readConfig()
          if (!fresh.enabled || !constantTimeEqual(username, fresh.username) || fresh.passwordHash !== cfg.passwordHash) {
            throw authError(INVALID_CREDENTIALS_MESSAGE, 401, 'AUTH_INVALID_CREDENTIALS')
          }
          const issued = issueCookie(req, fresh)
          res.setHeader('set-cookie', issued.cookie)
          log?.info?.('[auth] login ok', { ip: clientIp(req) })
          return sendJson(res, 200, { ok: true, expiresAt: issued.expiresAt }), true
        } catch (err) {
          return sendAuthError(sendJson, res, err), true
        }
      }
      if (method === 'POST' && path === '/api/auth/logout-all') {
        if (!cfg.enabled) return sendAuthError(sendJson, res, authError('登录未开启', 400, 'RPC_BAD_INPUT')), true
        db.updateAuthConfig({ secret: generateAuthSecret() })
        notifyRevoked()
        res.setHeader('set-cookie', buildClearCookie({ secure: isSecure(req) }))
        log?.info?.('[auth] all sessions revoked (secret rotated)', { ip: clientIp(req) })
        return sendJson(res, 200, { ok: true, ...publicState(readConfig(), null) }), true
      }
      if (method === 'POST' && path === '/api/auth/settings') {
        try {
          const body = await readJsonBody(req)
          const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
          const patch = {}
          const changed = []
          if (input.username !== undefined) {
            const u = normalizeUsername(input.username)
            if (u !== cfg.username) { patch.username = u; changed.push('username') }
          }
          let newPassword = null
          if (input.newPassword !== undefined && input.newPassword !== '') {
            newPassword = assertPasswordAcceptable(input.newPassword)
            changed.push('password')
          }
          if (input.sessionDays !== undefined) {
            const d = normalizeSessionDays(input.sessionDays)
            if (d !== cfg.sessionDays) { patch.sessionDays = d; changed.push('sessionDays') }
          }
          if (input.enabled !== undefined && Boolean(input.enabled) !== cfg.enabled) {
            patch.enabled = Boolean(input.enabled)
            changed.push('enabled')
          }
          const credentialChange = changed.some(k => k === 'username' || k === 'password' || k === 'enabled')
          // While login is on, changing who can log in needs the current password (a stolen cookie alone is not enough).
          if (cfg.enabled && credentialChange) {
            await checkCredentials(req, cfg, cfg.username, typeof input.currentPassword === 'string' ? input.currentPassword : '')
          }
          if (newPassword !== null) patch.passwordHash = await hashPassword(newPassword)
          const fresh = readConfig()
          const sameUser = (!fresh.username && !cfg.username)
            || (Boolean(fresh.username && cfg.username) && constantTimeEqual(fresh.username, cfg.username))
          if (
            fresh.enabled !== cfg.enabled
            || !sameUser
            || fresh.passwordHash !== cfg.passwordHash
            || fresh.secret !== cfg.secret
          ) {
            throw authError('登录凭据已在其他会话中变更，请刷新后重试', 401, 'AUTH_INVALID_CREDENTIALS')
          }
          const finalEnabled = patch.enabled ?? cfg.enabled
          const finalUser = patch.username ?? cfg.username
          const finalHash = patch.passwordHash ?? cfg.passwordHash
          if (finalEnabled && (!finalUser || !parsePasswordHash(finalHash))) {
            throw authError('开启登录前先设置用户名和密码', 400, 'RPC_BAD_INPUT')
          }
          // Any credential change rotates the secret: every other browser must log in again.
          if (credentialChange) patch.secret = generateAuthSecret()
          const next = changed.length ? db.updateAuthConfig(patch) : cfg
          let nextSession = null
          if (next.enabled && (credentialChange || changed.includes('sessionDays') || session)) {
            // Keep the browser that made the change logged in (fresh cookie under the new secret / new expiry).
            const issued = issueCookie(req, next)
            res.setHeader('set-cookie', issued.cookie)
            nextSession = { username: next.username, expiresAt: issued.expiresAt }
          } else if (!next.enabled && changed.includes('enabled')) {
            res.setHeader('set-cookie', buildClearCookie({ secure: isSecure(req) }))
          }
          if (credentialChange && next.enabled) {
            // Tear down existing SSE streams after the fresh Set-Cookie response finishes or immediately if aborted early.
            let revoked = false
            const revokeOnce = () => {
              if (revoked) return
              revoked = true
              setImmediate(notifyRevoked)
            }
            if (res.destroyed || res.writableFinished || typeof res.once !== 'function') {
              revokeOnce()
            } else {
              res.once('finish', revokeOnce)
              res.once('close', revokeOnce)
            }
          }
          if (changed.length) log?.info?.('[auth] settings changed', { changed, ip: clientIp(req) })
          return sendJson(res, 200, { ok: true, changed, ...publicState(next, nextSession) }), true
        } catch (err) {
          return sendAuthError(sendJson, res, err), true
        }
      }
      return false
    },
  }
}

/** CLI helper (`main.mjs --set-password`): hash + store, rotate the secret. Never prints the password. */
export async function setPasswordInDb(db, { password, username, enable = false } = {}) {
  const cur = db.getAuthConfig()
  const user = normalizeUsername(username ?? (cur.username || 'admin'))
  const passwordHash = await hashPassword(assertPasswordAcceptable(password))
  const next = db.updateAuthConfig({
    username: user,
    passwordHash,
    secret: generateAuthSecret(),
    ...(enable ? { enabled: true } : {}),
  })
  return { username: next.username, enabled: next.enabled, params: parsePasswordHash(next.passwordHash) }
}

/**
 * #73: the address the trusted proxy itself appended (right-most X-Forwarded-For entry). The left-most entry is
 * whatever the client sent (nginx `proxy_add_x_forwarded_for` keeps it), so keying the login limiter on it let one
 * client reset its lock on every request. Behind a chain of proxies this is the last hop's peer, never a spoofed value.
 */
function lastForwardedHop(v) {
  const parts = (Array.isArray(v) ? v.join(',') : String(v ?? '')).split(',').map(s => s.trim()).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : ''
}
