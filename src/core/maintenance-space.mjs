// Disk snapshot for one sweep. Never follow links or scan an entire shared system temp directory.
import { lstat, readdir, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { canonicalPathProblem, pathBytes, protectedReason } from '../shared/safe-remove.mjs'
import { inspectTempRegistry } from '../shared/temp-registry.mjs'
import { BACKUP_DATABASES } from './backup.mjs'

async function measure(paths) {
  const budget = { entries: 20_000 }
  let bytes = 0
  let approx = false
  for (const path of new Set(paths)) {
    if (!path) continue
    try {
      if ((await lstat(path)).isSymbolicLink()) { approx = true; continue }
    } catch (err) {
      if (err.code !== 'ENOENT') approx = true
      continue
    }
    const size = await pathBytes(path, budget)
    bytes += size.bytes
    approx ||= size.approx
    if (budget.entries <= 0) { approx = true; break }
  }
  return { bytes, approx }
}

export async function measureMaintenanceSpace({ dataDir, backupDirs, worktreesRoot, logDir, tempRoots, home, workspace }) {
  const paths = {
    databases: BACKUP_DATABASES.flatMap(name => [join(dataDir, name), join(dataDir, name + '-wal')]),
    attachments: [join(dataDir, 'attachments')], backups: backupDirs, worktrees: [worktreesRoot],
  }
  if (logDir) paths.logs = [logDir]
  if (home) paths.releases = [join(home, 'releases')]
  if (workspace) {
    paths.workspace = [workspace]
    if (!await canonicalPathProblem(workspace)) {
      for (const name of ['adhoc', 'evidence', 'tmp']) paths[name] = [join(workspace, name)]
    }
  }
  let incomplete = false
  if (tempRoots.length) paths.temp = tempRoots.flatMap(root => {
    const registry = inspectTempRegistry(root)
    incomplete ||= registry.state !== 'ok' && registry.state !== 'absent'
    return registry.entries.filter(r => r.valid).map(r => r.entry.path)
  })
  const usage = {}
  for (const [name, dirs] of Object.entries(paths)) usage[name] = await measure(dirs)
  if (incomplete) usage.temp.approx = true
  return usage
}

// Only registered scratch directories inside the kernel's own workspace. User files, archived deliveries,
// topic folders and published evidence have no expiry date. Never adopt a linked root or a project repository.
export async function workspaceScratch({ workspace, db, protect, cutoff, active }) {
  const roots = []
  const owners = new Map()
  const skipped = []
  const root = await realpath(workspace)
  if (root !== workspace) return { roots, skipped: [{ reason: 'symlink' }] }
  const adhoc = db.getAdhocProject()
  if (await realpath(adhoc.repoPath) !== root) return { roots, skipped: [{ reason: 'outside-root' }] }
  const archived = db.listTodoRunStates({ phases: ['done', 'closed'] })
    .filter(row => row.archived && row.projectId === adhoc.id && row.updatedAt > 0 && row.updatedAt < cutoff)
  const candidates = new Map([[root, null]])
  for (const row of archived) candidates.set(join(root, 'adhoc', String(row.number)), row.id)
  for (const [base, id] of candidates) {
    for (const dir of [join(base, 'tmp'), join(base, 'evidence', 'tmp')]) {
      try {
        const st = await lstat(dir)
        const blocked = protectedReason(dir, { inside: protect.inside })
        if (!st.isDirectory() || await canonicalPathProblem(dir) || blocked) {
          skipped.push({ reason: blocked || 'unsafe' })
          continue
        }
        roots.push(dir)
        owners.set(dir, id)
      } catch (err) {
        if (err.code !== 'ENOENT') skipped.push({ reason: 'scan-failed' })
      }
    }
  }
  const guard = async (dir, entry) => {
    const id = owners.get(dir)
    if (id && entry.todoId && entry.todoId !== id) return 'unconfirmed-claim'
    if (!owners.has(dir)) return 'outside-root'
    if (entry.worktree && entry.worktree !== root && !entry.todoId && !id) return 'unconfirmed-claim'
    // A repository containing the scratch root can exist even if it is not linked to a project yet.
    for (let parent = dir; ; parent = dirname(parent)) {
      try {
        await lstat(join(parent, '.git'))
        return 'protected-inside'
      } catch (err) {
        if (err.code !== 'ENOENT') return 'scan-failed'
      }
      if (parent === root) break
    }
    const reason = await scratchProblem(entry.path, cutoff)
    if (reason) return reason
    const owner = id || entry.todoId
    if (owner) {
      const row = db.getTodo(owner)
      if (!row?.archived || !['done', 'closed'].includes(row.phase) || !row.updatedAt || row.updatedAt >= cutoff
        || active().activeTodoIds?.has(owner)) return 'card-active'
    }
    // A holder could have registered while the tree was being inspected.
    const current = inspectTempRegistry(dir).entries.find(r => r.valid && r.entry.path === entry.path)
    if (!current || JSON.stringify(current.entry) !== JSON.stringify(entry)) return 'unconfirmed-claim'
    return ''
  }
  return { roots, guard, skipped }
}

async function scratchProblem(path, cutoff) {
  const pending = [path]
  let budget = 1000
  try {
    while (pending.length) {
      const file = pending.pop()
      const st = await lstat(file)
      if (!Number.isFinite(st.mtimeMs) || st.mtimeMs >= cutoff) return 'fresh'
      if (st.isFile() && st.nlink === 1) continue
      if (!st.isDirectory() || await canonicalPathProblem(file)) return 'unsafe'
      const names = await readdir(file)
      if ((budget -= names.length) < 0) return 'scan-truncated'
      for (const name of names) {
        if (name === '.git' || name === 'kernel.lock') return 'unsafe'
        pending.push(join(file, name))
      }
    }
    return ''
  } catch {
    return 'scan-failed'
  }
}
