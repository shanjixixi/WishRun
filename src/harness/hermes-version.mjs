import { createHash } from 'node:crypto'
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { readDiscoveryFile } from './detect-specs.mjs'

// Keep only the current installation. Neither the profile nor the running ACP
// process identifies the CLI that the next launch will use.
let launcherCache, stampCache
export function clearHarnessVersionCache() {
  launcherCache = stampCache = undefined
}

function identity(path, st) {
  // Renaming an unchanged file away and back changes ctime alone.
  return JSON.stringify([path, ...[st.dev, st.ino, st.size, st.mtimeNs].map(String)])
}

// Some installers put a two-line forwarding script on PATH. Accept only a
// literal absolute exec target with argument forwarding. Never evaluate shell.
function launcher(path) {
  const real = realpathSync.native(path)
  const st = statSync(real, { bigint: true })
  const key = identity(real, st)
  if (launcherCache?.key === key && launcherCache.ctime === st.ctimeNs) return launcherCache
  let target = real
  if (st.isFile() && st.size <= 4096n) {
    const script = readDiscoveryFile(real)?.toString('utf8') || ''
    const match = /^#!\/bin\/(?:ba)?sh\r?\nexec (?:"([^"$`\\]+)"|(\/[\w./+-]+)) "\$@"\s*$/.exec(script)
    const command = match?.[1] || match?.[2]
    if (command && isAbsolute(command)) target = command
  }
  launcherCache = { key, target, ctime: st.ctimeNs }
  return launcherCache
}

function installation(path) {
  const { key, target, ctime } = launcher(path)
  let id = key
  try {
    const binary = realpathSync.native(target)
    const executable = statSync(binary, { bigint: true })
    if (!executable.isFile()) return { id }
    id += identity(binary, executable)
    const bin = dirname(binary)
    if (basename(bin) !== 'bin' || !/^hermes(?:\.exe|\.cmd)?$/i.test(basename(binary))) return { id }
    const root = dirname(bin)
    const tree = ['.hermes', 'venv', '.venv'].includes(basename(root)) && basename(dirname(root)) === 'hermes-agent'
      ? dirname(root) : join(root, 'hermes-agent')
    const realTree = realpathSync.native(tree)
    const dir = statSync(realTree, { bigint: true })
    id += JSON.stringify([realTree, String(dir.dev), String(dir.ino)])
    const stamp = join(realTree, 'install-stamp.json')
    const meta = lstatSync(stamp, { bigint: true })
    if (!meta.isFile()) return { id }
    id += identity(stamp, meta)
    return { id, stamp: meta.size <= 65536n ? stamp : '', versionKey: `${id}:${ctime}:${executable.ctimeNs}:${meta.ctimeNs}` }
  } catch { return { id } } // Standalone CLI or installation in progress.
}

export function hermesBinaryId(path) {
  try { return createHash('sha256').update(installation(path).id).digest('hex') } catch { return '' }
}

export function hermesInstallVersion(path) {
  try {
    const { stamp, versionKey: id } = installation(path)
    if (!stamp) return ''
    if (stampCache?.id === id) return stampCache.version
    const record = JSON.parse(readDiscoveryFile(stamp))
    const version = [record?.displayVersion, record?.baseVersion].find(value =>
      typeof value === 'string' && value.length <= 80 && /^v?\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(value))?.replace(/^v/, '') || ''
    stampCache = { id, version }
    return version
  } catch { return '' }
}
