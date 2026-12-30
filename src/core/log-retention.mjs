// #59 kernel log files (<KERNEL_HOME>/logs): capacity view + size-based rotation.
// Every JSONL log the kernel writes (ACP / stream-json frame logs, mcp-calls, runtime-faults) is appended with
// appendFileSync(path) per line, so renaming a file is safe while the kernel runs: the next line creates a new file.
// Files held open by someone else (launchd's kernel.out.log / kernel.err.log) are listed but never renamed.
// #150: capLogFiles enforces a hard total for the JSONL family. Age only ever expires rotated generations (*.jsonl.1):
// a current *.jsonl is never deleted for being old; it leaves only through rotation (by size or by the cap).
import { lstatSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

export const DEFAULT_LOG_ROTATE_BYTES = 50 * 1024 * 1024
export const DEFAULT_LOG_MAX_TOTAL_BYTES = 256 * 1024 * 1024
const ROTATABLE = /\.jsonl$/
const ROTATED = /\.jsonl\.1$/

/** { dir, files: [{ name, bytes, mtime }] (largest first), totalBytes }; a missing / unset dir reads as empty. */
export function logDirStats(dir) {
  const out = { dir: dir || '', files: [], totalBytes: 0 }
  if (!dir) return out
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (!e.isFile()) continue
    try {
      const st = statSync(join(dir, e.name))
      out.files.push({ name: e.name, bytes: st.size, mtime: Math.round(st.mtimeMs) })
      out.totalBytes += st.size
    } catch {}
  }
  out.files.sort((a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : 1))
  return out
}

// name -> { bytes, mtime } of the JSONL family (*.jsonl and *.jsonl.1) in `dir`.
function jsonlFiles(dir) {
  const files = new Map()
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return files }
  for (const e of entries) {
    if (!e.isFile() || !(ROTATABLE.test(e.name) || ROTATED.test(e.name))) continue
    try {
      const st = statSync(join(dir, e.name))
      files.set(e.name, { bytes: st.size, mtime: st.mtimeMs })
    } catch {}
  }
  return files
}

/**
 * Rotate every *.jsonl over maxBytes to <name>.1 (one generation kept: an older .1 is replaced), and delete *.jsonl.1
 * files older than retentionDays (unless this round's rotation replaces them anyway). The plan is made from one
 * listing before anything changes, so a dry run reports exactly what a real run does. Never throws for one file.
 */
export function rotateLogFiles({ dir, maxBytes = DEFAULT_LOG_ROTATE_BYTES, retentionDays = 30, now = Date.now(), dryRun = false } = {}) {
  const res = { dir: dir || '', maxBytes, dryRun: Boolean(dryRun), rotated: [], deleted: [], errors: [] }
  if (!dir) return res
  const files = jsonlFiles(dir)
  const cutoff = now - Math.max(1, Number(retentionDays) || 30) * 24 * 60 * 60 * 1000
  const rotate = [...files].filter(([n, f]) => ROTATABLE.test(n) && f.bytes > maxBytes).map(([n]) => n).sort()
  const replaced = new Set(rotate.map(n => `${n}.1`))
  const expire = [...files].filter(([n, f]) => ROTATED.test(n) && f.mtime < cutoff && !replaced.has(n)).map(([n]) => n).sort()
  for (const name of rotate) {
    const p = join(dir, name)
    try {
      if (!dryRun) renameSync(p, `${p}.1`)
      const prev = files.get(`${name}.1`)
      res.rotated.push({ name, bytes: files.get(name).bytes, ...(prev ? { replacedBytes: prev.bytes } : {}) })
    } catch (err) {
      res.errors.push({ name, error: String(err?.message || err) })
    }
  }
  for (const name of expire) {
    try {
      if (!dryRun) unlinkSync(join(dir, name))
      res.deleted.push({ name, bytes: files.get(name).bytes })
    } catch (err) {
      res.errors.push({ name, error: String(err?.message || err) })
    }
  }
  return res
}

/**
 * One round of log hygiene — size rotation + expiry, then the hard cap on the state after that rotation — as the
 * kernel sweep and the read-only report (scripts/hygiene-report.mjs) both run it, so their plans cannot drift.
 * Returns the rotateLogFiles result with the capLogFiles result under `cap`.
 */
export function logHygiene({ dir, maxBytes = DEFAULT_LOG_ROTATE_BYTES, retentionDays = 30, maxTotalBytes = DEFAULT_LOG_MAX_TOTAL_BYTES, now = Date.now(), dryRun = false } = {}) {
  // Never turn a linked logs directory into a new deletion root. Report an unreadable root as a failure.
  const root = dir && lstatSync(dir, { throwIfNoEntry: false })
  if (root && !root.isDirectory()) {
    return {
      ...rotateLogFiles({ maxBytes, dryRun }), cap: capLogFiles({ maxTotalBytes, dryRun }),
      error: 'unsafe-log-directory',
    }
  }
  const rotated = rotateLogFiles({ dir, maxBytes, retentionDays, now, dryRun })
  return { ...rotated, cap: capLogFiles({ dir, maxTotalBytes, dryRun, after: rotated }) }
}

/**
 * Hard cap on the JSONL family (*.jsonl + *.jsonl.1) of a log dir; every other file (launchd's *.log, scripts) is
 * never touched. Over the cap: rotated generations are deleted oldest first; if the live files alone are still over
 * it, they are rotated (largest first) and the rotated copy deleted until the total fits — the writers append by
 * path and simply start a new file. `after` (a rotateLogFiles result of the same round) is replayed on the listing
 * under dryRun, so the plan matches a real run. `overCap` stays true only when a file operation failed.
 */
export function capLogFiles({ dir, maxTotalBytes = DEFAULT_LOG_MAX_TOTAL_BYTES, dryRun = false, after = null } = {}) {
  const cap = Math.max(1, Number(maxTotalBytes) || DEFAULT_LOG_MAX_TOTAL_BYTES)
  const res = { dir: dir || '', maxTotalBytes: cap, dryRun: Boolean(dryRun), totalBefore: 0, totalAfter: 0, rotated: [], deleted: [], errors: [], overCap: false }
  if (!dir) return res
  const files = jsonlFiles(dir)
  if (dryRun && after) {
    for (const d of after.deleted || []) files.delete(d.name)
    for (const r of after.rotated || []) {
      const cur = files.get(r.name)
      if (!cur) continue
      files.set(`${r.name}.1`, cur)
      files.delete(r.name)
    }
  }
  for (const f of files.values()) res.totalBefore += f.bytes
  let total = res.totalBefore
  const generations = [...files].filter(([n]) => ROTATED.test(n)).sort((a, b) => a[1].mtime - b[1].mtime || (a[0] < b[0] ? -1 : 1))
  for (const [name, f] of generations) {
    if (total <= cap) break
    try {
      if (!dryRun) unlinkSync(join(dir, name))
      total -= f.bytes
      res.deleted.push({ name, bytes: f.bytes })
    } catch (err) {
      res.errors.push({ name, error: String(err?.message || err) })
    }
  }
  const live = [...files].filter(([n]) => ROTATABLE.test(n)).sort((a, b) => b[1].bytes - a[1].bytes || (a[0] < b[0] ? -1 : 1))
  for (const [name, f] of live) {
    if (total <= cap) break
    const p = join(dir, name)
    try {
      if (!dryRun) {
        renameSync(p, `${p}.1`)
        unlinkSync(`${p}.1`)
      }
      total -= f.bytes
      res.rotated.push({ name, bytes: f.bytes })
      res.deleted.push({ name: `${name}.1`, bytes: f.bytes, reason: 'cap' })
    } catch (err) {
      res.errors.push({ name, error: String(err?.message || err) })
    }
  }
  res.totalAfter = total
  res.overCap = total > cap
  return res
}
