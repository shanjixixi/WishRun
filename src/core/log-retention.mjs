// #59 kernel log files (<KERNEL_HOME>/logs): capacity view + size-based rotation.
// Every JSONL log the kernel writes (ACP / stream-json frame logs, mcp-calls, runtime-faults) is appended with
// appendFileSync(path) per line, so renaming a file is safe while the kernel runs: the next line creates a new file.
// Files held open by someone else (launchd's kernel.out.log / kernel.err.log) are listed but never renamed.
import { readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

export const DEFAULT_LOG_ROTATE_BYTES = 50 * 1024 * 1024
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

/**
 * Rotate every *.jsonl over maxBytes to <name>.1 (one generation kept: an older .1 is replaced), and delete
 * *.jsonl.1 files whose mtime is older than retentionDays. Returns what it did; never throws for a single file.
 */
export function rotateLogFiles({ dir, maxBytes = DEFAULT_LOG_ROTATE_BYTES, retentionDays = 30, now = Date.now() } = {}) {
  const res = { dir: dir || '', maxBytes, rotated: [], deleted: [], errors: [] }
  if (!dir) return res
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return res }
  const cutoff = now - Math.max(1, Number(retentionDays) || 30) * 24 * 60 * 60 * 1000
  for (const e of entries) {
    if (!e.isFile()) continue
    const p = join(dir, e.name)
    try {
      const st = statSync(p)
      if (ROTATABLE.test(e.name) && st.size > maxBytes) {
        renameSync(p, `${p}.1`)
        res.rotated.push({ name: e.name, bytes: st.size })
      } else if (ROTATED.test(e.name) && st.mtimeMs < cutoff) {
        unlinkSync(p)
        res.deleted.push({ name: e.name, bytes: st.size })
      }
    } catch (err) {
      res.errors.push({ name: e.name, error: String(err?.message || err) })
    }
  }
  return res
}
