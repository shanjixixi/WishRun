// #60 Project modes and new-project defaults (zero external dependencies).
//
// A project is either a Git repository (`repo`, the default and the only mode before #60) or a plain folder
// (`workspace`): the agent works directly in the folder, nothing is cloned, no worktree or branch is created,
// no git diff is read and no merge gate runs. The delivery evidence of a workspace card is a file manifest
// diff of the folder (path, size, mtime) taken at build start and at build end.
//
// Nothing here ever runs `git init`: a workspace stays exactly as the user left it.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { isInsideStudioPlugins } from '../config.mjs'

export const PROJECT_MODES = Object.freeze(['repo', 'workspace'])
export const DEFAULT_PROJECT_MODE = 'repo'

export function normalizeProjectMode(raw, fallback = DEFAULT_PROJECT_MODE) {
  const val = String(raw ?? '').trim().toLowerCase()
  if (!val) return fallback
  if (PROJECT_MODES.includes(val)) return val
  throw new Error(`无效的项目模式：${raw}（只能是 repo 或 workspace）`)
}

// Type guard used by every git path in the orchestrator (startBuild worktree creation, settle-time commit and
// diff capture, merge, completion refusal). Decides on the stored mode, never on whether the folder happens to
// contain a .git directory, so a workspace inside a repository still never gets a worktree.
export function isWorkspaceProject(project) {
  return String(project?.mode || '').trim().toLowerCase() === 'workspace'
}

// ---- Test command detection (new-project defaults) ----

const NPM_DEFAULT_TEST = /no test specified/i

export function detectTestCommand(dir) {
  const root = String(dir || '')
  if (!root || !existsSync(root)) return ''
  const has = name => existsSync(join(root, name))
  if (has('package.json')) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
      const t = pkg?.scripts?.test
      if (typeof t === 'string' && t.trim() && !NPM_DEFAULT_TEST.test(t)) return 'npm test'
    } catch {}
  }
  if (has('Cargo.toml')) return 'cargo test'
  if (has('go.mod')) return 'go test ./...'
  if (has('Makefile')) {
    try {
      if (/^test\s*:/m.test(readFileSync(join(root, 'Makefile'), 'utf8'))) return 'make test'
    } catch {}
  }
  if (has('pytest.ini') || (has('pyproject.toml') && /\[tool\.pytest/.test(safeRead(join(root, 'pyproject.toml'))))) {
    return 'python3 -m pytest'
  }
  return ''
}

function safeRead(p) {
  try { return readFileSync(p, 'utf8') } catch { return '' }
}

export function safeFolderName(raw) {
  const cleaned = String(raw || '').trim().replace(/[\\/:*?"<>|\0]+/g, '-').replace(/^\.+/, '').replace(/\s+/g, ' ').slice(0, 80)
  return cleaned.trim()
}

// ---- Workspace file manifest (delivery evidence) ----

export const WORKSPACE_MANIFEST_LIMITS = Object.freeze({ maxFiles: 5000, maxDepth: 8 })
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.DS_Store', '.cache'])

export function captureWorkspaceManifest(dir, limits = WORKSPACE_MANIFEST_LIMITS) {
  const root = String(dir || '')
  const files = {}
  let count = 0
  let truncated = false
  if (!root || !existsSync(root)) return { root, capturedAt: Date.now(), files, count, truncated }
  const walk = (cur, depth) => {
    if (truncated || depth > limits.maxDepth) return
    let entries
    try { entries = readdirSync(cur, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (count >= limits.maxFiles) { truncated = true; return }
      if (SKIP_DIRS.has(ent.name)) continue
      const full = join(cur, ent.name)
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) { walk(full, depth + 1); continue }
      if (!ent.isFile()) continue
      try {
        const st = statSync(full)
        files[relative(root, full).split(sep).join('/')] = { size: st.size, mtimeMs: Math.floor(st.mtimeMs) }
        count += 1
      } catch {}
    }
  }
  walk(root, 0)
  return { root, capturedAt: Date.now(), files, count, truncated }
}

// Diff two manifests into the same entry shape the drawer's "差异" tab already renders
// ({ path, status, additions, deletions, hunk }), plus size / mtime for the file list.
export function diffWorkspaceManifests(before, after) {
  const a = before?.files || {}
  const b = after?.files || {}
  const out = []
  for (const [path, cur] of Object.entries(b)) {
    const prev = a[path]
    if (!prev) out.push({ path, status: 'A', additions: 0, deletions: 0, hunk: '', size: cur.size, mtimeMs: cur.mtimeMs })
    else if (prev.size !== cur.size || prev.mtimeMs !== cur.mtimeMs) {
      out.push({ path, status: 'M', additions: 0, deletions: 0, hunk: '', size: cur.size, mtimeMs: cur.mtimeMs })
    }
  }
  for (const [path, prev] of Object.entries(a)) {
    if (!b[path]) out.push({ path, status: 'D', additions: 0, deletions: 0, hunk: '', size: prev.size, mtimeMs: prev.mtimeMs })
  }
  out.sort((x, y) => x.path.localeCompare(y.path))
  const counts = { added: 0, modified: 0, deleted: 0 }
  for (const e of out) {
    if (e.status === 'A') counts.added += 1
    else if (e.status === 'M') counts.modified += 1
    else counts.deleted += 1
  }
  return {
    diffs: out,
    diffStat: {
      files: out.length,
      additions: 0,
      deletions: 0,
      mode: 'workspace',
      ...counts,
      totalFiles: after?.count ?? Object.keys(b).length,
      baselineAt: Number(before?.capturedAt || 0),
      capturedAt: Number(after?.capturedAt || Date.now()),
      truncated: Boolean(before?.truncated || after?.truncated),
    },
  }
}

const MANIFEST_DIR = 'workspace-manifests'

function manifestPath(dataDir, todoId) {
  const id = String(todoId || '').replace(/[^A-Za-z0-9_-]/g, '')
  if (!id) throw new Error('todoId 不能为空')
  return join(dataDir, MANIFEST_DIR, `${id}.json`)
}

// Baseline taken when a workspace card's build starts. A continued run keeps the first baseline (the whole
// card's changes stay visible); a fresh rerun replaces it.
export function ensureWorkspaceBaseline({ dataDir, todoId, dir, fresh = false }) {
  const p = manifestPath(dataDir, todoId)
  if (!fresh && existsSync(p)) {
    try { return JSON.parse(readFileSync(p, 'utf8')) } catch {}
  }
  const manifest = captureWorkspaceManifest(dir)
  mkdirSync(join(dataDir, MANIFEST_DIR), { recursive: true })
  writeFileSync(p, JSON.stringify(manifest))
  return manifest
}

export function readWorkspaceBaseline({ dataDir, todoId }) {
  const p = manifestPath(dataDir, todoId)
  if (!existsSync(p)) return null
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null }
}

export function removeWorkspaceBaseline({ dataDir, todoId }) {
  if (!dataDir || !todoId) return false
  try {
    unlinkSync(manifestPath(dataDir, todoId))
    return true
  } catch {
    return false
  }
}

export function captureWorkspaceDelivery({ dataDir, todoId, dir }) {
  const before = readWorkspaceBaseline({ dataDir, todoId }) || { files: {}, capturedAt: 0, count: 0 }
  const after = captureWorkspaceManifest(dir)
  return diffWorkspaceManifests(before, after)
}

export function formatBeijingTime(ms) {
  return new Date(Number(ms) || Date.now()).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23' })
}

export function describeWorkspaceDelivery(diffStat) {
  const s = diffStat || {}
  return `工作目录文件变更 ${s.files || 0} 项（新增 ${s.added || 0} / 修改 ${s.modified || 0} / 删除 ${s.deleted || 0}，目录共 ${s.totalFiles || 0} 个文件${s.truncated ? '，已截断' : ''}；清单时间 ${formatBeijingTime(s.capturedAt)}）`
}

// Ensure a workspace folder exists without touching its content (never git init).
export function ensureWorkspaceDir(dir) {
  const p = String(dir || '')
  if (!p) throw new Error('workspace 目录不能为空')
  if (existsSync(p)) {
    const st = lstatSync(p)
    if (!st.isDirectory()) throw new Error(`workspace 路径已存在且不是目录：${p}`)
    return { created: false }
  }
  mkdirSync(p, { recursive: true })
  return { created: true }
}

export function ensureAdhocWorkspace(root, number, { create = true } = {}) {
  if (!root || !Number.isSafeInteger(number) || number < 1) throw new Error('临时任务工作区或卡号无效')
  return ensureAdhocDirectory(join(root, 'adhoc', String(number)), create)
}

// Preview isolation covers both numeric card directories and every valid topic ID.
export const ADHOC_WORKSPACE_KEY_RE = /^[a-zA-Z0-9_-]+$/

export function topicWorkspace(root, topicId) {
  if (!root || !ADHOC_WORKSPACE_KEY_RE.test(topicId)) throw new Error('话题工作区或话题编号无效')
  return join(root, 'adhoc', topicId)
}

export function ensureTopicWorkspace(root, topicId, { create = true } = {}) {
  return ensureAdhocDirectory(topicWorkspace(root, topicId), create)
}

function ensureAdhocDirectory(dir, create) {
  const parent = dirname(dir)
  if (isInsideStudioPlugins(dir)) throw new Error('临时任务目录不能位于受保护的插件目录')
  // Check both levels so a pre-existing symlink cannot redirect a card to another directory.
  for (const path of [parent, dir]) {
    if (create) ensureWorkspaceDir(path)
    else if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`临时任务目录不存在、不是目录或为符号链接：${path}`)
    }
  }
  return dir
}
