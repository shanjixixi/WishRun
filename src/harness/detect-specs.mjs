// Declarative native CLI detection & credential-mtime metadata for registered harnesses.
// Zero third-party dependencies. Credential paths are ONLY stat()'d for mtime/size fingerprinting — never read.
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { findExecutable, pathDirs } from './cli-process.mjs'
import { hermesHomes } from '../core/credential-paths.mjs'

function isRegularFile(p) {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

function fileStamp(p) {
  try {
    const st = statSync(p)
    if (!st.isFile()) return ''
    return `${Math.floor(st.mtimeMs)}:${st.size}`
  } catch {
    return ''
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
    discovery: 'acp-session',
    authFiles: ({ env, home, platform }) => {
      const bases = platform === 'win32' && !env.HERMES_HOME
        ? hermesHomes({ env, home, platform }) : [env?.HERMES_HOME || join(home, '.hermes')]
      return bases.flatMap(base => [join(base, 'config.yaml'), join(base, '.env'), join(base, 'auth.json')])
    },
  }),
  'kimi-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_KIMI_BIN',
    commands: Object.freeze(['kimi']),
    homeDirs: Object.freeze([['.kimi-code', 'bin']]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-session',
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
    discovery: 'acp-session',
    authFiles: ({ home }) => [join(home, '.augment', 'session.json')],
  }),
  'cline-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_CLINE_BIN',
    commands: Object.freeze(['cline']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-session',
    authFiles: ({ env, home }) => [
      env?.CLINE_PROVIDER_SETTINGS_PATH || join(env?.CLINE_DATA_DIR || join(env?.CLINE_DIR || join(home, '.cline'), 'data'), 'settings', 'providers.json'),
    ],
  }),
  'qwen-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_QWEN_BIN',
    commands: Object.freeze(['qwen']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-session',
    authFiles: ({ home }) => [join(home, '.qwen', 'oauth_creds.json')],
  }),
  'dsh-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_DSH_BIN',
    commands: Object.freeze(['dsh']),
    nativeReplacesNpx: true,
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-session',
    authFiles: ({ env, home }) => [join(env?.DSH_HOME || join(home, '.dsh'), '.credentials.yaml')],
  }),
  'devin-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_DEVIN_BIN',
    commands: Object.freeze(['devin']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-session',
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
    discovery: 'acp-session',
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

/**
 * Deterministic metadata-only fingerprint of credential files associated with `manifest`.
 * Never reads file bytes or includes secrets.
 */
export function authFingerprintFor(manifest, { env = process.env, home = homedir(), platform = process.platform } = {}) {
  const spec = detectSpecFor(manifest)
  if (!spec?.authFiles) return ''
  const files = spec.authFiles({ env, home, platform }).filter(Boolean)
  return files.map((p, i) => `${i}=${fileStamp(p)}`).join('|')
}
