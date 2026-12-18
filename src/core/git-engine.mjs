// Pure Git CLI engine for infinite-code (execFile('git', ...), zero third-party dependencies).
// Covers worktree isolation, dependency symlink bootstrap/cleanup, budgeted diff snapshots,
// review SHA binding, branch merging, and read-only repository browsing.
import { execFile, execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { findExecutable, pathDirs } from '../harness/cli-process.mjs'
import { applyDiffBudget, clampDiffs } from './diff-budget.mjs'
import { RUN_TIMEOUT_MS } from '../shared/limits.mjs'

const GIT_SLOW_TIMEOUT_MS = 240_000
const GIT_CLONE_TIMEOUT_MS = 300_000
const EPHEMERAL_CACHE_SEGMENTS = new Set(['__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.vitest', '.DS_Store', '.coverage'])

export const WORKTREE_BOOTSTRAP_LIMITS = Object.freeze({
  maxDepth: 3,
  maxSymlinks: 16,
  depDirNames: Object.freeze(['node_modules', '.venv', 'venv']),
})

const IGNORE_WALK_DIRS = new Set(['.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.cache', '__pycache__', 'target'])
const STALE_LOCK_MS = 60_000

export function extraBinDirs(home = homedir()) {
  const dirs = process.platform === 'win32' ? [join(home, '.local', 'bin')] : [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    join(home, '.local', 'bin'),
  ]
  return dirs.filter(d => existsSync(d))
}

export function buildAugmentedEnv(baseEnv = process.env) {
  const parts = pathDirs(baseEnv)
  const seen = new Set(parts)
  for (const dir of extraBinDirs()) {
    if (!seen.has(dir)) {
      parts.push(dir)
      seen.add(dir)
    }
  }
  const result = { ...baseEnv, PATH: parts.join(delimiter), GIT_TERMINAL_PROMPT: '0' }
  if (process.platform === 'win32') {
    delete result.Path
    delete result.path
  }
  return result
}

export function resolveBinary(name, env = buildAugmentedEnv()) {
  return findExecutable(name, env, process.platform, { requireMode: false }) || ''
}

function resolveOptionalPath(p) {
  const s = String(p || '').trim()
  return s ? resolve(s) : ''
}

export function gitExec(args, { cwd, env = buildAugmentedEnv(), timeoutMs = 60_000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile('git', ['-c', 'core.quotepath=false', ...args], { cwd, env, timeout: timeoutMs, maxBuffer, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message || 'git command failed').trim()
        const wrapped = new Error(`git ${args[0] || ''} failed: ${msg}`)
        wrapped.stdout = String(stdout || '')
        wrapped.stderr = String(stderr || '')
        wrapped.exitStatus = typeof err.code === 'number' ? err.code : 1
        rejectPromise(wrapped)
        return
      }
      resolvePromise({ stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

async function gitTry(args, opts) {
  try {
    const res = await gitExec(args, opts)
    return { ok: true, ...res }
  } catch (err) {
    return { ok: false, stdout: err.stdout || '', stderr: err.stderr || err.message, error: err }
  }
}

export function parseGithubRepoInput(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  const https = text.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i)
  if (https) return { owner: https[1], repo: https[2], slug: `${https[1]}/${https[2]}`, cloneUrl: `https://github.com/${https[1]}/${https[2]}.git` }
  const ssh = text.match(/^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i)
  if (ssh) return { owner: ssh[1], repo: ssh[2], slug: `${ssh[1]}/${ssh[2]}`, cloneUrl: `https://github.com/${ssh[1]}/${ssh[2]}.git` }
  const slug = text.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/)
  if (slug) return { owner: slug[1], repo: slug[2], slug: `${slug[1]}/${slug[2]}`, cloneUrl: `https://github.com/${slug[1]}/${slug[2]}.git` }
  return null
}

export async function detectGithubRemote(repoPath) {
  const res = await gitTry(['remote', 'get-url', 'origin'], { cwd: repoPath })
  if (!res.ok) return { remoteUrl: '', githubRepo: '' }
  const remoteUrl = res.stdout.trim()
  const parsed = parseGithubRepoInput(remoteUrl)
  return { remoteUrl, githubRepo: parsed?.slug || '' }
}

export async function inspectRepo(repoPath) {
  const target = resolveOptionalPath(repoPath)
  if (!target || !existsSync(target)) {
    return { exists: false, isGitRepo: false, repoPath: target, error: '目录不存在' }
  }
  const top = await gitTry(['rev-parse', '--show-toplevel'], { cwd: target })
  if (!top.ok) {
    return { exists: true, isGitRepo: false, repoPath: target, error: '不是有效的 Git 仓库' }
  }
  const root = resolve(top.stdout.trim())
  const branchRes = await gitTry(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root })
  const headRes = await gitTry(['rev-parse', 'HEAD'], { cwd: root })
  const statusRes = await gitTry(['status', '--porcelain'], { cwd: root })
  const remote = await detectGithubRemote(root)
  const defaultBranchRes = await gitTry(['symbolic-ref', 'refs/remotes/origin/HEAD'], { cwd: root })
  const defaultBranch = defaultBranchRes.ok
    ? defaultBranchRes.stdout.trim().replace(/^refs\/remotes\/origin\//, '')
    : (branchRes.ok && branchRes.stdout.trim() !== 'HEAD' ? branchRes.stdout.trim() : 'main')

  return {
    exists: true,
    isGitRepo: true,
    repoPath: root,
    currentBranch: branchRes.ok ? branchRes.stdout.trim() : '',
    defaultBranch: defaultBranch || 'main',
    headSha: headRes.ok ? headRes.stdout.trim() : '',
    clean: statusRes.ok ? statusRes.stdout.trim().length === 0 : false,
    dirtyCount: statusRes.ok ? statusRes.stdout.trim().split('\n').filter(Boolean).length : 0,
    remoteUrl: remote.remoteUrl,
    githubRepo: remote.githubRepo,
  }
}

export async function cloneGithubRepo({ githubRepo, targetDir, branch = '' }) {
  const parsed = parseGithubRepoInput(githubRepo)
  if (!parsed) throw new Error(`无效的 GitHub 仓库标识: ${githubRepo}`)
  const dest = resolveOptionalPath(targetDir)
  if (!dest) throw new Error('目标目录不能为空')
  if (existsSync(dest)) throw new Error(`目标目录已存在: ${dest}`)
  mkdirSync(dirname(dest), { recursive: true })
  const args = ['clone', '--depth', '50']
  if (branch) args.push('--branch', String(branch))
  args.push(parsed.cloneUrl, dest)
  await gitExec(args, { cwd: dirname(dest), timeoutMs: Math.max(RUN_TIMEOUT_MS, GIT_CLONE_TIMEOUT_MS) })
  return inspectRepo(dest)
}

export function discoverNestedDependencyDirs(repoPath, limits = WORKTREE_BOOTSTRAP_LIMITS) {
  const root = resolveOptionalPath(repoPath)
  if (!root || !existsSync(root)) return []
  const maxDepth = Number(limits?.maxDepth ?? WORKTREE_BOOTSTRAP_LIMITS.maxDepth)
  const maxSymlinks = Number(limits?.maxSymlinks ?? WORKTREE_BOOTSTRAP_LIMITS.maxSymlinks)
  const depNames = new Set(limits?.depDirNames || WORKTREE_BOOTSTRAP_LIMITS.depDirNames)
  const found = []

  function walk(dir, depth) {
    if (found.length >= maxSymlinks || depth > maxDepth) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (found.length >= maxSymlinks) break
      if (!ent.isDirectory()) continue
      if (IGNORE_WALK_DIRS.has(ent.name)) continue
      const full = join(dir, ent.name)
      const rel = relative(root, full)
      if (depNames.has(ent.name)) {
        found.push(rel)
        continue
      }
      walk(full, depth + 1)
    }
  }
  walk(root, 0)
  return found
}

export function bootstrapWorktreeDependencies(repoPath, worktreePath) {
  const root = resolveOptionalPath(repoPath)
  const wt = resolveOptionalPath(worktreePath)
  if (!root || !wt || !existsSync(root) || !existsSync(wt)) return []
  const deps = discoverNestedDependencyDirs(root)
  const linked = []
  for (const rel of deps) {
    const src = join(root, rel)
    const dst = join(wt, rel)
    if (!existsSync(src)) continue
    try {
      lstatSync(dst)
      continue // already exists in worktree
    } catch {}
    try {
      mkdirSync(dirname(dst), { recursive: true })
      symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir')
      linked.push(rel)
    } catch {}
  }
  return linked
}

export function cleanupBootstrapSymlinks(repoPath, worktreePath) {
  const resolvedRepo = resolveOptionalPath(repoPath)
  const root = resolvedRepo ? realpathSync(resolvedRepo) : ''
  const wt = resolveOptionalPath(worktreePath)
  if (!wt || !existsSync(wt)) return []
  const removed = []
  const depNames = new Set(WORKTREE_BOOTSTRAP_LIMITS.depDirNames)

  function walk(dir, depth) {
    if (depth > WORKTREE_BOOTSTRAP_LIMITS.maxDepth) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (IGNORE_WALK_DIRS.has(ent.name)) continue
      const full = join(dir, ent.name)
      if (ent.isSymbolicLink() && depNames.has(ent.name)) {
        try {
          const rawTarget = resolve(dirname(full), readlinkSync(full))
          let resolvedTarget = rawTarget
          try { resolvedTarget = realpathSync(rawTarget) } catch {}
          const matchesRoot = !root || within(resolvedTarget, root) || within(rawTarget, root)
          if (matchesRoot) {
            unlinkSync(full)
            removed.push(relative(wt, full))
          }
        } catch {}
        continue
      }
      if (ent.isDirectory()) walk(full, depth + 1)
    }
  }
  walk(wt, 0)
  return removed
}

export function removeStaleIndexLock(repoOrWorktreePath, maxAgeMs = STALE_LOCK_MS) {
  const target = resolveOptionalPath(repoOrWorktreePath)
  if (!target) return false
  const dotGit = join(target, '.git')
  if (!existsSync(dotGit)) return false
  let gitDir = dotGit
  try {
    const st = statSync(dotGit)
    if (st.isFile()) {
      const m = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/m)
      if (m) gitDir = resolve(target, m[1].trim())
    }
  } catch {
    return false
  }
  const lockFile = join(gitDir, 'index.lock')
  try {
    const st = statSync(lockFile)
    if (Date.now() - st.mtimeMs >= maxAgeMs) {
      unlinkSync(lockFile)
      return true
    }
  } catch {}
  return false
}

export async function ensureWorktree({ repoPath, worktreePath, branchName, baseBranch = 'main' }) {
  const root = resolveOptionalPath(repoPath)
  const wt = resolveOptionalPath(worktreePath)
  const branch = String(branchName || '').trim()
  const base = String(baseBranch || 'main').trim() || 'main'
  if (!root || !wt || !branch) throw new Error('ensureWorktree: repoPath, worktreePath, branchName 均为必填')

  removeStaleIndexLock(root)
  mkdirSync(dirname(wt), { recursive: true })

  // Resolve base SHA (prefer local baseBranch, fall back to HEAD)
  let baseShaRes = await gitTry(['rev-parse', base], { cwd: root })
  if (!baseShaRes.ok) baseShaRes = await gitTry(['rev-parse', 'HEAD'], { cwd: root })
  if (!baseShaRes.ok) throw new Error(`无法解析仓库基准分支 ${base}: ${baseShaRes.stderr}`)
  const baseSha = baseShaRes.stdout.trim()

  if (existsSync(wt) && existsSync(join(wt, '.git'))) {
    const bootstrapped = bootstrapWorktreeDependencies(root, wt)
    return { worktreePath: wt, branchName: branch, baseBranch: base, baseSha, bootstrapped, reused: true }
  }

  // Prune stale worktree records before adding
  await gitTry(['worktree', 'prune'], { cwd: root })

  const branchExists = (await gitTry(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: root })).ok
  if (branchExists) {
    await gitExec(['worktree', 'add', wt, branch], { cwd: root, timeoutMs: GIT_SLOW_TIMEOUT_MS })
  } else {
    await gitExec(['worktree', 'add', '-b', branch, wt, baseSha], { cwd: root, timeoutMs: GIT_SLOW_TIMEOUT_MS })
  }

  const bootstrapped = bootstrapWorktreeDependencies(root, wt)
  return { worktreePath: wt, branchName: branch, baseBranch: base, baseSha, bootstrapped, reused: false }
}

// path.relative handles Windows drive letters, case and separators. A different drive yields an absolute path.
function within(target, root) {
  const rel = relative(root, target)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

// realpath of the nearest existing ancestor + the missing tail, so /var vs /private/var (macOS) and other
// symlinked prefixes compare equal even when the leaf directory is already gone.
function canonicalPath(p) {
  let cur = resolve(String(p || ''))
  const tail = []
  for (;;) {
    try {
      return tail.length ? join(realpathSync(cur), ...tail.reverse()) : realpathSync(cur)
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return resolve(String(p || ''))
      tail.push(basename(cur))
      cur = parent
    }
  }
}

/** True when `target` is `root` itself or lies inside it (both canonicalised). */
export function isPathWithinRoot(target, root) {
  return within(canonicalPath(target), canonicalPath(root))
}

async function listRegisteredWorktrees(root) {
  const res = await gitTry(['worktree', 'list', '--porcelain'], { cwd: root })
  if (!res.ok) return []
  return res.stdout.split(/\r?\n/).filter(l => l.startsWith('worktree ')).map(l => canonicalPath(l.slice('worktree '.length)))
}

/**
 * Remove a card worktree. With `allowedRoot`, a path outside it is left completely alone (no disk change, no
 * branch delete): cards migrated from other tools point at worktrees this kernel does not own.
 * The rmSync fallback (when `git worktree remove` fails) only runs on a path that is inside `allowedRoot`
 * (when given), is registered in this repository's `git worktree list`, and is not the repository itself.
 */
export async function removeWorktree({ repoPath, worktreePath, branchName = '', deleteBranch = false, allowedRoot = '' }) {
  const root = resolveOptionalPath(repoPath)
  const wt = resolveOptionalPath(worktreePath)
  if (!root) {
    return { ok: true, skipped: true, reason: 'missing-repo-path', worktreePath: wt, worktreeRemoved: false, branchDeleted: false }
  }
  if (allowedRoot && (!wt || !isPathWithinRoot(wt, allowedRoot))) {
    return { ok: true, skipped: true, reason: 'outside-allowed-root', worktreePath: wt, worktreeRemoved: false, branchDeleted: false }
  }
  if (wt && existsSync(wt)) {
    const target = canonicalPath(wt)
    const registered = (await listRegisteredWorktrees(root)).some(p => relative(p, target) === '')
    // Bootstrap symlinks are only ours to clean in a worktree git knows about.
    if (registered) cleanupBootstrapSymlinks(root, wt)
    const removed = await gitTry(['worktree', 'remove', '--force', wt], { cwd: root, timeoutMs: GIT_SLOW_TIMEOUT_MS })
    if (!removed.ok) {
      const isRepoItself = relative(target, canonicalPath(root)) === ''
      if (registered && !isRepoItself) {
        try { rmSync(wt, { recursive: true, force: true }) } catch {}
      }
      await gitTry(['worktree', 'prune'], { cwd: root })
    }
  } else {
    await gitTry(['worktree', 'prune'], { cwd: root })
  }
  // deleteBranch: true = force (-D); 'merged' = safe (-d, git refuses a branch with unmerged commits).
  let branchDeleted = false
  if (deleteBranch && branchName && !String(branchName).startsWith('-')) {
    const flag = deleteBranch === 'merged' ? '-d' : '-D'
    branchDeleted = (await gitTry(['branch', flag, '--end-of-options', String(branchName)], { cwd: root })).ok
  }
  return { ok: true, worktreePath: wt, worktreeRemoved: Boolean(wt) && !existsSync(wt), branchDeleted }
}

export async function isWorktreeClean(worktreePath) {
  const wt = resolveOptionalPath(worktreePath)
  if (!wt) return false
  const res = await gitTry(['status', '--porcelain'], { cwd: wt })
  if (!res.ok) return false
  return res.stdout.trim().length === 0
}

export function isBootstrapSymlinkEntry(wt, relEntry, repoPath) {
  if (!repoPath || !relEntry) return false
  const cleaned = String(relEntry).replace(/^"|"$/g, '').replace(/\/$/, '')
  const name = basename(cleaned)
  if (!WORKTREE_BOOTSTRAP_LIMITS.depDirNames.includes(name)) return false
  const full = join(wt, cleaned)
  try {
    const lst = lstatSync(full)
    if (!lst.isSymbolicLink()) return false
    const rootReal = realpathSync(resolve(String(repoPath)))
    const rawTarget = resolve(dirname(full), readlinkSync(full))
    let realTarget = rawTarget
    try { realTarget = realpathSync(rawTarget) } catch {}
    return within(realTarget, rootReal)
  } catch {
    return false
  }
}

function isEphemeralCachePath(relEntry) {
  const cleaned = String(relEntry || '').replace(/^"|"$/g, '').replace(/\/$/, '')
  if (!cleaned) return false
  return cleaned.split(/[\\/]/).some(seg => EPHEMERAL_CACHE_SEGMENTS.has(seg))
}

export async function readWorktreeState(worktreePath, baseBranch = 'main', { repoPath = '' } = {}) {
  const wt = resolveOptionalPath(worktreePath)
  if (!wt || !existsSync(wt)) return { exists: false, clean: false, headSha: '', branch: '', dirtyFiles: [], commitsAhead: 0 }
  const headRes = await gitTry(['rev-parse', 'HEAD'], { cwd: wt })
  const branchRes = await gitTry(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: wt })
  const statusRes = await gitTry(['status', '--porcelain'], { cwd: wt })
  const aheadRes = await gitTry(['rev-list', '--count', `${baseBranch}..HEAD`], { cwd: wt })
  const dirtyFiles = []
  if (statusRes.ok) {
    for (const line of statusRes.stdout.split('\n')) {
      if (!line) continue
      const statusCode = line.slice(0, 2)
      const filePart = line.slice(3).trim()
      if (!filePart) continue
      if (statusCode === '??' && (isBootstrapSymlinkEntry(wt, filePart, repoPath) || isEphemeralCachePath(filePart))) continue
      dirtyFiles.push(filePart)
    }
  }
  return {
    exists: true,
    headSha: headRes.ok ? headRes.stdout.trim() : '',
    branch: branchRes.ok ? branchRes.stdout.trim() : '',
    clean: statusRes.ok && dirtyFiles.length === 0,
    dirtyFiles,
    commitsAhead: aheadRes.ok ? Number(aheadRes.stdout.trim() || 0) : 0,
  }
}

export async function readReviewBinding(worktreePath, { repoPath = '' } = {}) {
  const state = await readWorktreeState(worktreePath, 'main', { repoPath })
  return {
    headSha: state.headSha,
    clean: state.clean,
    dirtyCount: state.dirtyFiles.length,
    dirtyFiles: state.dirtyFiles,
  }
}

export function reviewBindingProblem(todo, binding) {
  if (!todo?.reviewSha) return '缺少审查绑定提交 SHA（reviewSha），请先运行独立审查'
  if (!binding?.headSha) return '工作树状态不可读，请检查 worktree'
  if (!binding.clean) return `工作树存在 ${binding.dirtyCount} 处未提交改动，审查结论已过期，请提交后重新审查`
  if (binding.headSha !== todo.reviewSha) {
    return `工作树 HEAD (${binding.headSha.slice(0, 8)}) 与已审查提交 (${todo.reviewSha.slice(0, 8)}) 不一致，请重新审查`
  }
  return ''
}

export async function commitWorktreeChanges(worktreePath, message, { repoPath = '' } = {}) {
  const wt = resolveOptionalPath(worktreePath)
  if (!wt || !existsSync(wt)) throw new Error(`工作树不存在: ${wt}`)
  removeStaleIndexLock(wt)
  if (repoPath) cleanupBootstrapSymlinks(repoPath, wt)
  const clean = (await readWorktreeState(wt, 'main', { repoPath })).clean
  if (clean) {
    const head = (await gitExec(['rev-parse', 'HEAD'], { cwd: wt })).stdout.trim()
    return { committed: false, headSha: head }
  }
  await gitExec(['add', '-A'], { cwd: wt, timeoutMs: GIT_SLOW_TIMEOUT_MS })
  const commitMsg = String(message || 'feat: commit worktree changes').trim()
  await gitExec(['commit', '-m', commitMsg], { cwd: wt, timeoutMs: GIT_SLOW_TIMEOUT_MS })
  const head = (await gitExec(['rev-parse', 'HEAD'], { cwd: wt })).stdout.trim()
  return { committed: true, headSha: head }
}

function parseNumstat(output) {
  const stats = new Map()
  for (const line of String(output || '').split('\n')) {
    if (!line.trim()) continue
    const [add, del, ...pathParts] = line.split('\t')
    const filePath = pathParts.join('\t').trim()
    if (!filePath) continue
    stats.set(filePath, {
      additions: add === '-' ? 0 : Number(add || 0),
      deletions: del === '-' ? 0 : Number(del || 0),
    })
  }
  return stats
}

function splitDiffByFile(unifiedDiff) {
  const map = new Map()
  const parts = String(unifiedDiff || '').split(/^diff --git /m)
  for (const chunk of parts) {
    if (!chunk.trim()) continue
    const firstLine = chunk.split('\n', 1)[0] || ''
    const m = firstLine.match(/^a\/(.+?)\s+b\/(.+)$/)
    const filePath = m ? m[2] : firstLine.trim()
    map.set(filePath, `diff --git ${chunk}`.trimEnd())
  }
  return map
}

export async function captureWorktreeSnapshot({ repoPath = '', worktreePath, baseBranch = 'main', baseSha = '' }) {
  const wt = resolveOptionalPath(worktreePath)
  if (!wt || !existsSync(wt)) {
    return { diffs: [], diffStat: { files: 0, additions: 0, deletions: 0 }, headSha: '', clean: true }
  }
  const ref = baseSha || baseBranch || 'HEAD'
  const headRes = await gitTry(['rev-parse', 'HEAD'], { cwd: wt })
  const headSha = headRes.ok ? headRes.stdout.trim() : ''

  // Committed + unstaged tracked diff relative to base ref
  const nameStatusRes = await gitTry(['diff', '--name-status', ref], { cwd: wt })
  const numstatRes = await gitTry(['diff', '--numstat', ref], { cwd: wt })
  const patchRes = await gitTry(['diff', '--unified=3', ref], { cwd: wt })
  const untrackedRes = await gitTry(['ls-files', '--others', '--exclude-standard'], { cwd: wt })

  const statMap = parseNumstat(numstatRes.stdout)
  const hunkMap = splitDiffByFile(patchRes.stdout)
  const entries = []
  const seen = new Set()

  for (const line of String(nameStatusRes.stdout || '').split('\n')) {
    if (!line.trim()) continue
    const cols = line.split('\t')
    const status = cols[0]?.trim() || 'M'
    const filePath = (cols[2] || cols[1] || '').trim()
    if (!filePath || seen.has(filePath)) continue
    seen.add(filePath)
    const st = statMap.get(filePath) || { additions: 0, deletions: 0 }
    entries.push({
      path: filePath,
      status,
      additions: st.additions,
      deletions: st.deletions,
      hunk: hunkMap.get(filePath) || '',
    })
  }

  for (const filePath of String(untrackedRes.stdout || '').split('\n').map(s => s.trim()).filter(Boolean)) {
    if (seen.has(filePath)) continue
    const full = join(wt, filePath)
    try {
      const lst = lstatSync(full)
      if (lst.isSymbolicLink()) continue
      if (!lst.isFile()) continue
      const content = lst.size <= 32_768 ? readFileSync(full, 'utf8') : ''
      const lineCount = content ? content.split('\n').length : 0
      const hunk = content
        ? `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${lineCount} @@\n${content.split('\n').map(l => `+${l}`).join('\n')}`
        : ''
      entries.push({ path: filePath, status: 'A', additions: lineCount, deletions: 0, hunk })
      seen.add(filePath)
    } catch {}
  }

  const budgeted = applyDiffBudget(clampDiffs(entries))
  const totalAdditions = budgeted.reduce((acc, d) => acc + Number(d.additions || 0), 0)
  const totalDeletions = budgeted.reduce((acc, d) => acc + Number(d.deletions || 0), 0)
  const clean = await isWorktreeClean(wt)

  return {
    diffs: budgeted,
    diffStat: { files: budgeted.length, additions: totalAdditions, deletions: totalDeletions },
    headSha,
    clean,
    repoPath: repoPath ? resolve(String(repoPath)) : '',
  }
}

export class MergeVerificationError extends Error {
  constructor(message, outcome = 'failed') {
    super(message)
    this.name = 'MergeVerificationError'
    this.outcome = outcome
  }
}

export function classifyMergeOutcome(errOrText) {
  const text = String(errOrText?.stderr || errOrText?.message || errOrText || '')
  if (/CONFLICT|Automatic merge failed|fix conflicts/i.test(text)) return 'conflict'
  if (/uncommitted changes|Your local changes to the following files would be overwritten/i.test(text)) return 'dirty_main'
  if (/not something we can merge|unknown revision|pathspec .* did not match/i.test(text)) return 'branch_missing'
  if (/diverged|non-fast-forward/i.test(text)) return 'diverged'
  return 'failed'
}

export async function isCommitMergedInto(repoPath, sha, targetBranch = 'main') {
  const root = resolveOptionalPath(repoPath)
  if (!root || !sha) return false
  const res = await gitTry(['merge-base', '--is-ancestor', String(sha), String(targetBranch)], { cwd: root })
  return res.ok
}

export async function deleteMergedBranch(repoPath, branchName) {
  const root = resolveOptionalPath(repoPath)
  if (!root || !branchName) return false
  const res = await gitTry(['branch', '-d', String(branchName)], { cwd: root })
  return res.ok
}

export async function readBranchTip(repoPath, branch) {
  if (!repoPath || !branch) return ''
  const ref = `refs/heads/${branch}^{commit}`
  const res = await gitTry(['rev-parse', '--verify', '--quiet', ref], { cwd: repoPath, timeoutMs: 10_000 })
  return res.ok ? res.stdout.trim() : ''
}

export async function mergeWorktreeBranch({
  repoPath,
  worktreePath,
  branchName,
  baseBranch = 'main',
  commitMessage = '',
  expectedGateSha = '',
  expectedReviewSha = '',
  confirmedHeadSha = '',
  deleteBranchAfterMerge = false,
  allowedRoot = '',
}) {
  const root = resolveOptionalPath(repoPath)
  const wt = resolveOptionalPath(worktreePath)
  const branch = String(branchName || '').trim()
  const base = String(baseBranch || 'main').trim() || 'main'
  if (!root || !branch) throw new MergeVerificationError('mergeWorktreeBranch: repoPath 和 branchName 必填', 'failed')

  removeStaleIndexLock(root)
  const mainClean = await isWorktreeClean(root)
  if (!mainClean) {
    throw new MergeVerificationError('主仓库存在未提交改动，拒绝自动合并，请先清理主工作区', 'dirty_main')
  }

  let worktreeHead = ''
  if (wt) {
    if (!existsSync(wt)) throw new MergeVerificationError('工作树不存在，无法核对 HEAD', 'diverged')
    cleanupBootstrapSymlinks(root, wt)
    const state = await readWorktreeState(wt, base, { repoPath: root })
    if (!state.headSha) throw new MergeVerificationError('无法读取工作树 HEAD', 'diverged')
    if (!state.clean) {
      if (expectedReviewSha) throw new MergeVerificationError('工作树在审查后产生了未提交改动，请提交并重新审查后再合入', 'diverged')
      if (expectedGateSha || confirmedHeadSha) throw new MergeVerificationError('工作树存在未提交改动，请提交并重新测试后再合入', 'diverged')
      await commitWorktreeChanges(wt, commitMessage || `feat: commit ${branch}`, { repoPath: root })
    }
    worktreeHead = (await gitExec(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: wt })).stdout.trim()
  } else if (expectedReviewSha || expectedGateSha || confirmedHeadSha) {
    throw new MergeVerificationError('缺少工作树，无法核对 HEAD', 'diverged')
  }

  const branchHead = await readBranchTip(root, branch)
  if (!branchHead) throw new MergeVerificationError(`无法读取登记分支 refs/heads/${branch}`, 'branch_missing')
  if ([worktreeHead, expectedGateSha, expectedReviewSha, confirmedHeadSha].some(sha => sha && sha !== branchHead)) {
    const short = sha => sha ? String(sha).slice(0, 12) : '无'
    throw new MergeVerificationError(
      `登记分支 ${branch} (${short(branchHead)})、工作树 HEAD (${short(worktreeHead)})、测试门禁 (${short(expectedGateSha)})、审查 (${short(expectedReviewSha)})`
        + (confirmedHeadSha ? `、未审确认 (${short(confirmedHeadSha)})` : '') + ' 不一致，拒绝合入',
      'diverged',
    )
  }

  let originalRef = ''
  let originalWasBranch = false
  const symRes = await gitTry(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: root })
  if (symRes.ok && symRes.stdout.trim()) {
    originalRef = symRes.stdout.trim()
    originalWasBranch = true
  } else {
    const revRes = await gitTry(['rev-parse', 'HEAD'], { cwd: root })
    if (revRes.ok && revRes.stdout.trim()) {
      originalRef = revRes.stdout.trim()
      originalWasBranch = false
    }
  }
  const needRestore = Boolean(originalRef && (!originalWasBranch || originalRef !== base))

  let mergeCommitSha = ''
  let worktreeRemoved = false
  let branchDeleted = false
  try {
    await gitExec(['checkout', base], { cwd: root, timeoutMs: GIT_SLOW_TIMEOUT_MS })
    const msg = String(commitMessage || `Merge branch '${branch}' into ${base}`).trim()
    // A checkout hook or another Git process can move the ref after verification.
    const mergeRes = await gitTry(['merge', '--no-ff', branchHead, '-m', msg], { cwd: root, timeoutMs: GIT_SLOW_TIMEOUT_MS })
    if (!mergeRes.ok) {
      const outcome = classifyMergeOutcome(mergeRes.stderr || mergeRes.stdout)
      await gitTry(['merge', '--abort'], { cwd: root })
      throw new MergeVerificationError(`合并分支 ${branch} 到 ${base} 失败（${outcome}）: ${mergeRes.stderr || mergeRes.stdout}`, outcome)
    }

    mergeCommitSha = (await gitExec(['rev-parse', 'HEAD'], { cwd: root })).stdout.trim()
    const verified = await isCommitMergedInto(root, branchHead, base)
    if (!verified) {
      throw new MergeVerificationError(`合并校验失败：提交 ${branchHead.slice(0, 8)} 未成为 ${base} 的祖先`, 'failed')
    }

    if (deleteBranchAfterMerge && await readBranchTip(root, branch) === branchHead) {
      const current = wt && await readReviewBinding(wt, { repoPath: root })
      if (current?.clean && current.headSha === branchHead) {
        const rmRes = await removeWorktree({ repoPath: root, worktreePath: wt, branchName: branch, deleteBranch: false, allowedRoot })
        worktreeRemoved = Boolean(rmRes?.worktreeRemoved)
      }
      if (originalRef !== branch) {
        branchDeleted = await deleteMergedBranch(root, branch)
      }
    }
  } finally {
    if (needRestore) {
      const restoreArgs = originalWasBranch ? ['checkout', originalRef] : ['checkout', '--detach', originalRef]
      await gitTry(restoreArgs, { cwd: root })
    }
  }

  return {
    ok: true,
    outcome: 'merged',
    baseBranch: base,
    branchName: branch,
    branchHead,
    mergeCommitSha,
    worktreeRemoved,
    branchDeleted,
  }
}

// ---- Read-only repository browsing ----
function assertInsideRepo(repoPath, relPath = '') {
  const root = realpathSync(resolve(String(repoPath || '')))
  const target = resolve(root, String(relPath || ''))
  if (!within(target, root)) {
    throw new Error('拒绝访问仓库目录之外的路径')
  }
  if (existsSync(target)) {
    const realTarget = realpathSync(target)
    if (!within(realTarget, root)) {
      throw new Error('拒绝访问仓库目录之外的路径')
    }
  }
  return { root, target }
}

function normalizeTrackedRelPath(relPath) {
  const raw = String(relPath ?? '')
  if (!raw || raw.includes('\0')) throw new Error('拒绝访问非法文件路径')
  if (isAbsolute(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    throw new Error('拒绝访问绝对路径')
  }
  const posix = raw.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!posix || posix.startsWith('-')) {
    throw new Error(`拒绝访问非法文件路径: ${relPath}`)
  }
  const segs = posix.split('/')
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error('拒绝访问仓库目录之外的路径')
    }
  }
  if (segs[0] === '.git' || (process.platform === 'win32' && segs[0].toLowerCase() === '.git')) throw new Error('拒绝访问 .git 目录')
  return segs.join('/')
}

async function assertSafeGitRef(repoPath, ref) {
  const raw = String(ref || '').trim()
  if (!raw) return ''
  if (raw.startsWith('-') || raw.includes('\0') || /\s/.test(raw)) {
    throw new Error(`非法的 Git 引用: ${ref}`)
  }
  if (raw === 'HEAD') return raw
  const branchCheck = await gitTry(['check-ref-format', '--branch', raw], { cwd: repoPath })
  if (branchCheck.ok) return raw
  const fullCheck = await gitTry(['check-ref-format', raw], { cwd: repoPath })
  if (fullCheck.ok) return raw
  throw new Error(`非法的 Git 分支或引用: ${ref}`)
}

export async function inspectProjectRepoReadOnly(repoPath) {
  const info = await inspectRepo(repoPath)
  if (!info.isGitRepo) return info
  const branches = await listProjectBranches(info.repoPath)
  const commits = await listProjectCommits(info.repoPath, { limit: 10 })
  return { ...info, branches, recentCommits: commits }
}

export async function listProjectBranches(repoPath) {
  const res = await gitTry(['branch', '--format=%(refname:short)\t%(HEAD)\t%(objectname:short)'], { cwd: repoPath })
  if (!res.ok) return []
  return res.stdout.split('\n').filter(Boolean).map(line => {
    const [name, head, sha] = line.split('\t')
    return { name: String(name || '').trim(), current: head === '*', sha: String(sha || '').trim() }
  })
}

// The repository browser is a read-only view of HEAD (file contents come from `git show HEAD:<path>`), so the tree lists
// exactly what HEAD tracks. Untracked caches (.pytest_cache, .ruff_cache, build output …) no longer eat the entry
// budget. A folder that is not itself a repository root (no git, nested inside another repo) or a repo without a
// commit yet falls back to the filesystem walk, minus common cache directories.
const TREE_FALLBACK_SKIP = new Set([
  '.git', 'node_modules', '.pytest_cache', '.ruff_cache', '.mypy_cache', '__pycache__', '.venv', '.tox', '.cache', '.DS_Store',
])

function realpathNative(p) {
  const fn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync
  return fn(p)
}

function listHeadTreeEntries(root, base) {
  const env = buildAugmentedEnv()
  const run = args => execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
  })
  let top = ''
  try {
    const rawTop = run(['rev-parse', '--show-toplevel']).trim()
    if (!rawTop) return null
    top = realpathNative(rawTop)
  } catch {
    return null
  }
  let rootReal = root
  try { rootReal = realpathNative(root) } catch {}
  if (relative(top, rootReal) !== '') return null
  let out = ''
  try { out = run(['--literal-pathspecs', 'ls-tree', '-r', '-t', '-l', '-z', '--full-tree', 'HEAD', ...(base ? ['--', base] : [])]) } catch { return null }
  const rows = []
  for (const rec of out.split('\0')) {
    if (!rec) continue
    const tab = rec.indexOf('\t')
    if (tab < 0) continue
    const [mode, type, , size] = rec.slice(0, tab).trim().split(/\s+/)
    const path = rec.slice(tab + 1)
    if (base && !path.startsWith(`${base}/`)) continue
    if (mode === '120000') continue // tracked symlinks stay hidden, like the filesystem walk
    rows.push({ path, type: type === 'blob' ? 'file' : 'dir', size: Number(size) || 0 })
  }
  return rows
}

function buildHeadTree(rows, base, depth, maxEntries) {
  const children = new Map()
  for (const row of rows) {
    const rel = base ? row.path.slice(base.length + 1) : row.path
    const parts = rel.split('/')
    if (parts.length > depth || parts.includes('.git') || parts.includes('node_modules')) continue
    const parent = parts.slice(0, -1).join('/')
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push({ name: parts.at(-1), rel, ...row })
  }
  let count = 0
  const walk = (parent, currentDepth) => {
    const list = (children.get(parent) || []).slice()
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'dir' ? -1 : 1)))
    const out = []
    for (const ent of list) {
      if (count >= maxEntries) break
      count += 1
      if (ent.type === 'dir') {
        out.push({ name: ent.name, path: ent.path, type: 'dir', children: currentDepth < depth ? walk(ent.rel, currentDepth + 1) : [] })
      } else {
        out.push({ name: ent.name, path: ent.path, type: 'file', size: ent.size })
      }
    }
    return out
  }
  return walk('', 1)
}

export function listProjectTree(repoPath, relPath = '', { depth = 2, maxEntries = 300 } = {}) {
  const { root, target } = assertInsideRepo(repoPath, relPath)
  if (!existsSync(target)) throw new Error(`路径不存在: ${relPath}`)
  const base = relative(root, target).split(sep).join('/')
  const maxDepth = Math.max(1, Number(depth) || 2)
  const budget = Math.max(1, Number(maxEntries) || 300)
  const headRows = listHeadTreeEntries(root, base)
  if (headRows) {
    return { root, path: base, source: 'head', entries: buildHeadTree(headRows, base, maxDepth, budget) }
  }
  let count = 0

  function walk(dir, currentDepth) {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : (a.isDirectory() ? -1 : 1)))
    const out = []
    for (const ent of entries) {
      if (count >= budget) break
      if (TREE_FALLBACK_SKIP.has(ent.name)) continue
      if (ent.isSymbolicLink()) continue
      const full = join(dir, ent.name)
      let realFull = ''
      try {
        realFull = realpathSync(full)
      } catch {
        continue
      }
      if (!within(realFull, root)) continue
      const rel = relative(root, full).split(sep).join('/')
      count += 1
      if (ent.isDirectory()) {
        out.push({
          name: ent.name,
          path: rel,
          type: 'dir',
          children: currentDepth < maxDepth ? walk(full, currentDepth + 1) : [],
        })
      } else {
        let size = 0
        try { size = statSync(full).size } catch {}
        out.push({ name: ent.name, path: rel, type: 'file', size })
      }
    }
    return out
  }

  return { root, path: base, source: 'filesystem', entries: walk(target, 1) }
}

export function readProjectFile(repoPath, relPath, { maxBytes = 128_000 } = {}) {
  if (!relPath) throw new Error('relPath 不能为空')
  const normalized = normalizeTrackedRelPath(relPath)
  const root = realpathSync(resolve(String(repoPath || '')))
  const env = buildAugmentedEnv()

  let lsOut = ''
  try {
    lsOut = execFileSync('git', ['ls-tree', '-z', 'HEAD', '--', normalized], {
      cwd: root,
      env,
      encoding: 'utf8',
      windowsHide: true,
    })
  } catch (err) {
    throw new Error(`无法读取仓库提交索引: ${err?.message || err}`)
  }

  const entry = lsOut.split('\0').find(Boolean) || ''
  if (!entry) {
    throw new Error(`文件不存在或未被 HEAD 跟踪: ${relPath}`)
  }
  const meta = entry.split('\t')[0] || ''
  const [mode, objType] = meta.split(' ')
  if (mode === '120000' || objType !== 'blob') {
    throw new Error(`拒绝读取符号链接或非普通文件: ${relPath}`)
  }

  let buf
  try {
    buf = execFileSync('git', ['show', `HEAD:${normalized}`], {
      cwd: root,
      env,
      maxBuffer: Math.max(maxBytes * 2, 32 * 1024 * 1024),
      windowsHide: true,
    })
  } catch (err) {
    throw new Error(`读取已跟踪文件失败: ${err?.message || err}`)
  }

  const truncated = buf.length > maxBytes
  const slice = truncated ? buf.subarray(0, maxBytes) : buf
  const isBinary = slice.includes(0)
  return {
    path: normalized,
    size: buf.length,
    truncated,
    isBinary,
    content: isBinary ? '' : slice.toString('utf8'),
  }
}

export async function listProjectCommits(repoPath, { limit = 30, branch = '' } = {}) {
  const lim = Math.max(1, Math.min(200, Number(limit) || 30))
  const args = ['log', '-n', String(lim), '--pretty=format:%H%x1f%h%x1f%an%x1f%at%x1f%s']
  if (branch) {
    const safeBranch = await assertSafeGitRef(repoPath, branch)
    args.push('--end-of-options', safeBranch, '--')
  }
  const res = await gitTry(args, { cwd: repoPath })
  if (!res.ok) return []
  return res.stdout.split('\n').filter(Boolean).map(line => {
    const [sha, shortSha, author, unixSec, subject] = line.split('\x1f')
    return {
      sha: sha || '',
      shortSha: shortSha || '',
      author: author || '',
      timestamp: Number(unixSec || 0) * 1000,
      subject: subject || '',
    }
  })
}

export async function readProjectCommitDiff(repoPath, sha) {
  const ref = String(sha || '').trim()
  if (!ref || !/^[0-9a-fA-F]{4,40}$/.test(ref)) throw new Error(`无效的提交 SHA: ${sha}`)
  const showRes = await gitExec(['show', '--unified=3', '--stat', ref], { cwd: repoPath })
  const numstatRes = await gitTry(['show', '--numstat', '--format=', ref], { cwd: repoPath })
  const patchRes = await gitTry(['show', '--format=', '--unified=3', ref], { cwd: repoPath })
  const statMap = parseNumstat(numstatRes.stdout)
  const hunkMap = splitDiffByFile(patchRes.stdout)
  const diffs = []
  for (const [filePath, hunk] of hunkMap.entries()) {
    const st = statMap.get(filePath) || { additions: 0, deletions: 0 }
    diffs.push({ path: filePath, status: 'M', additions: st.additions, deletions: st.deletions, hunk })
  }
  return {
    sha: ref,
    summary: showRes.stdout.split('\n').slice(0, 12).join('\n'),
    diffs: applyDiffBudget(clampDiffs(diffs)),
  }
}

export async function searchProjectFiles(repoPath, query, { limit = 50 } = {}) {
  const q = String(query || '').trim()
  if (!q) return []
  const lim = Math.max(1, Math.min(200, Number(limit) || 50))
  const res = await gitTry(['grep', '-n', '-I', '-F', '--max-count', '5', '--', q], { cwd: repoPath })
  if (!res.ok) return []
  const matches = []
  for (const line of res.stdout.split('\n')) {
    if (!line) continue
    const first = line.indexOf(':')
    const second = first >= 0 ? line.indexOf(':', first + 1) : -1
    if (first < 0 || second < 0) continue
    matches.push({
      path: line.slice(0, first),
      line: Number(line.slice(first + 1, second) || 0),
      text: line.slice(second + 1).slice(0, 300),
    })
    if (matches.length >= lim) break
  }
  return matches
}
