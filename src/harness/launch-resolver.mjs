// #229 What the next launch of a harness runs on this host, and which installation that is.
//
// One resolver for the adapter (what to spawn), the status rows (what to show), discovery (what to probe and when to
// probe again) and doctor. Before #229 each of them derived the launch on its own, the ACP adapter once per kernel
// start, and an npx distribution always ran the version pinned in harness.json.
//
// Rules, in order (follow = true, the default):
//   • launch-only harness (Hermes, Kimi, Antigravity, Devin): the CLI found on this host, as before;
//   • npx/uvx distribution whose manifest names local commands (`_meta["infinite-code"].follow.commands`): the first
//     of them installed on this host runs with the distribution's args; the pin is the fallback when none is;
//   • a manifest with `follow.companion` (an ACP wrapper around another CLI: claude-agent-acp around Claude Code,
//     codex-acp around Codex): the CLI installed on this host is handed to the wrapper through the env variable the
//     wrapper documents, instead of the copy bundled with the wrapper. A value already present in the environment is
//     the user's explicit choice and is kept.
// `identity` names the installation(s) the launch resolves to (./install-identity.mjs, Hermes: its install stamp
// chain). It is '' while the local command cannot be resolved (not installed, or mid-replacement).
// INFINITE_CODE_FOLLOW_LOCAL=0 restores the pre-#229 resolution: pins run as pinned, no companion env, no identity.
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { detectSpecFor, resolveNativeBinary } from './detect-specs.mjs'
import { hermesBinaryId, hermesInstallVersion } from './hermes-version.mjs'
import { installIdentity } from './install-identity.mjs'

const META_KEY = 'infinite-code'

/** False only for an explicit off value of INFINITE_CODE_FOLLOW_LOCAL (0 / false / off / no). */
export function followLocalEnabled(env = process.env) {
  return !['0', 'false', 'off', 'no'].includes(String(env?.INFINITE_CODE_FOLLOW_LOCAL ?? '').trim().toLowerCase())
}

const PIN_RE = /^(.*?)(?:@|==)(\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?)$/
const pinVersion = pkg => PIN_RE.exec(String(pkg || ''))?.[2] || ''

const pinName = pkg => PIN_RE.exec(String(pkg || ''))?.[1].replace(/\[[^\]]*\]$/, '') || ''

// A command of the detect spec is the harness's own CLI: it keeps its override variable, home directories and
// desktop copies. Any other name (the bin of an ACP wrapper package) is looked up on PATH and the global bin
// directories, and counts only as the bin of `packageName`: another product may ship a command of the same name.
function localCommand(manifest, name, opts, packageName = '') {
  const lookup = withoutNpxCache(opts)
  const spec = detectSpecFor(manifest)
  if (spec?.commands?.includes(name)) {
    const hit = resolveNativeBinary(manifest, lookup)
    return hit.found && hit.path && !NPX_CACHE.test(installIdentity(hit.path).real) ? { path: hit.path, name: hit.command || name } : null
  }
  const hit = resolveNativeBinary({}, { ...lookup, fallbackCommand: name })
  if (!hit.found || !hit.path) return null
  const found = installIdentity(hit.path)
  return packageName && found.packageName === packageName && !NPX_CACHE.test(found.real) ? { path: hit.path, name } : null
}

// An npx cache is not an installation on this host: npx fills and prunes it by itself, and it holds exactly what a
// pin downloaded (the ACP wrapper and the CLI bundled with it). A kernel started from a shell that npx prepared has
// that cache's .bin directory first on PATH; following it would follow the pin.
const NPX_CACHE = /[\\/]_npx[\\/]/
function withoutNpxCache(opts) {
  const sep = opts.platform === 'win32' ? ';' : ':'
  const raw = opts.PATH === undefined ? String(opts.env?.PATH ?? opts.env?.Path ?? '') : String(opts.PATH)
  const kept = raw.split(sep).filter(dir => dir && !NPX_CACHE.test(`${dir}/`))
  return { ...opts, PATH: kept.join(sep), includeExtraDirs: opts.includeExtraDirs ?? opts.PATH === undefined }
}

function identityOf(manifest, path) {
  if (manifest?.id === 'hermes-acp') return { id: hermesBinaryId(path), version: hermesInstallVersion(path) }
  const found = installIdentity(path)
  return { id: found.id, version: found.version }
}

/**
 * @param {object} manifest validated harness.json
 * @param {{ env?: object, PATH?: string, home?: string, platform?: string, includeExtraDirs?: boolean, follow?: boolean }} [opts]
 * @returns {{
 *   via: 'launch'|'npx'|'uvx'|'binary'|'', source: 'local'|'pin'|'none', follow: boolean,
 *   command: string, name: string, args: string[], env: Record<string,string>, binaryPath: string, found: boolean, package: string,
 *   identity: string, version: string, pinnedVersion: string,
 *   companion: null | { env: string, path: string, explicit: boolean, identity: string, version: string },
 * }}
 */
export function resolveHarnessLaunch(manifest, {
  env = process.env, PATH, home = homedir(), platform = process.platform, includeExtraDirs, follow = followLocalEnabled(env),
} = {}) {
  const lookup = { env, PATH, home, platform, ...(includeExtraDirs === undefined ? {} : { includeExtraDirs }) }
  const meta = manifest?._meta?.[META_KEY] || {}
  const declared = meta.follow || {}
  const spec = detectSpecFor(manifest)
  const out = {
    via: '', source: 'none', follow, command: '', name: '', args: [], env: {}, binaryPath: '', found: false, package: '',
    identity: '', version: '', pinnedVersion: '', companion: null,
  }
  const dist = manifest?.distribution || {}
  const kind = dist.npx?.package ? 'npx' : dist.uvx?.package ? 'uvx' : ''
  if (manifest?.launch?.command) {
    const native = resolveNativeBinary(manifest, { ...lookup, fallbackCommand: manifest.launch.command })
    Object.assign(out, {
      via: 'launch', source: 'local', command: native.found && native.path ? native.path : manifest.launch.command,
      name: native.command || manifest.launch.command,
      args: [...(manifest.launch.args || [])], env: { ...(manifest.launch.env || {}) },
      binaryPath: native.found ? native.path || '' : '', found: Boolean(native.found),
    })
  } else if (kind) {
    const d = dist[kind]
    // Before #229 only a harness whose detect spec said so (dsh) ran its local CLI in place of the pin.
    const names = follow ? (Array.isArray(declared.commands) ? declared.commands : []) : (spec?.nativeReplacesNpx ? spec.commands : [])
    let local = null
    for (const name of names) { local = localCommand(manifest, name, lookup, pinName(d.package)); if (local) break }
    out.pinnedVersion = pinVersion(d.package)
    if (local) {
      Object.assign(out, { via: 'launch', source: 'local', command: local.path, name: local.name, args: [...(d.args || [])], env: { ...(d.env || {}) }, binaryPath: local.path, found: true })
    } else {
      Object.assign(out, {
        via: kind, source: 'pin', command: kind, name: kind, args: kind === 'npx' ? ['-y', d.package, ...(d.args || [])] : [d.package, ...(d.args || [])],
        env: { ...(d.env || {}) }, package: d.package, version: out.pinnedVersion,
      })
    }
  } else if (dist.binary) {
    out.via = 'binary'
    return out
  } else return out

  const parts = [out.via, out.source]
  if (out.source === 'local') {
    const found = out.found ? identityOf(manifest, out.binaryPath) : { id: '', version: '' }
    if (!found.id) return out // not installed, or being replaced right now
    out.version = found.version
    parts.push(found.id)
  } else parts.push(`pin:${out.package}`)

  const companion = follow && declared.companion?.env ? declared.companion : null
  if (companion) {
    const explicit = String(env?.[companion.env] || '').trim()
    let path = explicit
    if (!path) for (const name of companion.commands || []) { path = localCommand(manifest, name, lookup)?.path || ''; if (path) break }
    if (path) {
      const found = installIdentity(path)
      // A named companion that does not resolve is still passed on: the wrapper reports it in its own words.
      out.companion = { env: companion.env, path, explicit: Boolean(explicit), identity: found.id, version: found.version }
      out.env = { ...out.env, [companion.env]: path }
      parts.push(`${companion.env}=${found.id || `unresolved:${path}`}`)
    } else parts.push(`${companion.env}=`)
  }
  if (!follow) return out // pre-#229: nothing is followed, so nothing is compared
  out.identity = createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  return out
}
