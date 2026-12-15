import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// node:test runs t.after hooks in registration order and stops at the first
// failure. Close servers and SQLite handles in reverse order before removing
// their directory, even if an earlier cleanup fails (Windows locks open files).
export function tempDir(t, prefix) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  const cleanup = [() => rmSync(root, { recursive: true, force: true, maxRetries: 3 })]
  t.after(async () => {
    const errors = []
    for (const release of cleanup.reverse()) {
      try { await release() } catch (err) { errors.push(err) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, 'Temporary directory cleanup failed')
  })
  return { root, defer: fn => cleanup.push(fn) }
}
