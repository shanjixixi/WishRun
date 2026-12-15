// Output directory for opt-in render evidence (IC_*_EVIDENCE=1 runs).
// Inside a development checkout that has evidence/, captures land in evidence/<sub> as before. A checkout without
// evidence/ (the public tree) never recreates it: captures go to a fresh temp directory instead.
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))

/** @param {string} sub path under evidence/ @param {{ root?: string }} [opts] */
export function evidenceOut(sub, { root = REPO_ROOT } = {}) {
  const base = join(root, 'evidence')
  if (existsSync(base)) return join(base, sub)
  return join(mkdtempSync(join(tmpdir(), 'ic-evidence-')), sub)
}
