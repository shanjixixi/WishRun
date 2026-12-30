import { constants, chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve, win32 } from 'node:path'
import { iterateRows } from '../../shared/sqlite-rows.mjs'
import { inspectAttachmentBuffer, loadRepoImageAsset, detectRasterImage, MAX_ATTACHMENT_BYTES, buildAttachmentResponseHeaders } from '../../attachments.mjs'
import { inspectProjectAvatarBuffer, PROJECT_AVATAR_FILE_RE, MAX_PROJECT_AVATAR_BYTES } from '../../project-avatars.mjs'
import { ARTIFACT_ID_RE, ARTIFACT_LIMITS } from '../artifacts.mjs'
import { isValidGlobalSkillName, GLOBAL_SKILL_MAX_BYTES } from '../skill-library.mjs'
import { credentials } from '../remote-access/common.mjs'
import { sha256File } from '../backup-worker.mjs'
import { check, digest, LIMITS } from './archive.mjs'

const fold = path => path.normalize('NFC').toLowerCase()
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

// Only this diagnostic crosses the worker boundary. FS and JSON errors can
// contain host paths or excerpts from private files.
function assetError(path, detail, migrationReason = 'path') {
  const assetMessage = path.slice(0, 2048).replace(/[\x00-\x1f\x7f]/g, '\uFFFD') + ' — ' + detail
  return Object.assign(new Error(assetMessage), { migrationReason, assetMessage, detail })
}

function assetFailure(path, err) {
  if (err.assetMessage) return err
  const reason = err.migrationReason || (err.code === 'ENOSPC' ? 'space' : 'invalid')
  const detail = {
    path: '路径不安全，含链接或不是普通文件', changed: '复制期间文件发生变化',
    limit: '文件大小或数量超过迁移上限', space: '存储空间不足',
    ENOENT: '缺少文件', EACCES: '没有访问权限', EPERM: '没有访问权限',
    ENAMETOOLONG: '目标文件系统不支持此路径长度', EINVAL: '文件系统不支持此名称',
  }
  return assetError(path, detail[err.code] || detail[reason] || '资产内容或大小与记录不符', reason)
}

export function canonical(path) {
  check(typeof path === 'string' && path.length <= 2048 && !/[\\:\x00-\x1f\x7f*?"<>|]/.test(path), 'path')
  for (const segment of path.split('/')) {
    check(segment && !/[. ]$/.test(segment) && !reserved.test(segment), 'path')
  }
  return fold(path)
}

// For artifacts this is only a lookup key. validateFile requires the exact
// spelling and kind from the independently checked database inventory.
function assetKey(path, kind) {
  if (kind === 'artifact') return fold(path)
  try { return canonical(path) }
  catch {
    const device = path.split('/').some(part => reserved.test(part))
    throw assetError(path, device ? '路径含 Windows 保留名称' : '路径过长或含非法字符、空段或越界段')
  }
}

export function regular(base, rel) {
  canonical(rel)
  return regularFile(base, rel)
}

// The caller has checked the relative path using canonical or the artifact inventory.
function regularFile(base, rel) {
  const root = realpathSync(base)
  let p = root
  for (const piece of rel.split('/')) {
    p = join(p, piece)
    const st = lstatSync(p)
    check(!st.isSymbolicLink() && (st.isDirectory() || st.isFile() && st.nlink === 1), 'path')
  }
  check(realpathSync(p) === resolve(p) && statSync(p).isFile(), 'path')
  return p
}

// The archive member is always assets/<index>. Only the database can authorize
// an original name under artifacts/<id>/<version>/files/. Keep its spelling.
function artifactPath(base, name, entries, platform) {
  if (typeof name !== 'string') throw assetError(base, '产物文件名无效')
  const path = base + name
  if (path.length > 2048 || !name.isWellFormed() || win32.isAbsolute(name) || /[\\\x00-\x1f\x7f]/.test(name)) {
    throw assetError(path, '产物路径过长、为绝对路径或含非法字符')
  }
  const parts = name.split('/')
  let key = ''
  for (const [i, part] of parts.entries()) {
    if (!part || part === '.' || part === '..') throw assetError(path, '产物路径含空段或越界段')
    if (platform === 'win32') {
      const stem = part.split('.', 1)[0].trimEnd()
      try {
        canonical(part)
        check(!reserved.test(stem) && !/^(?:conin\$|conout\$|(?:com|lpt)[¹²³])$/i.test(stem))
      } catch { throw assetError(path, 'Windows 无法表示此文件名') }
    }
    // A directory may recur with the same spelling. Files may never alias
    // another file or a directory, even on a case-sensitive source disk.
    key += '/' + fold(part)
    const directory = i < parts.length - 1
    if (entries.has(key) && (!directory || entries.get(key) !== part)) {
      throw assetError(path, '文件或目录名称冲突（含大小写与 Unicode 等价名称）')
    }
    entries.set(key, directory ? part : null)
    if (entries.size > 2 * ARTIFACT_LIMITS.maxFiles) throw assetError(path, '产物文件和目录数量超过上限', 'limit')
  }
  return path
}

function inventory(db, platform = process.platform) {
  const files = new Map()
  const add = (path, kind, bytes, info = {}) => {
    const key = assetKey(path, kind)
    if (files.has(key)) throw assetError(path, '资产路径冲突')
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > LIMITS.asset) throw assetError(path, '文件大小无效或超限', 'limit')
    files.set(key, { path, kind, bytes, ...info })
  }
  for (const a of iterateRows(db.prepare('SELECT id,original_name,mime,rel_path,size,sha256 FROM attachments'))) {
    check(a.size <= MAX_ATTACHMENT_BYTES && a.rel_path.split('/').pop().startsWith(a.id + '.'))
    add('attachments/' + a.rel_path, 'attachment', a.size, { sha256: a.sha256, mime: a.mime, name: a.original_name })
  }
  for (const p of iterateRows(db.prepare("SELECT avatar_file FROM projects WHERE avatar_file<>''"))) {
    check(PROJECT_AVATAR_FILE_RE.test(p.avatar_file))
    add('project-avatars/' + p.avatar_file, 'avatar', 0)
  }
  for (const v of iterateRows(db.prepare('SELECT * FROM artifact_versions'))) {
    check(ARTIFACT_ID_RE.test(v.artifact_id) && Number.isSafeInteger(v.version) && v.version > 0 && v.dir === v.artifact_id + '/' + v.version)
    const base = 'artifacts/' + v.dir + '/'
    const items = JSON.parse(v.files_json)
    if (!Array.isArray(items) || items.length !== v.file_count || items.length > ARTIFACT_LIMITS.maxFiles || v.total_bytes > ARTIFACT_LIMITS.maxBytes) {
      throw assetError(base, '产物文件数不符或数量、总大小超限', 'invalid')
    }
    const entries = new Map()
    let bytes = 0
    for (const f of items) {
      const path = artifactPath(base + 'files/', f?.path, entries, platform)
      add(path, 'artifact', f.size)
      bytes += f.size
    }
    if (bytes !== v.total_bytes) throw assetError(base, '产物总大小与记录不符', 'invalid')
    add(base + 'archive.zip', 'artifact', v.archive_bytes)
  }
  return files
}

function validateFile(file, row, expect) {
  const bytes = statSync(file).size
  check(row.path === expect.path && row.kind === expect.kind && row.bytes === bytes)
  if (row.kind !== 'avatar') check(bytes === expect.bytes)
  if (row.kind === 'attachment') {
    check(row.sha256 === expect.sha256)
    check(inspectAttachmentBuffer(readFileSync(file), { claimedMime: expect.mime, originalName: expect.name }).mime === expect.mime)
  }
  if (row.kind === 'avatar') {
    check(bytes <= MAX_PROJECT_AVATAR_BYTES)
    inspectProjectAvatarBuffer(readFileSync(file), { originalName: row.path })
  }
}

const taskName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/

// The same contract applies before staging and after unpacking, including
// optional metadata. An inbox rejection is recoverable only at the source.
function validateSkill({ path, kind, bytes }) {
  const parts = path.split('/')
  const inbox = kind === 'inbox'
  const [name, leaf] = parts.slice(-2)
  if (parts[0] !== 'skills' || (inbox
    ? parts.length !== 5 || parts[1] !== '.inbox' || !taskName.test(parts[2]) || leaf !== 'SKILL.md'
    : parts.length !== 3 || !['SKILL.md', 'meta.json'].includes(leaf))) {
    throw assetError(path, '技能文件路径无效')
  }
  if (!isValidGlobalSkillName(name)) throw assetError(path, '非法技能名称')
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw assetError(path, '技能文件大小无效', 'invalid')
  if (bytes > GLOBAL_SKILL_MAX_BYTES) throw assetError(path, '技能文件超过 ' + GLOBAL_SKILL_MAX_BYTES + ' 字节', 'limit')
  return name
}

// Also exercise the importer's serialization at export time. JSON.parse can
// accept a deeply nested value that JSON.stringify cannot write back.
function pendingSkillMeta(path, file, sha256 = '') {
  const text = file ? readFileSync(file, 'utf8') : '{}'
  try {
    return JSON.stringify({ ...JSON.parse(text), sha256, approvedSha256: '', status: 'pending', reviewedAt: 0 })
  } catch { throw assetError(path, '技能元数据 JSON 无效或嵌套过深', 'invalid') }
}

function collectSkills(dataDir, stage) {
  const skipped = []
  const seen = new Set()
  function add(kind, folder, leaf) {
    const path = folder + '/' + leaf
    let source, row
    try {
      const key = assetKey(path, kind)
      source = regularFile(dataDir, path)
      row = { kind, path, bytes: statSync(source).size }
      validateSkill(row)
      if (seen.has(key)) throw assetError(path, '技能文件路径冲突')
      seen.add(key)
    } catch (err) {
      if (leaf === 'meta.json' && err.code === 'ENOENT') return
      const failure = assetFailure(path, err)
      if (kind === 'inbox' && (err.code === 'ENOENT' || err.migrationReason === 'path' || err.assetMessage)) {
        skipped.push({ path, reason: failure.detail })
        return
      }
      throw failure
    }
    // I/O failures, snapshot drift and bundle limits must never become skips.
    try { stage(kind, path, source, row) }
    catch (err) { throw assetFailure(path, err) }
  }

  function entries(path) {
    try { return readdirSync(join(dataDir, path), { withFileTypes: true }) }
    catch (err) { throw assetFailure(path, err) }
  }
  const root = lstatSync(join(dataDir, 'skills'), { throwIfNoEntry: false })
  if (!root) return skipped
  if (!root.isDirectory()) throw assetError('skills', '技能库不是普通目录或为链接')
  for (const entry of entries('skills')) {
    const path = 'skills/' + entry.name
    if (!entry.isDirectory()) throw assetError(path, '不是普通技能目录或为链接')
    if (entry.name !== '.inbox') {
      if (!isValidGlobalSkillName(entry.name)) throw assetError(path, '非法技能名称')
      add('skill', path, 'SKILL.md')
      add('skill', path, 'meta.json')
      continue
    }
    for (const task of entries(path)) {
      const folder = path + '/' + task.name
      if (!task.isDirectory() || !taskName.test(task.name)) {
        skipped.push({ path: folder, reason: task.isDirectory() ? '非法任务目录名' : '不是普通任务目录' })
        continue
      }
      for (const drop of entries(folder)) {
        const skill = folder + '/' + drop.name
        if (!drop.isDirectory() || !isValidGlobalSkillName(drop.name)) {
          skipped.push({ path: skill, reason: drop.isDirectory() ? '非法技能名称' : '不是普通技能目录' })
          continue
        }
        for (const file of entries(skill)) {
          if (file.name !== 'SKILL.md') skipped.push({ path: skill + '/' + file.name, reason: '收件箱杂项，仅迁移 SKILL.md' })
        }
        add('inbox', skill, 'SKILL.md')
      }
    }
  }
  return skipped
}

const imageId = (project, todo, path) => digest(JSON.stringify([project, todo || '', path]))
function referencedImages(db) {
  const refs = new Map()
  function add(projectId, todoId, relPath) {
    if (projectId && relPath && typeof relPath === 'string' && relPath.length < 2048) {
      refs.set(imageId(projectId, todoId, relPath), { projectId, todoId, relPath })
    }
  }
  function walk(e) {
    if (Array.isArray(e)) return e.forEach(walk)
    if (!e || typeof e !== 'object') return
    if (e.kind === 'repo_image') add(e.projectId, e.todoId, e.path)
    walk(e.before)
    walk(e.after)
  }
  for (const { evidence_json } of iterateRows(db.prepare('SELECT evidence_json FROM cards'))) walk(JSON.parse(evidence_json || '[]'))
  for (const { body } of iterateRows(db.prepare("SELECT content body FROM documents UNION ALL SELECT content FROM topic_messages UNION ALL SELECT evidence_json FROM cards UNION ALL SELECT deliverable_json FROM todos UNION ALL SELECT spec FROM todos UNION ALL SELECT timeline_json FROM todos UNION ALL SELECT build_chat_json FROM todos"))) {
    for (const [ref] of (body || '').matchAll(/\/api\/repo-asset\?[^\s)"'<>\\\x60\]}]+/g)) {
      const q = new URL(ref, 'http://localhost').searchParams
      add(q.get('projectId'), q.get('todoId'), q.get('path'))
    }
  }
  return refs
}

export function savedImage(db, dataDir, project, todo, path) {
  const id = imageId(project, todo, path)
  if (!db?.getKv?.('migration:v1')?.images?.includes(id)) return null
  let buffer
  try { buffer = readFileSync(regular(dataDir, 'migration-images/' + id)) }
  catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
  const type = detectRasterImage(buffer)
  check(type)
  return { buffer, headers: buildAttachmentResponseHeaders(type.mime, { filename: 'image' + type.ext }) }
}

// Work exclusively from the verified DB snapshot. Files are immutable by name
// (including avatar replacements). A lost reference aborts unless explicitly waived.
export function collectAssets({ db, dataDir, dir, manifest, sources, cloudflare, allowMissing }) {
  const missing = manifest.missing
  const stage = (kind, path, src, expect) => {
    check(manifest.assets.length < LIMITS.files - 4, 'limit')
    const dest = join(dir, 'asset-' + manifest.assets.length)
    if (Buffer.isBuffer(src)) writeFileSync(dest, src, { flag: 'wx', mode: 0o600 })
    else {
      const a = statSync(src)
      check(a.size <= LIMITS.asset, 'limit')
      copyFileSync(src, dest, constants.COPYFILE_EXCL)
      chmodSync(dest, 0o600)
      const b = statSync(src)
      check(a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && b.nlink === 1 && realpathSync(src) === src, 'changed')
    }
    const row = { path, kind, bytes: statSync(dest).size, sha256: sha256File(dest) }
    if (expect) validateFile(dest, row, expect)
    if (kind === 'skill' && path.endsWith('/meta.json')) pendingSkillMeta(path, dest)
    manifest.assets.push(row)
    sources.set(row, dest)
  }
  for (const file of inventory(db).values()) {
    try { stage(file.kind, file.path, regularFile(dataDir, file.path), file) }
    catch (err) {
      if (err.code !== 'ENOENT') throw assetFailure(file.path, err)
      missing.push(file.path)
    }
  }
  const proxy = {
    getTodo(id) { return db.prepare('SELECT project_id projectId,worktree_path worktreePath FROM todos WHERE id=?').get(id) },
    getProject(id) { return db.prepare('SELECT repo_path repoPath FROM projects WHERE id=?').get(id) },
    getKv(key) { return JSON.parse(db.prepare('SELECT value_json FROM kv_state WHERE key=?').get(key)?.value_json || 'null') },
  }
  for (const [id, ref] of referencedImages(db)) {
    const path = 'migration-images/' + id
    let image
    try {
      image = savedImage(proxy, dataDir, ref.projectId, ref.todoId, ref.relPath) || loadRepoImageAsset({ db: proxy, ...ref })
      check(detectRasterImage(image.buffer))
    } catch { missing.push(path); continue }
    stage('image', path, image.buffer)
  }
  if (missing.length && !allowMissing) {
    throw Object.assign(assetError(missing[0], '缺少引用的资产文件', 'missing'), { missing })
  }
  const skipped = collectSkills(dataDir, stage)
  if (cloudflare) {
    const bytes = Buffer.from(credentials(dataDir).read())
    check(bytes.length > 0, 'credential')
    const dest = join(dir, 'cf')
    writeFileSync(dest, bytes, { flag: 'wx', mode: 0o600 })
    manifest.private = { kind: 'cloudflare', bytes: bytes.length, sha256: digest(bytes) }
    sources.set(manifest.private, dest)
  }
  return skipped
}

function placeAsset(dir, path, file) {
  let parent = dir
  const parts = path.split('/')
  const name = parts.pop()
  for (const part of parts) {
    parent = join(parent, part)
    const st = lstatSync(parent, { throwIfNoEntry: false })
    if (!st) mkdirSync(parent, { mode: 0o700 })
    else if (!st.isDirectory()) throw assetError(path, '目标目录冲突或为链接')
  }
  const dest = join(parent, name)
  if (lstatSync(dest, { throwIfNoEntry: false })) throw assetError(path, '目标文件名冲突')
  renameSync(file, dest)
}

export function restoreAssets({ db, dir, manifest, files, platform = process.platform }) {
  const expected = inventory(db, platform), refs = referencedImages(db)
  const seen = new Set(), skills = new Set()
  const images = []
  for (const row of manifest.assets) {
    const path = row.path
    check(typeof path === 'string' && path.length <= 2048, 'path')
    const key = assetKey(path, row.kind)
    check(!seen.has(key))
    seen.add(key)
    const file = files.get(row)
    if (row.kind === 'inbox' || row.kind === 'skill') {
      const name = validateSkill(row)
      if (row.kind === 'skill') skills.add(name)
    } else if (row.kind === 'image') {
      const id = path.slice('migration-images/'.length)
      check(path === 'migration-images/' + id && refs.delete(id) && row.bytes <= MAX_ATTACHMENT_BYTES && detectRasterImage(readFileSync(file)))
    } else {
      check(expected.has(key))
      validateFile(file, row, expected.get(key))
      expected.delete(key)
    }
    try { placeAsset(dir, path, file) }
    catch (err) { throw assetFailure(path, err) }
    if (row.kind === 'image') images.push(path.slice('migration-images/'.length))
  }
  const absent = [...expected.values()].map(r => r.path).concat([...refs.keys()].map(k => 'migration-images/' + k))
  check(Array.isArray(manifest.missing) && manifest.missing.length === absent.length && absent.every(p => manifest.missing.includes(p)))
  for (const name of skills) {
    const body = 'skills/' + name + '/SKILL.md'
    const meta = 'skills/' + name + '/meta.json'
    if (!seen.has(fold(body))) throw assetError(body, '缺少技能文件')
    const file = join(dir, meta)
    const supplied = seen.has(fold(meta))
    const text = pendingSkillMeta(meta, supplied && file, sha256File(join(dir, body)))
    writeFileSync(file, text, { mode: 0o600, flag: supplied ? 'w' : 'wx' })
  }
  if (manifest.private) credentials(dir).write(readFileSync(files.get(manifest.private)), true)
  return images
}
