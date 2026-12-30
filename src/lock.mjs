// Single-instance dataDir lock (G22): atomic O_EXCL lockfile with live-PID detection and stale-lock recovery.
//
// Invariant: at most one kernel process may hold a given dataDir at a time. Two hosts sharing one dataDir
// would double-dispatch plugin actions and contend on SQLite state. `--doctor` and `--init` never acquire it.
import { randomUUID } from 'node:crypto'
import {
  linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'

export const LOCK_FILENAME = 'kernel.lock'

/** Probe whether a positive integer PID currently exists in the OS process table. */
export function isProcessAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (err) {
    // EPERM means the process exists (owned by another user); ESRCH means no such process.
    return err?.code === 'EPERM'
  }
}

/** Read and parse a lockfile; returns null when missing or not valid JSON. */
export function readLockFile(lockPath) {
  try {
    return parseLock(readFileSync(lockPath, 'utf8'))
  } catch {
    return null
  }
}

function parseLock(raw) {
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

const fileIdentity = path => lstatSync(path, { bigint: true, throwIfNoEntry: false })
const sameFile = (a, b) => b && a.dev === b.dev && a.ino === b.ino

// Publish a *non-empty* directory in one rename. Neither rename over a non-empty
// directory nor rmdir of one can succeed. A delayed cleaner can only unlink the
// exact entry it observed, never the next owner's (even when the PID is reused).
function dropGuard(path, entry) {
  if (entry) {
    try { unlinkSync(join(path, entry)) } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
  }
  try { rmdirSync(path) } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err
  }
}

function claimGuard(dir, lockPath, payload, releasing = false) {
  const guard = lockPath + '.guard'
  const entry = `${process.pid}.${randomUUID()}`
  const draft = `${guard}.${entry}.tmp`
  mkdirSync(draft, { mode: 0o700 })
  try {
    writeFileSync(join(draft, entry), payload, { mode: 0o600, flag: 'wx' })
    const until = performance.now() + 5_000
    for (;;) {
      try {
        renameSync(draft, guard)
        return { file: join(guard, entry), drop: () => dropGuard(guard, entry) }
      } catch (err) {
        if (!['EEXIST', 'ENOTEMPTY', 'EACCES', 'EPERM'].includes(err.code)) throw err
        let entries
        try { entries = readdirSync(guard) } catch (readErr) {
          if (readErr.code === 'ENOENT' && performance.now() < until) continue
          throw err
        }
        const owner = /^(\d+)\.[0-9a-f-]{36}$/.exec(entries[0])
        if (performance.now() < until) {
          if (!entries.length || (entries.length === 1 && owner && !isProcessAlive(Number(owner[1])))) {
            dropGuard(guard, entries[0])
            continue
          }
          // A probe may briefly be inspecting our live lock. Give it time to leave.
          if (releasing && owner) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
            continue
          }
        }
        throw makeLockedError(dir, lockPath, readLockFile(lockPath))
      }
    }
  } catch (err) {
    dropGuard(draft, entry)
    throw err
  }
}

function makeLockedError(dir, lockPath, holder) {
  const pidLabel = holder?.pid ? `pid ${holder.pid}` : 'another process'
  return Object.assign(
    new Error(`KERNEL_DATADIR_LOCKED: dataDir ${dir} is already held by ${pidLabel} (${lockPath})`),
    {
      code: 'KERNEL_DATADIR_LOCKED',
      dataDir: dir,
      lockPath,
      holderPid: holder?.pid ?? null,
      acquiredAt: holder?.acquiredAt ?? null,
    },
  )
}

/**
 * Acquire an exclusive lockfile inside `dataDir` using `O_CREAT | O_EXCL | O_WRONLY`.
 * - Live holder PID -> throws Error with `code: 'KERNEL_DATADIR_LOCKED'`.
 * - Dead holder PID or corrupt stale lock -> cleans up and atomically re-acquires.
 *
 * @param {string} dataDir
 * @param {{ filename?: string, pid?: number, lease?: string, isAlive?: (pid: number, holder: object) => boolean }} [opts]
 * @returns {{ lockPath: string, dataDir: string, pid: number, token: string, acquiredAt: string, recoveredStale: object|null, release: () => void }}
 */
export function acquireDataDirLock(dataDir, { filename = LOCK_FILENAME, pid = process.pid, lease, isAlive = isProcessAlive } = {}) {
  if (!dataDir) throw new Error('acquireDataDirLock: dataDir is required')
  const dir = resolve(String(dataDir))
  mkdirSync(dir, { recursive: true })
  const lockPath = join(dir, filename)
  const token = randomUUID()
  const acquiredAt = new Date().toISOString()
  const payload = JSON.stringify({ pid, acquiredAt, token, dataDir: dir, lease }, null, 2) + '\n'
  // An ordinary probe of a live owner need not compete with its release.
  const previous = fileIdentity(lockPath)
  let raw
  let recoveredStale = null
  if (previous) {
    try { raw = readFileSync(lockPath, 'utf8') } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
    if (raw !== undefined) {
      const holder = parseLock(raw)
      const holderPid = Number(holder?.pid)
      const validPid = Number.isInteger(holderPid) && holderPid > 0
      if (validPid && isAlive(holderPid, holder)) {
        throw makeLockedError(dir, lockPath, { ...holder, pid: holderPid })
      }
      recoveredStale = {
        pid: validPid ? holderPid : null,
        acquiredAt: typeof holder?.acquiredAt === 'string' ? holder.acquiredAt : null,
        reason: validPid ? 'dead-pid' : 'corrupt',
      }
    }
  }

  // Serialize every change to the shared name, including release. Revalidate
  // the snapshot *inside* the guard, even for a truncated file with no token.
  const guard = claimGuard(dir, lockPath, payload)
  let identity
  try {
    identity = fileIdentity(guard.file)
    if (recoveredStale) {
      if (!sameFile(previous, fileIdentity(lockPath)) || readFileSync(lockPath, 'utf8') !== raw) {
        throw makeLockedError(dir, lockPath, readLockFile(lockPath))
      }
      unlinkSync(lockPath)
    }
    linkSync(guard.file, lockPath)
  } catch (err) {
    if (err.code === 'EEXIST') throw makeLockedError(dir, lockPath, readLockFile(lockPath))
    throw err
  } finally { guard.drop() }

  let released = false
  return {
    lockPath, dataDir: dir, pid, token, acquiredAt, recoveredStale,
    release() {
      if (released || !sameFile(identity, fileIdentity(lockPath))) return
      const cleanup = claimGuard(dir, lockPath, '', true)
      try {
        if (readLockFile(lockPath)?.token === token && sameFile(identity, fileIdentity(lockPath))) {
          unlinkSync(lockPath)
        }
        released = true
      } catch (err) {
        if (err.code !== 'ENOENT') throw err
      } finally { cleanup.drop() }
    },
  }
}
