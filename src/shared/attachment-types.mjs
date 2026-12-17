// #71: attachment type table shared by the kernel (upload validation, response headers) and the frontend
// (composer pre-check, message rendering). No Node built-ins here: the frontend bundle imports this file.

/**
 * #75: the one per-file upload limit. The kernel (body reader, validator, repo images, local image materialization)
 * and the frontend (pre-checks, hints, error text) all read it from here, so changing it is a one-line edit.
 */
export const MAX_ATTACHMENT_MB = 50
export const MAX_ATTACHMENT_BYTES = MAX_ATTACHMENT_MB * 1024 * 1024 // 50 MiB per file

/** Human-readable limit for UI text, e.g. "50 MB". */
export function formatAttachmentLimit() {
  return `${MAX_ATTACHMENT_MB} MB`
}

/**
 * #75: executable / installer extensions that are never stored (HTTP 415 `ATTACHMENT_BLOCKED_TYPE`).
 * Everything else outside the image and document tables is accepted as a download-only `other` file.
 */
export const BLOCKED_ATTACHMENT_EXTENSIONS = Object.freeze([
  '.exe', '.msi', '.bat', '.cmd', '.com', '.scr', '.ps1', '.sh',
  '.app', '.dmg', '.pkg', '.deb', '.rpm', '.jar', '.dll', '.so', '.dylib',
])

/** Claimed MIME types of executables, checked as well so a renamed / extension-less binary is still refused. */
export const BLOCKED_ATTACHMENT_MIMES = Object.freeze([
  'application/x-msdownload',
  'application/x-msdos-program',
  'application/x-msi',
  'application/x-ms-installer',
  'application/vnd.microsoft.portable-executable',
  'application/x-executable',
  'application/x-sharedlib',
  'application/x-mach-binary',
  'application/x-sh',
  'application/x-shellscript',
  'text/x-shellscript',
  'application/x-bat',
  'application/java-archive',
  'application/x-java-archive',
  'application/x-apple-diskimage',
  'application/vnd.debian.binary-package',
  'application/x-debian-package',
  'application/x-rpm',
  'application/x-redhat-package-manager',
])

/** Stored MIME of every `other` attachment: always served as an opaque download. */
export const OTHER_ATTACHMENT_MIME = 'application/octet-stream'

export const IMAGE_ATTACHMENT_MIMES = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
])

/**
 * #170: project custom avatars derive from the shared attachment limits and raster image types above
 * (SVG excluded to avoid active XML markup) with tighter icon-appropriate size and dimension caps.
 */
export const PROJECT_AVATAR_MIMES = Object.freeze(
  IMAGE_ATTACHMENT_MIMES.filter(m => m !== 'image/svg+xml'),
)
export const PROJECT_AVATAR_EXTENSIONS = Object.freeze(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
export const PROJECT_AVATAR_ACCEPT = PROJECT_AVATAR_MIMES.join(',')
export const MAX_PROJECT_AVATAR_MB = Math.min(5, MAX_ATTACHMENT_MB)
export const MAX_PROJECT_AVATAR_BYTES = MAX_PROJECT_AVATAR_MB * 1024 * 1024
export const MAX_PROJECT_AVATAR_DIMENSION = 4096

/** Human-readable project avatar upload limit for UI text, e.g. "5 MB". */
export function formatProjectAvatarLimit() {
  return `${MAX_PROJECT_AVATAR_MB} MB`
}

/**
 * Non-image documents accepted as attachments, keyed by lower-case extension.
 * `kind: 'text'` files are UTF-8 text the UI may preview inline; `kind: 'binary'` files are download-only.
 * `magic` is the byte signature the kernel requires for binary types (text types are checked as UTF-8 instead).
 */
export const DOCUMENT_ATTACHMENT_TYPES = Object.freeze({
  '.txt': { mime: 'text/plain', kind: 'text', label: 'TXT', icon: 'text' },
  '.md': { mime: 'text/markdown', kind: 'text', label: 'Markdown', icon: 'text', markdown: true },
  '.markdown': { mime: 'text/markdown', kind: 'text', label: 'Markdown', icon: 'text', markdown: true },
  '.csv': { mime: 'text/csv', kind: 'text', label: 'CSV', icon: 'sheet' },
  '.tsv': { mime: 'text/tab-separated-values', kind: 'text', label: 'TSV', icon: 'sheet' },
  '.json': { mime: 'application/json', kind: 'text', label: 'JSON', icon: 'code' },
  '.jsonl': { mime: 'application/x-ndjson', kind: 'text', label: 'JSONL', icon: 'code' },
  '.log': { mime: 'text/plain', kind: 'text', label: 'LOG', icon: 'text' },
  '.yaml': { mime: 'application/yaml', kind: 'text', label: 'YAML', icon: 'code' },
  '.yml': { mime: 'application/yaml', kind: 'text', label: 'YAML', icon: 'code' },
  '.toml': { mime: 'application/toml', kind: 'text', label: 'TOML', icon: 'code' },
  '.xml': { mime: 'application/xml', kind: 'text', label: 'XML', icon: 'code' },
  '.pdf': { mime: 'application/pdf', kind: 'binary', label: 'PDF', icon: 'pdf', magic: 'pdf' },
  '.docx': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'binary', label: 'Word', icon: 'doc', magic: 'zip' },
  '.xlsx': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'binary', label: 'Excel', icon: 'sheet', magic: 'zip' },
  '.pptx': { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', kind: 'binary', label: 'PowerPoint', icon: 'slides', magic: 'zip' },
  '.doc': { mime: 'application/msword', kind: 'binary', label: 'Word', icon: 'doc', magic: 'ole' },
  '.xls': { mime: 'application/vnd.ms-excel', kind: 'binary', label: 'Excel', icon: 'sheet', magic: 'ole' },
  '.ppt': { mime: 'application/vnd.ms-powerpoint', kind: 'binary', label: 'PowerPoint', icon: 'slides', magic: 'ole' },
  '.zip': { mime: 'application/zip', kind: 'binary', label: 'ZIP', icon: 'archive', magic: 'zip' },
})

const DOCUMENT_MIME_SET = new Set(Object.values(DOCUMENT_ATTACHMENT_TYPES).map(t => t.mime))

/** Extra MIME strings browsers / OSes send for the same files (mapped by extension afterwards). */
export const DOCUMENT_MIME_ALIASES = Object.freeze([
  'text/x-markdown',
  'text/x-log',
  'text/yaml',
  'text/x-yaml',
  'application/x-yaml',
  'text/xml',
  'application/x-zip-compressed',
  'application/x-pdf',
])

export const DOCUMENT_EXTENSIONS = Object.freeze(Object.keys(DOCUMENT_ATTACHMENT_TYPES))

/**
 * `accept` attribute shared by every attachment file picker (composer + knowledge base).
 * #75: any non-executable file is accepted (unknown types fall back to `other`), so the picker is not filtered:
 * an empty `accept` lists every file. Executables are refused by the pre-check and by the kernel (415).
 */
export const ATTACHMENT_ACCEPT = ''

/**
 * #75: drop C0 controls, DEL and every Unicode format character (zero-width, bidi overrides, BOM) anywhere in a
 * file name. The kernel's stored / download name (sanitizeOriginalName) applies the same rule first, so the name
 * the type check sees is the name that is stored and downloaded: "evil.exe\0", "evil.e\u0001xe" and
 * "x.ex\u200be" all read as ".exe" instead of slipping through as an unknown type.
 */
export function cleanAttachmentName(name) {
  return String(name || '').replace(/[\u0000-\u001f\u007f\p{Cf}]/gu, '')
}

export function attachmentExtension(name) {
  // Trailing dots / spaces are dropped as well: Windows strips them on save, so "run.exe." must read as ".exe".
  const m = /(\.[A-Za-z0-9]{1,10})$/.exec(cleanAttachmentName(name).trim().replace(/[\s.]+$/u, ''))
  return m ? m[1].toLowerCase() : ''
}

/** True when a file must be refused: executable / installer extension or claimed executable MIME. */
export function isBlockedAttachment(name, mime = '') {
  if (BLOCKED_ATTACHMENT_EXTENSIONS.includes(attachmentExtension(name))) return true
  const m = String(mime || '').split(';')[0].trim().toLowerCase()
  return BLOCKED_ATTACHMENT_MIMES.includes(m)
}

export function documentTypeForName(name) {
  return DOCUMENT_ATTACHMENT_TYPES[attachmentExtension(name)] || null
}

/** True when a claimed MIME belongs to the document table (or is a known alias / generic text type). */
export function isDocumentMime(mime) {
  const m = String(mime || '').split(';')[0].trim().toLowerCase()
  return DOCUMENT_MIME_SET.has(m) || DOCUMENT_MIME_ALIASES.includes(m)
}

/**
 * Render branch of a stored attachment: 'image' | 'text' (previewable) | 'binary' (known document, download only)
 * | 'other' (#75: any other file, stored as application/octet-stream, download only, never previewed).
 * Decided from the kernel-stored MIME first, then the original file name.
 */
export function attachmentKind(att) {
  const mime = String(att?.mime || '').split(';')[0].trim().toLowerCase()
  if (IMAGE_ATTACHMENT_MIMES.includes(mime)) return 'image'
  // The kernel stores every non-image, non-document upload as octet-stream: never trust the name to upgrade it.
  if (mime === OTHER_ATTACHMENT_MIME) return 'other'
  const byName = documentTypeForName(att?.originalName)
  if (byName) return byName.kind
  if (mime.startsWith('text/') || mime === 'application/json') return 'text'
  if (mime.startsWith('image/')) return 'image'
  return 'binary'
}

/** Display metadata (label + icon key + markdown flag) for any stored attachment. */
export function attachmentTypeInfo(att) {
  const kind = attachmentKind(att)
  if (kind === 'image') {
    const ext = attachmentExtension(att?.originalName).replace('.', '').toUpperCase()
    return { kind, label: ext || '图片', icon: 'image', markdown: false }
  }
  if (kind === 'other') {
    const ext = attachmentExtension(att?.originalName).replace('.', '').toUpperCase()
    return { kind, label: ext || '文件', icon: 'file', markdown: false }
  }
  const byName = documentTypeForName(att?.originalName)
  if (byName) return { kind, label: byName.label, icon: byName.icon, markdown: Boolean(byName.markdown) }
  const mime = String(att?.mime || '').toLowerCase()
  for (const t of Object.values(DOCUMENT_ATTACHMENT_TYPES)) {
    if (t.mime === mime) return { kind, label: t.label, icon: t.icon, markdown: Boolean(t.markdown) }
  }
  return { kind, label: '文件', icon: kind === 'text' ? 'text' : 'file', markdown: false }
}

const ATTACHMENT_ID_SAFE = /^[A-Za-z0-9_-]{4,64}$/

/**
 * Same-origin relative URL of a stored attachment. Always built from the id (never from a stored absolute URL),
 * so pages opened over a public HTTPS domain never request mixed-content http:// resources.
 */
export function attachmentHref(att) {
  const id = String(att?.id || '').trim()
  if (!ATTACHMENT_ID_SAFE.test(id)) return ''
  return `/api/attachments/${encodeURIComponent(id)}`
}

/** True when a File-like object matches the allowed raster image MIME/extension rules for project avatars. */
export function isSupportedProjectAvatarFile(file) {
  if (!file) return false
  const name = String(file.name || '')
  const rawMime = String(file.type || '').split(';')[0].trim().toLowerCase()
  const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime
  if (isBlockedAttachment(name, mime)) return false
  const ext = attachmentExtension(name)
  if (mime) {
    if (!PROJECT_AVATAR_MIMES.includes(mime)) return false
    if (ext && !PROJECT_AVATAR_EXTENSIONS.includes(ext)) return false
    return true
  }
  return Boolean(ext && PROJECT_AVATAR_EXTENSIONS.includes(ext))
}

/** Client-side pre-check matching kernel project avatar validation: '' | 'invalid' | 'empty' | 'blocked' | 'unsupported' | 'too_large'. */
export function projectAvatarRejection(file) {
  if (!file) return 'invalid'
  const size = Number(file.size)
  if (!Number.isFinite(size) || size <= 0) return 'empty'
  if (isBlockedAttachment(file.name, file.type)) return 'blocked'
  if (!isSupportedProjectAvatarFile(file)) return 'unsupported'
  if (size > MAX_PROJECT_AVATAR_BYTES) return 'too_large'
  return ''
}
