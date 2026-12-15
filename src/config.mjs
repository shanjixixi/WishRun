// Standalone workbench defaults and filesystem guards. Kept out of main.mjs so importing them never starts a server.
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'

export const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_PORT = 47100
export const KERNEL_HOME = process.env.INFINITE_CODE_HOME || join(homedir(), '.infinite-code')
export const DEFAULT_DATA_DIR = join(KERNEL_HOME, 'data')
export const STUDIO_PLUGINS_ROOT = join(homedir(), '.hermes-web-ui', 'plugins')

/** Resolve symlinks in every existing ancestor, so a link cannot smuggle a path past the read-only guard. */
export function canonicalPath(target) {
  const abs = resolve(String(target))
  if (existsSync(abs)) {
    try { return realpathSync(abs) } catch { return abs }
  }
  const parent = dirname(abs)
  if (parent === abs) return abs
  return join(canonicalPath(parent), basename(abs))
}

/**
 * Refuse writing into ~/.hermes-web-ui/plugins/** so `--data-dir` / `--init` can never touch an external
 * production installation. Compare case-insensitively on macOS and Windows.
 */
export function isInsideStudioPlugins(target, root = STUDIO_PLUGINS_ROOT) {
  const base = canonicalPath(root)
  const abs = canonicalPath(target)
  const norm = p => (process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p)
  return norm(abs) === norm(base) || norm(abs).startsWith(norm(base) + sep)
}
