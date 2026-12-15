#!/usr/bin/env node
// Privacy and legacy-name scanner for the public tree. Zero dependencies.
//
//   node scripts/privacy-scan.mjs --all                 # every tracked + untracked (not ignored) file
//   node scripts/privacy-scan.mjs [paths...]            # only these files (default: files changed against HEAD)
//   git show HEAD:README.md | node scripts/privacy-scan.mjs --stdin --name README.md
//
//   --include-evidence  also scan the not-public directories (NOT_PUBLIC below); they are reported separately
//   --no-denylist       shape rules only
//   --root <dir>        scan another checkout (default: current directory)
//   --json              machine-readable output
//
// Exit status 1 when anything matches. Paths are scanned as well as contents.
//
// The committed rules are shapes. They are built from fragments so this file never matches itself
// (test/privacy-scan.test.mjs scans this source and expects 0 hits). Real values (user name, host names, LAN
// addresses, private gateway aliases, internal project names) belong in a local, git-ignored denylist:
// `.privacy-denylist` in the scanned root, or the file named by PRIVACY_DENYLIST. One entry per line, `#` starts a
// comment, `re:<regex>` is a regex (flags `giu`), anything else is a case-insensitive literal. Denylist matches are
// masked in the output so a log never repeats the value. When neither exists, `$INFINITE_CODE_HOME/privacy-denylist`
// (default `~/.infinite-code/privacy-denylist`) is used, so every checkout on one machine shares the same list.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const j = (...parts) => parts.join('')

/** Directories that never enter the public tree. Scanned only with --include-evidence and reported separately. */
export const NOT_PUBLIC = Object.freeze(['evidence/'])

/** Obviously synthetic home-directory user names used by docs and fixtures. */
export const HOME_PLACEHOLDERS = Object.freeze(['example', 'alice', 'bob', 'demo', 'YOUR_USER', 'you'])

/** `custom:<alias>` provider ids that are public services or obvious examples. Any other alias is private. */
export const PROVIDER_ALIAS_OK = Object.freeze([
  'example', 'demo', 'demo-gw', 'acme', 'local', 'gateway', 'my-gateway',
  'openai', 'anthropic', 'openrouter', 'ollama', 'qwen', 'deepseek', 'cloud',
])

/** `example-<n>`: the numbered placeholder aliases written by scripts/export-fixture.mjs. */
export const isPlaceholderAlias = alias => /^example-\d+$/i.test(alias)

const ENTITY_PREFIXES = [
  'proj', 'agent', 'reviewer', 'chief', 'builder', 'td', 'topic', 'mem', 'doc', 'sch', 'schrun', 'wj', 'mhist',
  'tdq', 'tmsg', 'tq', 'usg', 'wake', 'qp', 'qpz', 'tarc', 'kernel',
]

function shannon(s) {
  const counts = new Map()
  for (const c of s) counts.set(c, (counts.get(c) || 0) + 1)
  let h = 0
  for (const n of counts.values()) {
    const p = n / s.length
    h -= p * Math.log2(p)
  }
  return h
}

function isPrivateIpv4(a, b) {
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
}

const legacy = j('ek', 'ko')
/**
 * Shape rules. `keep(match)` returns true for an allowed (synthetic) value. Order matters: when two rules match
 * overlapping text, the earlier rule is reported.
 */
export const RULES = Object.freeze([
  {
    id: 'home-path', label: '真实家目录绝对路径',
    re: new RegExp(j('(?<![\\w.-])/(?:Us', 'ers|ho', 'me)/([^/\\s`\'"<>)\\]]+)'), 'g'),
    keep: m => HOME_PLACEHOLDERS.includes(m[1]),
  },
  {
    id: 'private-ipv4', label: '内网 IPv4 地址',
    re: /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d]|\.\d)/g,
    keep: m => {
      const [a, b, c, d] = m.slice(1, 5).map(Number)
      if ([a, b, c, d].some(n => n > 255) || !isPrivateIpv4(a, b)) return true
      // Synthetic examples sit in the `.0.` subnet (10.0.0.x for 10/8); CIDR network notation falls there too.
      return c === 0 && (a !== 10 || b === 0)
    },
  },
  {
    id: 'tailnet-host', label: '内网主机名（tailnet）',
    re: new RegExp(j('[\\w-]+\\.t', 's\\.ne', 't\\b'), 'gi'),
  },
  {
    id: 'provider-alias', label: '私有网关别名（custom provider）',
    re: new RegExp(j('(?<![\\w-])cus', 'tom:([a-z0-9][a-z0-9._-]*)'), 'gi'),
    keep: m => PROVIDER_ALIAS_OK.includes(m[1].toLowerCase()) || isPlaceholderAlias(m[1]),
  },
  {
    id: 'entity-id', label: '真实实体 ID 形状',
    re: new RegExp(j('(?<![A-Za-z0-9_])(?:', ENTITY_PREFIXES.join('|'), ')-([0-9a-f]{8})(?![0-9a-z])'), 'g'),
    keep: m => new Set(m[1]).size === 1, // 00000000 / aaaaaaaa placeholders
  },
  { id: 'legacy-env', label: '前身项目环境变量前缀', re: new RegExp(j('\\bEK', 'KO_[A-Z0-9_]*'), 'g') },
  { id: 'legacy-project', label: '前身项目名', re: new RegExp(j(legacy, '[\\s_-]?todo'), 'gi') },
  { id: 'legacy-platform', label: '旧平台名', re: new RegExp(j(legacy, '[\\s_-]?stu', 'dio'), 'gi') },
  {
    id: 'legacy-platform-api', label: '旧平台接口与请求头',
    re: new RegExp(j('(?:/api/|\\bx-)stu', 'dio\\b'), 'gi'),
  },
  { id: 'legacy-name', label: '前身项目名（其他形态）', re: new RegExp(legacy, 'gi') },
  {
    id: 'secret-openai', label: 'sk- 形态密钥', mask: true,
    re: new RegExp(j('(?<![\\w-])s', 'k-[A-Za-z0-9_-]{20,}'), 'g'),
    keep: m => !(/\d/.test(m[0]) && /[A-Za-z]/.test(m[0].slice(3)) && shannon(m[0].slice(3)) >= 3.5),
  },
  {
    id: 'secret-github', label: 'GitHub 令牌', mask: true,
    re: new RegExp(j('\\bgh', '[pousr]_[A-Za-z0-9]{36,}\\b|\\bgithub', '_pat_[A-Za-z0-9_]{40,}'), 'g'),
  },
  { id: 'secret-aws', label: 'AWS 访问密钥', mask: true, re: new RegExp(j('\\bAK', 'IA[0-9A-Z]{16}\\b'), 'g') },
  {
    id: 'secret-private-key', label: '私钥头', mask: true,
    re: new RegExp(j('-----BEG', 'IN (?:[A-Z]+ )?PRIV', 'ATE KEY-----'), 'g'),
  },
  {
    id: 'personal-email', label: '个人邮箱',
    re: new RegExp(j('[A-Za-z0-9._%+-]+@(?:gm', 'ail|qq|163|126|foxmail|outlook|hotmail|live|icloud|yahoo|',
      'proton(?:mail)?|sina|aliyun)\\.(?:com|cn|me)\\b'), 'gi'),
  },
])

/** Parse denylist text into rules. Entries are masked in every report. */
export function parseDenylist(text) {
  const rules = []
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/\s+#.*$/, '').trim()
    if (!line || line.startsWith('#')) return
    let re
    if (line.startsWith('re:')) re = new RegExp(line.slice(3), 'giu')
    else {
      const esc = line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const head = /^[A-Za-z0-9]/.test(line) ? '(?<![A-Za-z0-9])' : ''
      const tail = /[A-Za-z0-9]$/.test(line) ? '(?![A-Za-z0-9])' : ''
      re = new RegExp(head + esc + tail, 'giu')
    }
    rules.push({ id: 'denylist', label: `本地 denylist 第 ${i + 1} 行`, re, mask: true })
  })
  return rules
}

export function denylistCandidates(root, env = process.env) {
  if (env.PRIVACY_DENYLIST) return [resolve(env.PRIVACY_DENYLIST)]
  return [join(root, '.privacy-denylist'), join(env.INFINITE_CODE_HOME || join(homedir(), '.infinite-code'), 'privacy-denylist')]
}

export function loadDenylist(root, env = process.env) {
  const file = denylistCandidates(root, env).find(f => existsSync(f))
  if (!file) return { file: null, rules: [] }
  return { file, rules: parseDenylist(readFileSync(file, 'utf8')) }
}

const maskText = s => (s.length <= 2 ? '*'.repeat(s.length) : `${s.slice(0, 2)}…(${s.length})`)

/** Scan one text. Returns [{ rule, label, line, col, match }]; overlapping matches keep the earliest rule. */
export function scanText(text, { rules = RULES } = {}) {
  const hits = []
  const lines = String(text).split('\n')
  lines.forEach((line, i) => {
    const found = []
    rules.forEach((rule, order) => {
      rule.re.lastIndex = 0
      for (const m of line.matchAll(rule.re)) {
        if (rule.keep?.(m)) continue
        found.push({ order, rule, start: m.index, end: m.index + m[0].length, text: m[0] })
      }
    })
    found.sort((a, b) => a.start - b.start || a.order - b.order)
    let lastEnd = -1
    let lastOrder = Infinity
    for (const f of found) {
      if (f.start < lastEnd && f.order >= lastOrder) continue
      hits.push({ rule: f.rule.id, label: f.rule.label, line: i + 1, col: f.start + 1, match: f.rule.mask ? maskText(f.text) : f.text })
      lastEnd = Math.max(lastEnd, f.end)
      lastOrder = f.order
    }
  })
  return hits
}

const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|icns|pdf|zip|gz|tgz|woff2?|ttf|otf|mp3|mp4|mov|wasm|sqlite|db)$/i
function readText(file) {
  if (BINARY_EXT.test(file)) return null
  const buf = readFileSync(file)
  if (buf.subarray(0, 8000).includes(0)) return null
  return buf.toString('utf8')
}

function gitFiles(root, args) {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split('\0').filter(Boolean)
  } catch {
    return null
  }
}

function walk(root, dir = root) {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...walk(root, p))
    else if (e.isFile()) out.push(relative(root, p).split(sep).join('/'))
  }
  return out
}

/** Every public-surface candidate: tracked files plus untracked files that are not ignored. */
export function listFiles(root, { all = true, paths = [] } = {}) {
  if (paths.length) return paths.map(p => relative(root, resolve(root, p)).split(sep).join('/'))
  if (all) {
    const tracked = gitFiles(root, ['ls-files', '-z'])
    if (tracked === null) return walk(root)
    const others = gitFiles(root, ['ls-files', '-z', '--others', '--exclude-standard']) || []
    return [...new Set([...tracked, ...others])].sort()
  }
  const changed = gitFiles(root, ['diff', '--name-only', '-z', 'HEAD']) || []
  const others = gitFiles(root, ['ls-files', '-z', '--others', '--exclude-standard']) || []
  return [...new Set([...changed, ...others])].sort()
}

export const isNotPublic = file => NOT_PUBLIC.some(d => file === d.slice(0, -1) || file.startsWith(d))

export function scanTree(root, { all = true, paths = [], includeEvidence = false, denylist = true, env = process.env } = {}) {
  const deny = denylist ? loadDenylist(root, env) : { file: null, rules: [] }
  const rules = [...RULES, ...deny.rules]
  const files = listFiles(root, { all, paths })
  const notPublic = Object.fromEntries(NOT_PUBLIC.map(d => [d, 0]))
  const hits = []
  let scanned = 0
  for (const file of files) {
    const hidden = isNotPublic(file)
    if (hidden) {
      const dir = NOT_PUBLIC.find(d => file.startsWith(d))
      if (dir) notPublic[dir] += 1
      if (!includeEvidence) continue
    }
    const abs = join(root, file)
    if (deny.file && resolve(abs) === resolve(deny.file)) continue // the denylist itself is local-only by design
    if (!existsSync(abs) || !statSync(abs).isFile()) continue
    scanned += 1
    for (const h of scanText(file, { rules })) hits.push({ ...h, file, where: 'path', notPublic: hidden })
    const text = readText(abs)
    if (text === null) continue
    for (const h of scanText(text, { rules })) hits.push({ ...h, file, notPublic: hidden })
  }
  return { root, scanned, notPublic, denylist: deny.file, denylistRules: deny.rules.length, hits }
}

function summarize(hits) {
  const byRule = {}
  const byGroup = {}
  for (const h of hits) {
    byRule[h.rule] = (byRule[h.rule] || 0) + 1
    const g = h.notPublic ? 'evidence' : (h.file.split('/')[0].includes('.') && !h.file.includes('/') ? 'root' : h.file.split('/')[0])
    byGroup[g] = (byGroup[g] || 0) + 1
  }
  return { byRule, byGroup }
}

async function main(argv) {
  const has = f => argv.includes(f)
  const valueOf = f => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null)
  const root = resolve(valueOf('--root') || process.cwd())
  const flagsWithValue = new Set(['--root', '--name'])
  const paths = argv.filter((a, i) => !a.startsWith('--') && !flagsWithValue.has(argv[i - 1]))
  let result
  if (has('--stdin')) {
    const chunks = []
    for await (const c of process.stdin) chunks.push(c)
    const deny = has('--no-denylist') ? { file: null, rules: [] } : loadDenylist(root)
    const name = valueOf('--name') || '<stdin>'
    const hits = scanText(Buffer.concat(chunks).toString('utf8'), { rules: [...RULES, ...deny.rules] }).map(h => ({ ...h, file: name }))
    result = { root, scanned: 1, notPublic: {}, denylist: deny.file, denylistRules: deny.rules.length, hits }
  } else {
    result = scanTree(root, { all: has('--all'), paths, includeEvidence: has('--include-evidence'), denylist: !has('--no-denylist') })
  }
  const { byRule, byGroup } = summarize(result.hits)
  const summary = {
    scanned: result.scanned, hits: result.hits.length, byRule, byGroup, notPublic: result.notPublic,
    denylist: result.denylist ? `${result.denylistRules} rules loaded` : 'not loaded',
  }
  if (has('--json')) process.stdout.write(JSON.stringify({ summary, hits: result.hits }, null, 2) + '\n')
  else {
    for (const h of result.hits) {
      process.stdout.write(`${h.file}${h.where === 'path' ? ' (path)' : `:${h.line}:${h.col}`}\t${h.rule}\t${h.match}\n`)
    }
    for (const [dir, n] of Object.entries(result.notPublic)) {
      if (n) process.stdout.write(`not-public\t${dir}\t${n} files${has('--include-evidence') ? ' (scanned)' : ' (excluded from the public tree)'}\n`)
    }
    process.stdout.write(JSON.stringify(summary) + '\n')
  }
  process.exitCode = result.hits.length ? 1 : 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}
