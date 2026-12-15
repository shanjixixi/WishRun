// Single-instance dataDir lock (G22): atomic O_EXCL lockfile with live-PID detection and stale-lock recovery.
//
// Invariant: at most one kernel process may hold a given dataDir at a time. Two hosts sharing one dataDir
// would double-dispatch plugin actions and contend on SQLite state. `--doctor` and `--init` never acquire it.
import { randomUUID } from 'node:crypto'
import { closeSync, constants, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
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
  let raw
  try {
    raw = readFileSync(lockPath, 'utf8')
  } catch {
    return null
  }
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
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
 * @param {{ filename?: string, pid?: number, isAlive?: (pid: number) => boolean }} [opts]
 * @returns {{ lockPath: string, dataDir: string, pid: number, token: string, acquiredAt: string, recoveredStale: object|null, release: () => void }}
 */
export function acquireDataDirLock(dataDir, { filename = LOCK_FILENAME, pid = process.pid, isAlive = isProcessAlive } = {}) {
  if (!dataDir) throw new Error('acquireDataDirLock: dataDir is required')
  const dir = resolve(String(dataDir))
  mkdirSync(dir, { recursive: true })
  const lockPath = join(dir, filename)
  const token = randomUUID()
  const acquiredAt = new Date().toISOString()
  const payload = JSON.stringify({ pid, acquiredAt, token, dataDir: dir }, null, 2) + '\n'

  let recoveredStale = null
  const maxAttempts = 4

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let fd = null
    const tmpPath = join(dir, `.${filename}.${pid}.${token.slice(0, 8)}.${attempt}.tmp`)
    try {
      // Write full JSON to a unique temp file before linking atomically so concurrent callers never observe a 0-byte lockfile.
      fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
      writeSync(fd, payload, 0, 'utf8')
      closeSync(fd)
      fd = null
      linkSync(tmpPath, lockPath)
      try { unlinkSync(tmpPath) } catch {}
      let released = false
      return {
        lockPath,
        dataDir: dir,
        pid,
        token,
        acquiredAt,
        recoveredStale,
        release() {
          if (released) return
          released = true
          try {
            const current = readLockFile(lockPath)
            if (current && current.token === token) {
              unlinkSync(lockPath)
            }
          } catch (err) {
            if (err?.code !== 'ENOENT') throw err
          }
        },
      }
    } catch (err) {
      if (fd !== null) {
        try { closeSync(fd) } catch {}
      }
      try { unlinkSync(tmpPath) } catch {}
      if (err?.code !== 'EEXIST') throw err

      let raw
      try {
        raw = readFileSync(lockPath, 'utf8')
      } catch (readErr) {
        // The holder released between openSync and readFileSync; retry atomic create.
        if (readErr?.code === 'ENOENT') continue
        throw readErr
      }

      let holder = null
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object') holder = parsed
      } catch {
        holder = null
      }

      const holderPid = Number(holder?.pid)
      if (Number.isInteger(holderPid) && holderPid > 0 && isAlive(holderPid)) {
        throw makeLockedError(dir, lockPath, { ...holder, pid: holderPid })
      }

      // Stale lock (holder process exited without cleanup or lockfile was truncated/corrupted).
      // Verify file content has not changed before unlinking so we do not remove a newer holder's lock.
      try {
        const currentRaw = readFileSync(lockPath, 'utf8')
        if (currentRaw !== raw) continue
        recoveredStale = {
          pid: Number.isInteger(holderPid) && holderPid > 0 ? holderPid : null,
          acquiredAt: typeof holder?.acquiredAt === 'string' ? holder.acquiredAt : null,
          reason: Number.isInteger(holderPid) && holderPid > 0 ? 'dead-pid' : 'corrupt',
        }
        unlinkSync(lockPath)
      } catch (cleanupErr) {
        if (cleanupErr?.code === 'ENOENT') continue
        throw cleanupErr
      }
    }
  }

  throw makeLockedError(dir, lockPath, readLockFile(lockPath))
}
