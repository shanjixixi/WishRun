import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXCLUDED_TEMP_NAME, OWNED_TEMP_NAME, registerTemp, unregisterTemp } from '../../src/shared/temp-registry.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))

/**
 * #150: create a temp root (mkdtemp under $TMPDIR / os.tmpdir()) and register it under this process' pid and this
 * worktree, so a run killed before its own cleanup leaves a root the hygiene sweep (or the card's terminal cleanup)
 * can reclaim. A root removed by the caller is unregistered at process exit, or right away via removeTempRoot().
 * Returns the mkdtemp path unchanged (not realpath'd). The prefix must give an owned mkdtemp name (`ic-` /
 * `infinite-code-` / `wishrun-` …, see OWNED_TEMP_NAME): a registered root with any other name could never be reclaimed.
 */
export function makeTempRoot(prefix, { base = process.env.TMPDIR || tmpdir() } = {}) {
  const p = String(prefix)
  if (!OWNED_TEMP_NAME.test(`${p}AbC123`) || EXCLUDED_TEMP_NAME.test(p)) throw new TypeError(`makeTempRoot: prefix ${JSON.stringify(p)} does not give an owned temp name`)
  const root = mkdtempSync(join(base, p))
  registerTemp({ path: root, kind: 'test-temp', worktree: REPO_ROOT })
  return root
}

export function removeTempRoot(root) {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  unregisterTemp(root)
}

// node:test runs t.after hooks in registration order and stops at the first
// failure. Close servers and SQLite handles in reverse order before removing
// their directory, even if an earlier cleanup fails (Windows locks open files).
export function tempDir(t, prefix) {
  const root = realpathSync.native(makeTempRoot(prefix, { base: tmpdir() }))
  const cleanup = [() => removeTempRoot(root)]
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
