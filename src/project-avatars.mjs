// Zero-dependency project custom avatar validation and safe local disk persistence (#170).
// Stores opaque random filenames under `<dataDir>/project-avatars/`, strictly validated by raster magic bytes.
import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, extname, resolve } from 'node:path'
import { safeJoin } from './http.mjs'
import {
  IMAGE_EXT_TO_MIME,
  detectRasterImage,
  normalizeAttachmentMime,
  sanitizeOriginalName,
} from './attachments.mjs'
import {
  BLOCKED_ATTACHMENT_EXTENSIONS,
  MAX_PROJECT_AVATAR_BYTES,
  MAX_PROJECT_AVATAR_DIMENSION,
  MAX_PROJECT_AVATAR_MB,
  PROJECT_AVATAR_EXTENSIONS,
  PROJECT_AVATAR_MIMES,
  attachmentExtension,
  isBlockedAttachment,
} from './shared/attachment-types.mjs'

export const PROJECT_AVATAR_DIRNAME = 'project-avatars'
export const PROJECT_AVATAR_FILE_RE = /^pav-[0-9a-f]{12}\.(?:png|jpg|webp|gif)$/
export { MAX_PROJECT_AVATAR_BYTES, MAX_PROJECT_AVATAR_DIMENSION, MAX_PROJECT_AVATAR_MB, PROJECT_AVATAR_MIMES }

const SUPPORTED_AVATAR_TYPES_TEXT = 'PNG / JPEG / WebP / GIF'

function makeAvatarError(message, { code, status }) {
  return Object.assign(new Error(message), { code, status })
}

export function isValidProjectIdSegment(rawId) {
  const s = String(rawId || '').trim()
  if (!s || s.length > 128) return false
  if (s.includes('/') || s.includes('\\') || s.includes('..') || s.includes('\0')) return false
  return true
}

export function resolveProjectAvatarPath(dataDir, fileName) {
  const clean = String(fileName || '')
  if (!dataDir || !PROJECT_AVATAR_FILE_RE.test(clean)) return null
  return safeJoin(resolve(dataDir, PROJECT_AVATAR_DIRNAME), clean)
}

export function buildProjectAvatarUrl(projectId, updatedAt = 0) {
  const id = String(projectId || '').trim()
  if (!isValidProjectIdSegment(id)) return ''
  const v = Number(updatedAt || 0)
  return `/api/projects/${encodeURIComponent(id)}/avatar${Number.isFinite(v) && v > 0 ? `?v=${Math.floor(v)}` : ''}`
}

function writeFileAtomic(absPath, buffer) {
  const tmpPath = `${absPath}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmpPath, buffer)
    renameSync(tmpPath, absPath)
  } catch (err) {
    try { unlinkSync(tmpPath) } catch {}
    throw err
  }
}

/** Safely unlink a project avatar file inside `<dataDir>/project-avatars`; refuses symlinks and traversal. */
export function unlinkProjectAvatarFile(dataDir, fileName) {
  if (!dataDir || !fileName) return false
  const absPath = resolveProjectAvatarPath(dataDir, fileName)
  if (!absPath) return false
  let lst
  try {
    lst = lstatSync(absPath)
  } catch (err) {
    if (err?.code === 'ENOENT') return false
    throw err
  }
  if (!lst.isFile() || lst.isSymbolicLink()) {
    throw makeAvatarError('头像文件类型非法', { code: 'ATTACHMENT_INVALID', status: 403 })
  }
  try {
    unlinkSync(absPath)
    return true
  } catch (err) {
    if (err?.code === 'ENOENT') return false
    throw err
  }
}

/**
 * Strictly validate an uploaded project avatar buffer:
 *  1. non-empty and within MAX_PROJECT_AVATAR_BYTES (5 MB);
 *  2. reject executables / blocked extensions / blocked MIMEs (415 ATTACHMENT_BLOCKED_TYPE);
 *  3. reject unsupported claimed MIME or unsupported extension, including SVG (415 ATTACHMENT_UNSUPPORTED_TYPE);
 *  4. parse real binary magic bytes (PNG / JPEG / GIF / WebP); reject forged / corrupted bytes (400 ATTACHMENT_INVALID);
 *  5. reject claimed MIME or file extension mismatching the detected magic type (400 ATTACHMENT_INVALID);
 *  6. enforce pixel bounds 1..MAX_PROJECT_AVATAR_DIMENSION (400 ATTACHMENT_INVALID).
 */
export function inspectProjectAvatarBuffer(buf, { claimedMime = '', originalName = '' } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw makeAvatarError('上传文件为空，拒绝保存', { code: 'ATTACHMENT_INVALID', status: 400 })
  }
  if (buf.length > MAX_PROJECT_AVATAR_BYTES) {
    throw makeAvatarError(
      `图片体积 ${(buf.length / (1024 * 1024)).toFixed(2)} MB 超过上限 ${MAX_PROJECT_AVATAR_MB} MB`,
      { code: 'ATTACHMENT_TOO_LARGE', status: 413 },
    )
  }

  const normalizedClaim = normalizeAttachmentMime(claimedMime)
  const safeName = String(originalName || '') ? sanitizeOriginalName(originalName, '') : ''
  const ext = attachmentExtension(safeName)

  if (isBlockedAttachment(safeName, normalizedClaim)) {
    const what = BLOCKED_ATTACHMENT_EXTENSIONS.includes(ext) ? ext : normalizedClaim
    throw makeAvatarError(
      `不能上传可执行或安装程序文件 (${what})，项目头像仅支持 ${SUPPORTED_AVATAR_TYPES_TEXT} 图片`,
      { code: 'ATTACHMENT_BLOCKED_TYPE', status: 415 },
    )
  }

  if (
    normalizedClaim
    && normalizedClaim !== 'application/octet-stream'
    && !PROJECT_AVATAR_MIMES.includes(normalizedClaim)
  ) {
    throw makeAvatarError(
      `不支持的头像类型 (${normalizedClaim})，仅支持 ${SUPPORTED_AVATAR_TYPES_TEXT} 图片`,
      { code: 'ATTACHMENT_UNSUPPORTED_TYPE', status: 415 },
    )
  }

  if (ext && !PROJECT_AVATAR_EXTENSIONS.includes(ext)) {
    throw makeAvatarError(
      `不支持的头像扩展名 (${ext})，仅支持 ${SUPPORTED_AVATAR_TYPES_TEXT} 图片`,
      { code: 'ATTACHMENT_UNSUPPORTED_TYPE', status: 415 },
    )
  }

  const detected = detectRasterImage(buf)
  if (!detected) {
    throw makeAvatarError('图片文件已损坏或不是有效的受支持图片格式', { code: 'ATTACHMENT_INVALID', status: 400 })
  }

  if (normalizedClaim && normalizedClaim !== 'application/octet-stream' && detected.mime !== normalizedClaim) {
    throw makeAvatarError('图片内容与声明的类型不匹配', { code: 'ATTACHMENT_INVALID', status: 400 })
  }

  if (ext && IMAGE_EXT_TO_MIME[ext] !== detected.mime) {
    throw makeAvatarError('图片内容与文件扩展名不符', { code: 'ATTACHMENT_INVALID', status: 400 })
  }

  if (
    !detected.width || !detected.height
    || detected.width > MAX_PROJECT_AVATAR_DIMENSION
    || detected.height > MAX_PROJECT_AVATAR_DIMENSION
  ) {
    throw makeAvatarError(
      `头像图片尺寸超过上限 ${MAX_PROJECT_AVATAR_DIMENSION} 像素`,
      { code: 'ATTACHMENT_INVALID', status: 400 },
    )
  }

  return detected
}

export function assertProjectAvatarMutable(db, projectId) {
  const pid = String(projectId || '').trim()
  if (!isValidProjectIdSegment(pid)) {
    throw makeAvatarError('非法项目 ID', { code: 'ATTACHMENT_INVALID', status: 400 })
  }
  const meta = db.getProjectAvatarMeta(pid)
  if (!meta) {
    throw makeAvatarError(`项目不存在: ${pid}`, { code: 'ATTACHMENT_NOT_FOUND', status: 404 })
  }
  if (meta.systemKey) {
    throw makeAvatarError('系统项目不可修改', { code: 'ATTACHMENT_INVALID', status: 403 })
  }
  return meta
}

export function saveProjectAvatar({ db, dataDir, projectId, buffer, originalName = '', claimedMime = '' }) {
  if (!db || !dataDir) {
    throw makeAvatarError('头像存储未初始化', { code: 'ATTACHMENT_INVALID', status: 500 })
  }
  const meta = assertProjectAvatarMutable(db, projectId)
  const info = inspectProjectAvatarBuffer(buffer, { claimedMime, originalName })

  const fileName = `pav-${randomBytes(6).toString('hex')}${info.ext}`
  const absPath = resolveProjectAvatarPath(dataDir, fileName)
  if (!absPath) {
    throw makeAvatarError('头像存储路径校验失败', { code: 'ATTACHMENT_INVALID', status: 400 })
  }

  mkdirSync(dirname(absPath), { recursive: true })
  writeFileAtomic(absPath, buffer)

  const updatedAt = Math.max(Date.now(), Number(meta.avatarUpdatedAt || 0) + 1)
  let swap
  try {
    swap = db.setProjectAvatar(meta.id, { avatarFile: fileName, avatarUpdatedAt: updatedAt })
  } catch (err) {
    try { unlinkProjectAvatarFile(dataDir, fileName) } catch {}
    throw err
  }

  if (!swap.found || !swap.updated) {
    try { unlinkProjectAvatarFile(dataDir, fileName) } catch {}
    if (swap.system) throw makeAvatarError('系统项目不可修改', { code: 'ATTACHMENT_INVALID', status: 403 })
    throw makeAvatarError(`项目不存在: ${meta.id}`, { code: 'ATTACHMENT_NOT_FOUND', status: 404 })
  }

  let previousRemoved = false
  if (swap.previousAvatarFile && swap.previousAvatarFile !== fileName) {
    try {
      previousRemoved = unlinkProjectAvatarFile(dataDir, swap.previousAvatarFile)
    } catch {}
  }

  return {
    project: swap.project,
    mime: info.mime,
    width: info.width,
    height: info.height,
    size: buffer.length,
    previousRemoved,
  }
}

export function resetProjectAvatar({ db, dataDir, projectId }) {
  if (!db || !dataDir) {
    throw makeAvatarError('头像存储未初始化', { code: 'ATTACHMENT_INVALID', status: 500 })
  }
  const meta = assertProjectAvatarMutable(db, projectId)
  const swap = db.setProjectAvatar(meta.id, { avatarFile: '', avatarUpdatedAt: 0 })
  if (!swap.found) {
    throw makeAvatarError(`项目不存在: ${meta.id}`, { code: 'ATTACHMENT_NOT_FOUND', status: 404 })
  }
  if (swap.system) {
    throw makeAvatarError('系统项目不可修改', { code: 'ATTACHMENT_INVALID', status: 403 })
  }
  const hadPrevious = Boolean(swap.previousAvatarFile)
  let fileDeleted = false
  if (hadPrevious) {
    try {
      fileDeleted = unlinkProjectAvatarFile(dataDir, swap.previousAvatarFile)
    } catch {}
  }
  return {
    project: swap.project,
    removed: hadPrevious,
    fileDeleted,
  }
}

export function loadProjectAvatar({ db, dataDir, projectId, version = '' }) {
  const pid = String(projectId || '').trim()
  if (!isValidProjectIdSegment(pid)) {
    throw makeAvatarError('非法项目 ID', { code: 'ATTACHMENT_INVALID', status: 400 })
  }
  const meta = db.getProjectAvatarMeta(pid)
  if (!meta || !meta.avatarFile) {
    throw makeAvatarError('项目未设置自定义头像', { code: 'ATTACHMENT_NOT_FOUND', status: 404 })
  }
  const absPath = resolveProjectAvatarPath(dataDir, meta.avatarFile)
  if (!absPath) {
    throw makeAvatarError('头像路径越界', { code: 'ATTACHMENT_INVALID', status: 403 })
  }
  let lst
  try {
    lst = lstatSync(absPath)
  } catch {
    throw makeAvatarError('项目头像文件缺失', { code: 'ATTACHMENT_NOT_FOUND', status: 404 })
  }
  if (!lst.isFile() || lst.isSymbolicLink()) {
    throw makeAvatarError('头像文件类型非法', { code: 'ATTACHMENT_INVALID', status: 403 })
  }
  const ext = extname(meta.avatarFile).toLowerCase()
  const mime = IMAGE_EXT_TO_MIME[ext]
  if (!mime || !PROJECT_AVATAR_MIMES.includes(mime)) {
    throw makeAvatarError('头像文件类型非法', { code: 'ATTACHMENT_INVALID', status: 403 })
  }
  const buffer = readFileSync(absPath)
  const immutable = Boolean(version && String(version) === String(meta.avatarUpdatedAt || ''))
  const headers = {
    'content-type': mime,
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cache-control': immutable ? 'private, max-age=31536000, immutable' : 'private, no-cache',
    etag: `"${meta.avatarFile}"`,
  }
  return { buffer, headers, mime }
}
