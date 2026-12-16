// Declarative native CLI detection and credential change tracking.
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { findExecutable, pathDirs } from './cli-process.mjs'
import { hermesHomes } from '../core/credential-paths.mjs'
import { modelEfforts } from '../shared/reasoning-effort.mjs'

function isRegularFile(p) {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

// Hermes rewrites updated_at on save and increments request_count even for an
// otherwise unchanged credential pool. Keep account and credential changes.
const VOLATILE_AUTH_FIELDS = new Set([
  'updated_at', 'last_refresh', 'last_used_at', 'last_status_at', 'request_count',
  'last_error_reset_at', 'status_cleared_at', 'expires_at', 'expires_at_ms', 'obtained_at',
])

// Project the same picker fields for catalog reads and change detection. Cache
// refresh times, instructions, and per-endpoint credential hashes are irrelevant.
export function codexModelFields(entry) {
  if (typeof entry === 'string') entry = { id: entry }
  if (!entry || typeof entry !== 'object') return null
  if (entry.hidden === true || String(entry.visibility || '').toLowerCase() === 'hide') return null
  const id = String(entry.model || entry.id || entry.slug || '').trim()
  if (!id) return null
  return {
    id,
    name: entry.displayName || entry.display_name || entry.name || id,
    description: entry.description || '',
    reasoningEfforts: modelEfforts(entry),
    defaultReasoningEffort: entry.defaultReasoningEffort || entry.default_reasoning_level,
    contextWindow: entry.contextWindow || entry.context_window,
    isDefault: Boolean(entry.isDefault),
  }
}

function hermesModelId(model) {
  return typeof model === 'string' && /^\w[\w./:@+\[\]-]*$/.test(model) && !model.includes('://')
}

export function hermesProviderRows(cache) {
  // Custom endpoint cache keys can contain a URL and credential fingerprint.
  return Object.keys(cache).sort()
    .filter(k => /^(?:custom:)?[\w.-]+$/i.test(k) && Array.isArray(cache[k]?.models))
    .map(k => [k, cache[k].models.filter(hermesModelId)])
}

// Keep endpoint keys private to this snapshot. Never guess between different
// credentials sharing a URL, or include endpoint rows in the stable digest.
function customModelSelector(cache) {
  const byUrl = new Map()
  for (const [key, row] of Object.entries(cache)) {
    const match = /^custom:(https?:\/\/[^#]+)#(.+)$/i.exec(key)
    if (!match || !Array.isArray(row?.models)) continue
    const url = match[1].replace(/\/+$/, '').toLowerCase()
    const fp = match[2]
    byUrl.set(url, byUrl.has(url) || (row.fp && row.fp !== fp) ? null : { fp, models: row.models })
  }
  return (url, ids) => {
    const row = byUrl.get(url.toLowerCase())
    return (ids ?? row?.models ?? []).filter(id => hermesModelId(id) && !(row && id.includes(row.fp)))
  }
}

function fingerprintContent(name, bytes) {
  if (name === 'config.yaml') return { content: bytes, configBytes: bytes }
  if (!name.endsWith('.json')) return { content: bytes }
  try {
    const value = JSON.parse(bytes)
    if (name === 'models_cache.json') {
      const models = value.models ?? value.data
      if (Array.isArray(models)) return { content: JSON.stringify(models.map(codexModelFields).filter(Boolean)) }
    }
    if (name === 'provider_models_cache.json') {
      const hermesRows = hermesProviderRows(value)
      return { content: JSON.stringify(hermesRows), hermesRows, selectCustom: customModelSelector(value) }
    }
    const content = JSON.stringify(value, (key, v) => {
      if (VOLATILE_AUTH_FIELDS.has(key)) return undefined
      if (!v || typeof v !== 'object' || Array.isArray(v)) return v
      return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
    })
    return { content }
  } catch {
    // A partial rewrite can be invalid JSON. Never log parser errors (they quote input).
    return { content: bytes }
  }
}

// Check and read the same open file even when a CLI replaces the path mid-sample.
const MAX_DISCOVERY_BYTES = 8 * 1024 * 1024

function discoverySnapshot(p) {
  const fd = openSync(p, constants.O_RDONLY | (constants.O_NONBLOCK || 0))
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return {}
    if (st.size > MAX_DISCOVERY_BYTES) return { oversize: st.size }
    const bytes = Buffer.alloc(st.size)
    let offset = 0
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!n) return {}
      offset += n
    }
    // Discard partial contents if the writer grew or truncated this inode.
    const size = fstatSync(fd).size
    if (size > MAX_DISCOVERY_BYTES) return { oversize: size }
    return size === bytes.length ? { bytes } : {}
  } finally {
    closeSync(fd)
  }
}

export function readDiscoveryFile(p) {
  return discoverySnapshot(p).bytes ?? null
}

function fileObservation(p, contentFingerprint) {
  try {
    if (contentFingerprint) {
      const { bytes, oversize } = discoverySnapshot(p)
      if (oversize) return { stamp: `oversize:${oversize}` }
      if (!bytes) return { stamp: '' }
      const { content, ...sample } = fingerprintContent(basename(p), bytes)
      return { stamp: createHash('sha256').update(content).digest('hex'), ...sample }
    }
    // Other specs include opaque files such as opencode.db. Keep those metadata-only.
    const st = statSync(p)
    return { stamp: st.isFile() ? `${Math.floor(st.mtimeMs)}:${st.size}` : '' }
  } catch {
    return { stamp: '' }
  }
}

function sameDirectory(a, b) {
  return a.isDirectory() && b.isDirectory() && a.ino > 0n && a.dev === b.dev && a.ino === b.ino
}

function deletionMarkerAbsent(profiles, name) {
  const deleted = join(profiles, '.deleted')
  try {
    if (!lstatSync(deleted).isDirectory()) return false
    lstatSync(join(deleted, name))
    return false
  } catch (err) {
    return err?.code === 'ENOENT'
  }
}

function profileDirectory(profiles, name, spelling = name) {
  const profile = lstatSync(join(profiles, name), { bigint: true })
  if (!profile.isDirectory()) return null
  if (spelling !== name && !sameDirectory(profile, lstatSync(join(profiles, spelling), { bigint: true }))) return null
  return deletionMarkerAbsent(profiles, name) ? profile : null
}

// A profiles container can be reached by an alias inside or outside its root.
function profileRoot(parent, realParent) {
  for (const root of new Set([realpathSync.native(dirname(parent)), dirname(realParent)])) {
    const profiles = statSync(join(root, 'profiles'), { bigint: true, throwIfNoEntry: false })
    if (profiles && sameDirectory(statSync(parent, { bigint: true }), profiles)) return root
  }
}

// Walk from the root down. Resolving the entire parent first would erase the
// owner of a link such as profiles/team/extra -> outside.
function validHermesAncestors(owner, checked) {
  const container = dirname(owner)
  if (owner === container || checked.has(owner)) return true
  if (!validHermesAncestors(container, checked)) return false
  checked.add(owner)
  const realContainer = realpathSync.native(container)
  const root = profileRoot(container, realContainer)
  if (root) {
    const profiles = join(root, 'profiles')
    const spelling = basename(owner)
    if (!lstatSync(profiles).isDirectory()) return false
    if (!profileDirectory(profiles, spelling.toLowerCase(), spelling)) return false
  }
  const real = realpathSync.native(owner)
  if (real === owner) return true
  if (lstatSync(owner).isSymbolicLink() && !validHermesAncestors(resolve(realContainer, readlinkSync(owner)), checked)) return false
  return validHermesAncestors(real, checked)
}

// Identify a profiles directory before following the last component. A link
// under profiles must never turn an escaping profile into an ordinary home.
function hermesLocation(base) {
  const seen = new Set()
  const checked = new Set()
  while (!seen.has(base)) {
    seen.add(base)
    const parent = dirname(base)
    if (!validHermesAncestors(parent, checked)) return null
    const realParent = realpathSync.native(parent)
    const actual = statSync(parent, { bigint: true })
    if (!sameDirectory(actual, lstatSync(realParent, { bigint: true }))) return null

    const owner = profileRoot(parent, realParent)
    if (owner) return { root: owner, pinned: basename(base) }
    const last = lstatSync(base, { bigint: true })
    if (last.isSymbolicLink()) {
      // A home alias may itself point into profiles. Classify every hop.
      const next = resolve(realParent, readlinkSync(base))
      if (!sameDirectory(statSync(base, { bigint: true }), statSync(next, { bigint: true }))) return null
      base = next
      continue
    }
    const root = realpathSync.native(base)
    return sameDirectory(last, statSync(root, { bigint: true })) ? { root } : null
  }
  return null
}

function hermesBase({ env, home, platform, cwd }) {
  let path = env.HERMES_HOME?.trim()
  if (!path) {
    // Hermes treats spaces in the non-Windows data directory suffix literally.
    path = platform === 'win32' ? hermesHomes({ env, home, platform })[0]
      : home + '/.hermes' + (env.HERMES_DATA_DIR_SUFFIX ?? '')
  } else {
    // Hermes expands variables once, then the home prefix. Avoid join/resolve
    // until we can check whether folding a link followed by .. changes its target.
    path = path.replace(/\$(?:\{([^}]+)\}|(\w+))/g, (token, braced, plain) => {
      const name = braced || plain
      return Object.hasOwn(env, name) ? env[name] : name === 'HOME' ? home : token
    })
    if (path === '~' || path.startsWith('~/') || (platform === 'win32' && path.startsWith('~\\'))) {
      const userHome = platform === 'win32' ? env.USERPROFILE : env.HOME
      path = (userHome || home) + path.slice(1)
    }
  }
  if (!path || (!isAbsolute(path) && !isAbsolute(cwd))) return null
  const raw = isAbsolute(path) ? path : cwd + sep + path
  const base = resolve(raw)
  if (raw.split(platform === 'win32' ? /[\\/]/ : '/').includes('..')) {
    if (realpathSync.native(raw) !== realpathSync.native(base)
      || !sameDirectory(statSync(raw, { bigint: true }), statSync(base, { bigint: true }))) return null
  }
  return base
}

// Mirror the Hermes CLI's profile selection without running it or changing the
// process environment. An explicit profile directory pins the selection, but
// HERMES_HOME pointing at a root still follows that root's active_profile.
export function resolveHermesDiscoveryHome({ env = process.env, home = homedir(), platform = process.platform, cwd = tmpdir(), args = [] }) {
  let location
  try {
    const base = hermesBase({ env, home, platform, cwd })
    if (!base) return null
    location = hermesLocation(base)
  } catch { return null }
  if (!location) return null
  const { root, pinned } = location
  let name
  for (const [i, arg] of args.entries()) {
    if (arg === '--') break
    if (arg === '-p' || arg === '--profile') { name = args[i + 1] || ''; break }
    if (arg.startsWith('--profile=')) { name = arg.slice('--profile='.length); break }
  }
  if (name === undefined && !pinned) {
    try {
      const selector = readDiscoveryFile(join(root, 'active_profile'))
      if (!selector) return null
      name = selector.toString('utf8').trim()
    } catch (err) {
      if (err?.code !== 'ENOENT') return null
    }
    if (!name) return root
  }
  // A pinned path selects a named directory, never an alias for the root.
  const spelling = name === undefined ? pinned : undefined
  if (name === undefined) name = pinned.toLowerCase()
  else {
    name = name.trim().toLowerCase()
    if (name === 'default') return root
  }
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) || ['default', 'hermes', 'test', 'tmp', 'root', 'sudo'].includes(name)) return null

  // A stale, deleted or escaping selector must never expose a different profile.
  const profiles = join(root, 'profiles')
  const selected = join(profiles, name)
  try {
    const parent = lstatSync(profiles, { bigint: true })
    if (!parent.isDirectory()) return null
    const profile = profileDirectory(profiles, name, spelling)
    if (!profile) return null
    const markers = ['config.yaml', '.env', 'SOUL.md', 'profile.yaml', 'auth.json', 'state.db']
    const real = realpathSync.native(selected)
    if (!sameDirectory(profile, statSync(real, { bigint: true }))
      || !sameDirectory(parent, statSync(dirname(real), { bigint: true }))) return null
    return markers.some(file => isRegularFile(join(real, file))) ? real : null
  } catch {
    return null
  }
}

function xdgConfig(env, home) {
  return env?.XDG_CONFIG_HOME || join(home, '.config')
}

function xdgData(env, home) {
  return env?.XDG_DATA_HOME || join(home, '.local', 'share')
}

export const DETECT_SPECS = Object.freeze({
  'claude-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_CLAUDE_BIN',
    commands: Object.freeze(['claude']),
    homeDirs: Object.freeze([['.claude', 'local']]),
    desktopCopies: Object.freeze([]),
    discovery: 'claude-init',
    authFiles: ({ home }) => [
      join(home, '.claude', '.credentials.json'),
      join(home, '.claude.json'),
    ],
  }),
  'codex-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_CODEX_BIN',
    commands: Object.freeze(['codex']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([
      '/Applications/Codex.app/Contents/Resources/codex',
    ]),
    discovery: 'codex-app-server',
    contentFingerprint: true,
    authFiles: ({ env, home }) => {
      const base = env?.CODEX_HOME || join(home, '.codex')
      return [join(base, 'auth.json'), join(base, 'models_cache.json')]
    },
  }),
  'hermes-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_HERMES_BIN',
    commands: Object.freeze(['hermes']),
    homeDirs: Object.freeze([['.hermes', 'bin'], ['AppData', 'Local', 'hermes', 'bin']]),
    desktopCopies: Object.freeze([]),
    discovery: 'hermes-local',
    contentFingerprint: true,
    authFiles: opts => {
      const base = opts.hermesHome === undefined ? resolveHermesDiscoveryHome(opts) : opts.hermesHome
      return base ? ['config.yaml', '.env', 'auth.json', 'provider_models_cache.json'].map(file => join(base, file)) : []
    },
  }),
  'kimi-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_KIMI_BIN',
    commands: Object.freeze(['kimi']),
    homeDirs: Object.freeze([['.kimi-code', 'bin']]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-options',
    authFiles: ({ env, home }) => {
      const base = env?.KIMI_CODE_HOME || join(home, '.kimi-code')
      return [join(base, 'config.toml'), join(base, 'credentials')]
    },
  }),
  'opencode-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_OPENCODE_BIN',
    commands: Object.freeze(['opencode']),
    homeDirs: Object.freeze([['.opencode', 'bin']]),
    desktopCopies: Object.freeze([]),
    discovery: 'opencode-http',
    authFiles: ({ env, home }) => [
      join(env?.OPENCODE_CONFIG_DIR || join(xdgConfig(env, home), 'opencode'), 'opencode.json'),
      join(xdgData(env, home), 'opencode', 'auth.json'),
      env?.OPENCODE_DB || join(xdgData(env, home), 'opencode', 'opencode.db'),
    ],
  }),
  'auggie-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_AUGGIE_BIN',
    commands: Object.freeze(['auggie']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-options',
    authFiles: ({ home }) => [join(home, '.augment', 'session.json')],
  }),
  'cline-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_CLINE_BIN',
    commands: Object.freeze(['cline']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-options',
    authFiles: ({ env, home }) => [
      env?.CLINE_PROVIDER_SETTINGS_PATH || join(env?.CLINE_DATA_DIR || join(env?.CLINE_DIR || join(home, '.cline'), 'data'), 'settings', 'providers.json'),
    ],
  }),
  'qwen-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_QWEN_BIN',
    commands: Object.freeze(['qwen']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-options',
    authFiles: ({ home }) => [join(home, '.qwen', 'oauth_creds.json')],
  }),
  'dsh-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_DSH_BIN',
    commands: Object.freeze(['dsh']),
    nativeReplacesNpx: true,
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-options',
    authFiles: ({ env, home }) => [join(env?.DSH_HOME || join(home, '.dsh'), '.credentials.yaml')],
  }),
  'devin-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_DEVIN_BIN',
    commands: Object.freeze(['devin']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-options',
    authFiles: ({ home }) => [join(home, '.devin', 'config.json'), join(home, '.devin', 'auth.json')],
  }),
  'amp-cli': Object.freeze({
    overrideEnv: 'INFINITE_CODE_AMP_BIN',
    commands: Object.freeze(['amp']),
    homeDirs: Object.freeze([['.amp', 'bin']]),
    desktopCopies: Object.freeze([]),
    discovery: 'version-only',
    authFiles: ({ env, home }) => [
      join(xdgData(env, home), 'amp', 'accounts.json'),
      join(xdgConfig(env, home), 'amp', 'accounts.json'),
    ],
  }),
  'antigravity-cli': Object.freeze({
    overrideEnv: 'INFINITE_CODE_ANTIGRAVITY_BIN',
    commands: Object.freeze(['agy']),
    homeDirs: Object.freeze([['AppData', 'Local', 'agy', 'bin']]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-options',
    authFiles: ({ home }) => [
      join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      join(home, '.gemini', 'jetski-standalone-oauth-token'),
    ],
  }),
  'cursor-cli': Object.freeze({
    overrideEnv: 'INFINITE_CODE_CURSOR_BIN',
    commands: Object.freeze(['cursor-agent']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'cursor-models',
    authFiles: ({ home }) => [join(home, '.cursor', 'cli-config.json')],
  }),
  'qoder-cli': Object.freeze({
    overrideEnv: 'INFINITE_CODE_QODER_BIN',
    commands: Object.freeze(['qodercli', 'qoderclicn']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'version-only',
    authFiles: ({ env, home }) => [
      join(env?.QODER_CONFIG_DIR || join(home, '.qoder'), 'config.json'),
      join(env?.QODERCN_CONFIG_DIR || join(home, '.qoder-cn'), 'config.json'),
    ],
  }),
  'zcode-cli': Object.freeze({
    overrideEnv: 'INFINITE_CODE_ZCODE_BIN',
    commands: Object.freeze(['zcode']),
    homeDirs: Object.freeze([['.zcode', 'bin'], ['.zcode', 'runtime']]),
    desktopCopies: Object.freeze([]),
    discovery: 'version-only',
    authFiles: ({ env, home }) => {
      const base = env?.ZCODE_DATA_BASE_DIR || home
      return [
        join(base, '.zcode', 'v2', 'credentials.json'),
        env?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || join(base, '.zcode', 'provider_config.json'),
      ]
    },
  }),
})

export function detectSpecFor(manifest) {
  const id = String(manifest?.id || '').trim()
  return (id && DETECT_SPECS[id]) || null
}

function globalBinDirs(home, platform, env) {
  if (platform === 'win32') return [
    join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm'),
    join(home, '.local', 'bin'),
  ]
  return [
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.bun', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]
}

/**
 * Resolve the actual native CLI binary installed on this host for `manifest`.
 * When `explicitPath` is provided (e.g. isolated tests passing `PATH`), extra host directories are skipped
 * so unit tests stay hermetically sealed from the developer's machine.
 */
export function resolveNativeBinary(manifest, {
  env = process.env,
  PATH,
  home = homedir(),
  platform = process.platform,
  includeExtraDirs = PATH === undefined,
  fallbackCommand = '',
} = {}) {
  const spec = detectSpecFor(manifest)
  const dirs = pathDirs(PATH === undefined ? env : { PATH }, platform)

  if (spec?.overrideEnv && env?.[spec.overrideEnv]) {
    const custom = String(env[spec.overrideEnv]).trim()
    const hit = findExecutable(custom, env, platform, { dirs: [''], requireMode: false })
    if (hit) {
      return { found: true, path: hit, command: spec.commands[0] || fallbackCommand, spec }
    }
  }

  if (includeExtraDirs) {
    if (platform === 'win32' && env.LOCALAPPDATA && manifest?.id === 'hermes-acp') {
      dirs.push(join(env.LOCALAPPDATA, 'hermes', 'bin'))
    }
    dirs.push(...(spec?.homeDirs || []).map(parts => join(home, ...parts)), ...globalBinDirs(home, platform, env))
  }
  const explicitLaunch = String(manifest?.launch?.command || '').trim()
  const candidates = explicitLaunch
    ? [explicitLaunch, ...(spec?.commands?.includes(explicitLaunch) ? spec.commands.filter(c => c !== explicitLaunch) : [])]
    : (spec?.commands?.length ? spec.commands : (fallbackCommand ? [fallbackCommand] : []))

  for (const cmd of candidates) {
    if (!isAbsolute(cmd) && /[\\/]/.test(cmd)) continue
    const hit = findExecutable(cmd, env, platform, { dirs, requireMode: false })
    if (hit) return { found: true, path: hit, command: cmd, spec }
  }

  if (includeExtraDirs && platform === 'darwin' && spec?.desktopCopies?.length) {
    for (const desktopBin of spec.desktopCopies) {
      if (isRegularFile(desktopBin)) {
        return { found: true, path: desktopBin, command: spec.commands[0] || fallbackCommand, spec }
      }
    }
  }

  return { found: false, path: null, command: candidates[0] || fallbackCommand, spec }
}

// Use the same native Windows launcher that discovery found, including redirected AppData and CLI
// overrides. Custom launch commands and distribution wrappers (e.g. npx) keep their own arguments.
export function windowsLaunchCommand(manifest, command, env, platform = process.platform) {
  if (platform !== 'win32' || !detectSpecFor(manifest)?.commands.includes(command)) return command
  return resolveNativeBinary(manifest, { env, platform }).path || command
}

// Only the digest and filtered provider/model IDs may leave the observation.
export function authSnapshotFor(manifest, { env = process.env, home = homedir(), platform = process.platform, cwd, hermesHome } = {}) {
  const spec = detectSpecFor(manifest)
  if (!spec?.authFiles) return { fingerprint: '' }
  const files = spec.authFiles({ env, home, platform, cwd, args: manifest.launch?.args, hermesHome }).filter(Boolean)
  const samples = files.map(p => fileObservation(p, spec.contentFingerprint))
  const stamps = samples.map(({ stamp }, i) => `${i}=${stamp}`).join('|')
  // Profiles may have byte-identical files but different runtime catalogs.
  if (spec.discovery === 'hermes-local') {
    const fingerprint = createHash('sha256').update(JSON.stringify([files, stamps])).digest('hex')
    // A missing or unreadable cache is also a completed sample. Never retry by path.
    const cache = samples.find(s => s.hermesRows)
    const config = samples.find(s => s.configBytes)?.configBytes
    const selectCustom = config?.length ? cache?.selectCustom ?? customModelSelector({}) : null
    // Keep the bytes private and tied to this fingerprint, even across async probes.
    const readDefault = config?.length && !cache?.hermesRows.some(([, ids]) => ids.length) ? () => config : null
    return { fingerprint, hermesRows: cache?.hermesRows ?? [], selectCustom, readDefault }
  }
  return { fingerprint: stamps }
}

export function authFingerprintFor(manifest, options) {
  return authSnapshotFor(manifest, options).fingerprint
}
