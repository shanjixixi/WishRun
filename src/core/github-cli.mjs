// #60 GitHub repository list through the local `gh` CLI login (no OAuth server, no callback endpoint).
//
// Token safety: this module never runs `gh auth token` / `gh auth status` and never reads GH_TOKEN. It only runs
// `gh repo list --json …` and keeps the JSON fields listed in REPO_FIELDS. Any text that leaves this module
// (error message, log line) goes through redactSecrets first, so a token that gh might echo on stderr shows as
// `gho_****abcd` (last 4 only). The cache holds the repo list only.
//
// Failures are returned, not thrown: { ok: false, available: false, code, message, remedy, loginCommand } with
// code GH_NOT_INSTALLED / GH_NOT_LOGGED_IN / GH_TIMEOUT / GH_FAILED, so the new-project dialog degrades to
// manual input without a stack trace.

import { execFile } from 'node:child_process'
import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'

export const REPO_FIELDS = Object.freeze(['nameWithOwner', 'description', 'isPrivate', 'updatedAt'])
export const GH_LIST_LIMIT = 200
export const GH_CACHE_TTL_MS = 60 * 1000
export const GH_TIMEOUT_MS = 15 * 1000
export const GH_LOGIN_COMMAND = 'gh auth login'
const FALLBACK_BINS = Object.freeze(['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'])

const cache = new Map()

export function clearGithubRepoCache() {
  cache.clear()
}

const TOKEN_PATTERNS = [
  /\b(gh[opsur]_)([A-Za-z0-9]{8,})\b/g,
  /\b(github_pat_)([A-Za-z0-9_]{8,})\b/g,
]

export function redactSecrets(text) {
  let out = String(text ?? '')
  for (const re of TOKEN_PATTERNS) out = out.replace(re, (_m, prefix, body) => `${prefix}****${body.slice(-4)}`)
  return out
}

function isExecutable(p) {
  try {
    if (!statSync(p).isFile()) return false
    accessSync(p, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

// Binary resolution: INFINITE_CODE_GH_BIN (set by the operator / tests, never by an RPC payload), then PATH,
// then the usual Homebrew locations (launchd PATH may be short).
export function resolveGhBin(env = process.env) {
  const forced = String(env.INFINITE_CODE_GH_BIN || '').trim()
  if (forced) return isExecutable(forced) ? forced : ''
  for (const dir of String(env.PATH || '').split(delimiter).filter(Boolean)) {
    const p = join(dir, 'gh')
    if (isExecutable(p)) return p
  }
  for (const p of FALLBACK_BINS) if (isExecutable(p)) return p
  return ''
}

function failure({ code, message }, extra = {}) {
  const remedies = {
    GH_NOT_INSTALLED: `未找到 gh 命令：安装 GitHub CLI（brew install gh）后运行 ${GH_LOGIN_COMMAND}，或改用手动填写仓库名`,
    GH_NOT_LOGGED_IN: `gh 未登录：在终端运行 ${GH_LOGIN_COMMAND} 后点刷新，或改用手动填写仓库名`,
    GH_TIMEOUT: '读取 GitHub 仓库列表超时：检查网络或代理后点刷新，或改用手动填写仓库名',
    GH_FAILED: '读取 GitHub 仓库列表失败：按提示处理后点刷新，或改用手动填写仓库名',
  }
  return {
    ok: false,
    available: false,
    code,
    message: redactSecrets(message).slice(0, 300),
    remedy: remedies[code] || remedies.GH_FAILED,
    loginCommand: GH_LOGIN_COMMAND,
    repos: [],
    total: 0,
    ...extra,
  }
}

export function classifyGhFailure(err) {
  if (err?.code === 'ENOENT') return failure({ code: 'GH_NOT_INSTALLED', message: '未找到 gh 可执行文件' })
  if (err?.killed || err?.signal === 'SIGTERM' || err?.code === 'ETIMEDOUT') return failure({ code: 'GH_TIMEOUT', message: 'gh repo list 超时' })
  const stderr = String(err?.stderr || err?.message || '')
  if (/auth login|not logged in|authentication|GH_TOKEN|no oauth token|HTTP 401|Bad credentials/i.test(stderr)) {
    return failure({ code: 'GH_NOT_LOGGED_IN', message: stderr.trim().split('\n')[0] || 'gh 未登录' })
  }
  return failure({ code: 'GH_FAILED', message: stderr.trim().split('\n')[0] || 'gh repo list 失败' })
}

function runGh(bin, args, { timeoutMs, env = process.env }) {
  return new Promise((resolvePromise, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr
        reject(err)
        return
      }
      resolvePromise(String(stdout || ''))
    })
  })
}

function pickRepo(raw) {
  return {
    nameWithOwner: String(raw?.nameWithOwner || ''),
    description: String(raw?.description || ''),
    isPrivate: Boolean(raw?.isPrivate),
    updatedAt: String(raw?.updatedAt || ''),
  }
}

export function filterRepos(repos, query = '') {
  const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!tokens.length) return repos
  return repos.filter(r => {
    const hay = `${r.nameWithOwner} ${r.description}`.toLowerCase()
    return tokens.every(t => hay.includes(t))
  })
}

const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/

export async function listGithubRepos({
  query = '',
  owner = '',
  offset = 0,
  limit = 50,
  refresh = false,
  env = process.env,
  timeoutMs = GH_TIMEOUT_MS,
  now = Date.now,
  log = null,
} = {}) {
  const ownerName = String(owner || '').trim()
  if (ownerName && !OWNER_RE.test(ownerName)) return failure({ code: 'GH_FAILED', message: `无效的 GitHub 账号或组织名：${ownerName}` })
  const bin = resolveGhBin(env)
  if (!bin) return failure({ code: 'GH_NOT_INSTALLED', message: '未找到 gh 可执行文件' })
  const key = `${bin}|${ownerName}`
  let entry = cache.get(key)
  let cached = true
  if (refresh || !entry || now() - entry.at > GH_CACHE_TTL_MS) {
    cached = false
    const args = ['repo', 'list', ...(ownerName ? [ownerName] : []), '--limit', String(GH_LIST_LIMIT), '--json', REPO_FIELDS.join(',')]
    let stdout
    try {
      stdout = await runGh(bin, args, { timeoutMs, env })
    } catch (err) {
      const res = classifyGhFailure(err)
      log?.warn?.('[github] gh repo list failed', { code: res.code })
      return res
    }
    let parsed
    try {
      parsed = JSON.parse(stdout)
    } catch {
      log?.warn?.('[github] gh repo list returned non-JSON output', { code: 'GH_FAILED' })
      return failure({ code: 'GH_FAILED', message: 'gh repo list 返回的不是 JSON' })
    }
    const repos = (Array.isArray(parsed) ? parsed : []).map(pickRepo).filter(r => r.nameWithOwner)
    entry = { at: now(), repos }
    cache.set(key, entry)
  }
  const matched = filterRepos(entry.repos, query)
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  const size = Math.min(GH_LIST_LIMIT, Math.max(1, Math.floor(Number(limit) || 50)))
  const page = matched.slice(start, start + size)
  return {
    ok: true,
    available: true,
    repos: page,
    total: matched.length,
    fetched: entry.repos.length,
    offset: start,
    hasMore: start + page.length < matched.length,
    cached,
    fetchedAt: entry.at,
    ttlMs: GH_CACHE_TTL_MS,
    limitReached: entry.repos.length >= GH_LIST_LIMIT,
  }
}
