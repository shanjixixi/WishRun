// #158 Installed version of a CLI the kernel launches from this host (status.installedVersion), from `<binary> --version`.
//
// The manifest `version` of a launch-only harness is a record: the kernel runs whatever CLI the host has. The version
// shown must come from that binary. Not from the ACP handshake either: agentInfo is the running process's own report
// (Hermes said 1.0.0 with 1.0.4 installed, Devin 0.0.0-dev, the dsh ACP plugin 0.0.1).
//   • one read per binary identity (real path, device, inode, size, mtime, ctime), in the background; looking a
//     version up never spawns, so get-state stays synchronous;
//   • a replaced binary has a new identity: its predecessor's version is no longer shown and a new read starts;
//   • a failed or unparseable read records '' for that identity (never a guess, never the old version) and is retried
//     after CLI_VERSION_RETRY_MS or on a manual refresh;
//   • an answer counts only if the binary still has the identity it had when the read started;
//   • a manual refresh re-reads, showing the version of an unchanged binary until the new answer arrives.
// Not read here: Hermes (its install stamp, ./hermes-version.mjs) and npx/uvx distributions, which run their pin.
// #229 Read as well: the CLI an ACP wrapper is told to run on this host (cliCompanionVersionTarget), under its own key.
import { realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execCli } from './cli-process.mjs'

export const CLI_VERSION_TIMEOUT_MS = 6000
export const CLI_VERSION_RETRY_MS = 10 * 60 * 1000
const MAX_OUTPUT_BYTES = 16 * 1024

const entries = new Map() // harness id -> { key, version, at, stale }
const pending = new Map() // harness id -> { key, promise }

/** Forget every recorded version and every read in flight (tests). */
export function clearCliVersionCache() {
  entries.clear()
  pending.clear()
}

/** Cache key of the CLI a harness's ACP wrapper is told to run (#229 follow.companion). */
export const companionVersionId = id => `${String(id || '')}#companion`

/** Manual refresh of one harness id ('' = all): read again; an unchanged binary keeps its version until the answer. */
export function refreshCliVersions(id = '') {
  for (const [hid, entry] of entries) if (!id || hid === id || hid === companionVersionId(id)) entry.stale = true
}

function identity(path) {
  try {
    const real = realpathSync.native(path)
    const st = statSync(real, { bigint: true })
    if (!st.isFile()) return ''
    return JSON.stringify([real, ...[st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].map(String)])
  } catch { return '' }
}

const STRICT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?(?:\+[0-9A-Za-z][0-9A-Za-z.-]*)?$/

/** First semantic version in the CLI's answer (stdout before stderr), or ''. `devin 3000.17.16 (fd34…)` → 3000.17.16. */
export function parseCliVersion(stdout = '', stderr = '') {
  for (const text of [stdout, stderr]) {
    const plain = String(text || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // Not a prefix of a longer number: 1.2.3.4 or 1.2.34 is no 1.2.3.
    for (const m of plain.matchAll(/(?<![\w.])v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z][0-9A-Za-z.+-]*)?)(?!\.?\d)/g)) {
      const version = m[1].replace(/[.+-]+$/, '')
      if (version.length <= 80 && STRICT.test(version)) return version
    }
  }
  return ''
}

/** The version recorded for the binary at `path` (harness `id`); '' while unknown, unreadable or replaced. Never spawns. */
export function cliInstallVersion(id, path) {
  const key = identity(path)
  const entry = key ? entries.get(String(id || '')) : null
  return entry?.key === key ? entry.version : ''
}

/**
 * The binary whose `--version` is this harness's installed version, from its status row: only a CLI the kernel
 * launches from this host (status.via === 'launch'). null for Hermes, an npx/uvx pin, or a missing binary.
 */
export function cliVersionTarget(manifest, status) {
  if (!manifest?.id || manifest.id === 'hermes-acp' || status?.via !== 'launch' || !status.installed || !status.binaryPath) return null
  const declared = manifest._meta?.['infinite-code']?.streamJson?.versionArgs
  return { id: manifest.id, path: status.binaryPath, args: Array.isArray(declared) && declared.length ? [...declared] : ['--version'] }
}

/**
 * #229 The companion CLI of an ACP wrapper (status.follow.companion: the local `claude` handed to claude-agent-acp,
 * `codex` handed to codex-acp): its `--version` is what the harness runs. null without one.
 */
export function cliCompanionVersionTarget(manifest, status) {
  const path = status?.installed ? String(status.follow?.companion?.path || '') : ''
  if (!manifest?.id || !path) return null
  return { id: companionVersionId(manifest.id), path, args: ['--version'] }
}

function readVersion(exec, path, args, { env, cwd, timeoutMs }) {
  return new Promise(resolve => {
    try {
      const child = exec(path, args, { cwd, env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true },
        (err, stdout, stderr) => resolve(err ? '' : parseCliVersion(stdout, stderr)))
      // A CLI that reads stdin instead of answering gets EOF, not a hang until the timeout.
      child?.stdin?.end?.()
    } catch { resolve('') }
  })
}

/**
 * Start one background read of `path` for harness `id`, unless its current binary is already known (and not due for a
 * retry or a refresh) or is being read. Returns null when nothing started; otherwise a promise of whether the version
 * shown for this harness changed.
 */
export function requestCliVersion(id, path, {
  args = ['--version'], env = process.env, cwd = tmpdir(), timeoutMs = CLI_VERSION_TIMEOUT_MS,
  retryMs = CLI_VERSION_RETRY_MS, now = Date.now, exec = execCli,
} = {}) {
  const hid = String(id || '')
  const key = identity(path)
  if (!hid || !key) return null
  const known = entries.get(hid)
  if (known?.key === key && !known.stale && (known.version || now() - known.at < retryMs)) return null
  if (pending.get(hid)?.key === key) return null
  const promise = readVersion(exec, path, [...args], { env, cwd, timeoutMs }).then(version => {
    if (pending.get(hid)?.promise !== promise) return false // cleared meanwhile
    pending.delete(hid)
    // The answer belongs to the binary that gave it; a replaced binary is read again on the next request.
    if (identity(path) !== key) return false
    const prev = entries.get(hid)
    const shown = prev?.key === key ? prev.version : ''
    entries.set(hid, { key, version, at: now(), stale: false })
    return version !== shown
  })
  pending.set(hid, { key, promise })
  return promise
}
