// Shared, zero-dependency file kind / MIME / path-anchor helpers used by both the kernel (src/local-files.mjs)
// and the frontend renderer (frontend/src/lib/markdown.js, FilePreviewDrawer.jsx). No Node built-ins allowed.

// The drawer receives the system key on the card because system projects are hidden from project lists.
export function deliverableBaseDir(todo, project) {
  const systemKey = project ? project.systemKey : todo?.projectSystemKey
  return systemKey === 'adhoc' ? todo?.deliverable?.workspaceDir || '' : ''
}

export const LOCAL_FILE_TYPES = Object.freeze({
  // Images
  '.png': { mime: 'image/png', kind: 'image', label: 'PNG', materializable: true },
  '.jpg': { mime: 'image/jpeg', kind: 'image', label: 'JPEG', materializable: true },
  '.jpeg': { mime: 'image/jpeg', kind: 'image', label: 'JPEG', materializable: true },
  '.webp': { mime: 'image/webp', kind: 'image', label: 'WebP', materializable: true },
  '.gif': { mime: 'image/gif', kind: 'image', label: 'GIF', materializable: true },
  '.svg': { mime: 'image/svg+xml', kind: 'image', label: 'SVG', materializable: true },
  '.bmp': { mime: 'image/bmp', kind: 'image', label: 'BMP' },
  '.ico': { mime: 'image/x-icon', kind: 'image', label: 'ICO' },
  '.avif': { mime: 'image/avif', kind: 'image', label: 'AVIF' },

  // Markdown
  '.md': { mime: 'text/markdown', kind: 'markdown', label: 'Markdown' },
  '.markdown': { mime: 'text/markdown', kind: 'markdown', label: 'Markdown' },
  '.mdx': { mime: 'text/markdown', kind: 'markdown', label: 'MDX' },

  // Tabular text
  '.csv': { mime: 'text/csv', kind: 'csv', label: 'CSV' },
  '.tsv': { mime: 'text/tab-separated-values', kind: 'csv', label: 'TSV' },

  // Sandboxed HTML report preview
  '.html': { mime: 'text/html', kind: 'html', label: 'HTML' },
  '.htm': { mime: 'text/html', kind: 'html', label: 'HTML' },

  // PDF
  '.pdf': { mime: 'application/pdf', kind: 'pdf', label: 'PDF' },

  // Audio & video (served with HTTP 206 Range streaming)
  '.mp4': { mime: 'video/mp4', kind: 'video', label: 'MP4' },
  '.m4v': { mime: 'video/mp4', kind: 'video', label: 'M4V' },
  '.webm': { mime: 'video/webm', kind: 'video', label: 'WebM' },
  '.mov': { mime: 'video/quicktime', kind: 'video', label: 'MOV' },
  '.mp3': { mime: 'audio/mpeg', kind: 'audio', label: 'MP3' },
  '.wav': { mime: 'audio/wav', kind: 'audio', label: 'WAV' },
  '.m4a': { mime: 'audio/mp4', kind: 'audio', label: 'M4A' },
  '.ogg': { mime: 'audio/ogg', kind: 'audio', label: 'OGG' },
  '.flac': { mime: 'audio/flac', kind: 'audio', label: 'FLAC' },
  '.aac': { mime: 'audio/aac', kind: 'audio', label: 'AAC' },

  // Text / structured data / code
  '.txt': { mime: 'text/plain', kind: 'text', label: 'TXT' },
  '.log': { mime: 'text/plain', kind: 'text', label: 'LOG' },
  '.json': { mime: 'application/json', kind: 'text', label: 'JSON' },
  '.jsonl': { mime: 'application/x-ndjson', kind: 'text', label: 'JSONL' },
  '.yaml': { mime: 'application/yaml', kind: 'text', label: 'YAML' },
  '.yml': { mime: 'application/yaml', kind: 'text', label: 'YAML' },
  '.toml': { mime: 'application/toml', kind: 'text', label: 'TOML' },
  '.xml': { mime: 'application/xml', kind: 'text', label: 'XML' },
  '.plist': { mime: 'application/xml', kind: 'text', label: 'PLIST' },
  '.ini': { mime: 'text/plain', kind: 'text', label: 'INI' },
  '.conf': { mime: 'text/plain', kind: 'text', label: 'CONF' },
  '.cfg': { mime: 'text/plain', kind: 'text', label: 'CFG' },
  '.mjs': { mime: 'text/javascript', kind: 'text', label: 'MJS' },
  '.cjs': { mime: 'text/javascript', kind: 'text', label: 'CJS' },
  '.js': { mime: 'text/javascript', kind: 'text', label: 'JS' },
  '.jsx': { mime: 'text/javascript', kind: 'text', label: 'JSX' },
  '.ts': { mime: 'text/typescript', kind: 'text', label: 'TS' },
  '.tsx': { mime: 'text/typescript', kind: 'text', label: 'TSX' },
  '.py': { mime: 'text/x-python', kind: 'text', label: 'Python' },
  '.rb': { mime: 'text/x-ruby', kind: 'text', label: 'Ruby' },
  '.go': { mime: 'text/x-go', kind: 'text', label: 'Go' },
  '.rs': { mime: 'text/x-rust', kind: 'text', label: 'Rust' },
  '.java': { mime: 'text/x-java', kind: 'text', label: 'Java' },
  '.kt': { mime: 'text/plain', kind: 'text', label: 'Kotlin' },
  '.swift': { mime: 'text/plain', kind: 'text', label: 'Swift' },
  '.c': { mime: 'text/x-c', kind: 'text', label: 'C' },
  '.cc': { mime: 'text/x-c++', kind: 'text', label: 'C++' },
  '.cpp': { mime: 'text/x-c++', kind: 'text', label: 'C++' },
  '.h': { mime: 'text/x-c', kind: 'text', label: 'H' },
  '.hpp': { mime: 'text/x-c++', kind: 'text', label: 'HPP' },
  '.cs': { mime: 'text/plain', kind: 'text', label: 'C#' },
  '.php': { mime: 'text/plain', kind: 'text', label: 'PHP' },
  '.sh': { mime: 'text/x-shellscript', kind: 'text', label: 'Shell' },
  '.zsh': { mime: 'text/x-shellscript', kind: 'text', label: 'Zsh' },
  '.bash': { mime: 'text/x-shellscript', kind: 'text', label: 'Bash' },
  '.fish': { mime: 'text/plain', kind: 'text', label: 'Fish' },
  '.css': { mime: 'text/css', kind: 'text', label: 'CSS' },
  '.scss': { mime: 'text/plain', kind: 'text', label: 'SCSS' },
  '.less': { mime: 'text/plain', kind: 'text', label: 'LESS' },
  '.vue': { mime: 'text/plain', kind: 'text', label: 'Vue' },
  '.svelte': { mime: 'text/plain', kind: 'text', label: 'Svelte' },
  '.astro': { mime: 'text/plain', kind: 'text', label: 'Astro' },
  '.sql': { mime: 'application/sql', kind: 'text', label: 'SQL' },
  '.graphql': { mime: 'text/plain', kind: 'text', label: 'GraphQL' },
  '.gql': { mime: 'text/plain', kind: 'text', label: 'GraphQL' },
  '.diff': { mime: 'text/x-diff', kind: 'text', label: 'Diff' },
  '.patch': { mime: 'text/x-diff', kind: 'text', label: 'Patch' },

  // Downloadable binary documents & archives
  '.docx': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'binary', label: 'Word' },
  '.xlsx': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'binary', label: 'Excel' },
  '.pptx': { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', kind: 'binary', label: 'PowerPoint' },
  '.doc': { mime: 'application/msword', kind: 'binary', label: 'Word' },
  '.xls': { mime: 'application/vnd.ms-excel', kind: 'binary', label: 'Excel' },
  '.ppt': { mime: 'application/vnd.ms-powerpoint', kind: 'binary', label: 'PowerPoint' },
  '.zip': { mime: 'application/zip', kind: 'binary', label: 'ZIP' },
  '.tar': { mime: 'application/x-tar', kind: 'binary', label: 'TAR' },
  '.gz': { mime: 'application/gzip', kind: 'binary', label: 'GZIP' },
  '.7z': { mime: 'application/x-7z-compressed', kind: 'binary', label: '7Z' },
})

const EXTENSIONLESS_TEXT_NAMES = new Set([
  'README',
  'LICENSE',
  'LICENCE',
  'CHANGELOG',
  'NOTICE',
  'AUTHORS',
  'MAKEFILE',
  'DOCKERFILE',
  'PROCFILE',
  'GEMFILE',
])

// Distinguishes host filesystem POSIX roots from SPA/HTTP root-relative routes (/api/..., /web/..., /dist/...).
const HOST_ABS_PATH_RE = /^\/(?:Users|home|tmp|private\/tmp|private\/var|var\/folders|var\/tmp|Volumes|volume\d+|opt|mnt|media|srv|root)\//
const TILDE_PATH_RE = /^~\/.+/
const FILE_URI_RE = /^file:\/\//i

export function extractFileExtension(filePath) {
  const base = String(filePath || '').split(/[?#]/)[0].split('/').pop() || ''
  if (!base || base === '.' || base === '..') return ''
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return ''
  return base.slice(dot).toLowerCase()
}

export function fileBasename(filePath) {
  const clean = String(filePath || '').split(/[?#]/)[0].replace(/\/+$/, '')
  const seg = clean.split('/').pop()
  return seg || clean || 'file'
}

export function fileDirname(filePath) {
  const clean = String(filePath || '').split(/[?#]/)[0].replace(/\/+$/, '')
  const idx = clean.lastIndexOf('/')
  if (idx <= 0) return idx === 0 ? '/' : ''
  return clean.slice(0, idx)
}

export function classifyLocalFile(filePath) {
  const ext = extractFileExtension(filePath)
  const hit = ext ? LOCAL_FILE_TYPES[ext] : null
  if (hit) return { ext, ...hit }
  const upperBase = fileBasename(filePath).toUpperCase()
  if (EXTENSIONLESS_TEXT_NAMES.has(upperBase) || /\.env\.(?:example|sample|template)$/i.test(fileBasename(filePath))) {
    return { ext, mime: 'text/plain', kind: 'text', label: 'TEXT' }
  }
  return { ext, mime: 'application/octet-stream', kind: 'binary', label: ext ? ext.slice(1).toUpperCase() : '文件' }
}

/** True when a Markdown href/src denotes a host local filesystem path (not an HTTP root-relative API/asset route). */
export function isHostLocalRef(raw) {
  const s = String(raw || '').trim()
  if (!s) return false
  if (FILE_URI_RE.test(s) || TILDE_PATH_RE.test(s)) return true
  if (s.startsWith('/api/') || s.startsWith('/web/') || s.startsWith('/dist/') || s === '/favicon.ico') return false
  return HOST_ABS_PATH_RE.test(s)
}

/**
 * Strip optional `#L10` / `#L10-L25` / `:10` / `:10-25` line suffix and `file://` prefix (local host only).
 * Returns `{ path, lineStart, lineEnd }` or `null` when malformed (e.g. remote `file://evil.com/...` host).
 */
export function splitLocalRef(raw) {
  let s = String(raw || '').trim()
  if (!s || /[\u0000-\u001f\u007f]/.test(s)) return null
  if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1).trim()
  if (!s) return null

  let lineStart = 0
  let lineEnd = 0
  const hashIdx = s.indexOf('#')
  if (hashIdx >= 0) {
    const frag = s.slice(hashIdx + 1)
    s = s.slice(0, hashIdx)
    const lm = /^L?(\d+)(?:-L?(\d+))?$/i.exec(frag)
    if (lm) {
      lineStart = Math.max(1, Number(lm[1]) || 0)
      lineEnd = lm[2] ? Math.max(lineStart, Number(lm[2]) || lineStart) : lineStart
    }
  }
  const qIdx = s.indexOf('?')
  if (qIdx >= 0) s = s.slice(0, qIdx)

  if (FILE_URI_RE.test(s)) {
    let parsed
    try {
      parsed = new URL(s)
    } catch {
      return null
    }
    const host = (parsed.hostname || '').toLowerCase()
    if (host && host !== 'localhost') return null
    try {
      s = decodeURIComponent(parsed.pathname || '')
    } catch {
      return null
    }
    if (!s || s.includes('\0')) return null
  }

  // Tolerate `:line` or `:line:col` suffix emitted by compilers/agents (e.g. /path/a.mjs:42 or :42:7).
  if (!lineStart) {
    const cm = /:(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/.exec(s)
    if (cm && cm.index > 1) {
      const candidate = s.slice(0, cm.index)
      if (extractFileExtension(candidate)) {
        lineStart = Math.max(1, Number(cm[1]) || 0)
        lineEnd = cm[2] ? Math.max(lineStart, Number(cm[2]) || lineStart) : lineStart
        s = candidate
      }
    }
  }

  return s ? { path: s, lineStart, lineEnd } : null
}

/** Build a same-origin relative URL for /api/local-file so LAN, localhost, and HTTPS tunnels all stay same-origin. */
export function buildLocalFileUrl(filePath, { base = '', projectId = '', download = false, meta = false, literal = false } = {}) {
  const params = new URLSearchParams()
  params.set('path', String(filePath || ''))
  if (base) params.set('base', String(base))
  if (literal) params.set('literal', '1')
  if (projectId) params.set('projectId', String(projectId))
  if (meta) params.set('meta', '1')
  if (download) params.set('download', '1')
  return `/api/local-file?${params.toString()}`
}

/**
 * Rewrite hard-coded loopback / LAN / CGNAT (Tailscale) URLs targeting this kernel's own `/api/...` routes
 * into same-origin relative paths so links remain valid across LAN IPs and remote HTTPS reverse proxies.
 */
export function normalizeKernelApiUrl(rawUrl) {
  const s = String(rawUrl || '').trim()
  if (!/^https?:\/\//i.test(s)) return s
  let u
  try {
    u = new URL(s)
  } catch {
    return s
  }
  if (!/^\/api\/(?:attachments|documents|repo-asset|local-file)(?:\/|$)/.test(u.pathname)) return s
  const h = (u.hostname || '').toLowerCase()
  const isLocal = h === 'localhost'
    || h === '0.0.0.0'
    || h === '::1'
    || h === '[::1]'
    || h.endsWith('.local')
    || (() => {
      const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
      if (!m) return false
      const a = Number(m[1])
      const b = Number(m[2])
      return a === 127
        || a === 10
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 168)
        || (a === 169 && b === 254)
        || (a === 100 && b >= 64 && b <= 127)
    })()
  if (!isLocal) return s
  return `${u.pathname}${u.search}${u.hash}`
}

/** Lightweight RFC 4180-tolerant CSV/TSV parser capped at `maxRows` for inline drawer preview. */
export function parseDelimitedPreview(text, { delimiter = ',', maxRows = 200, maxCols = 40 } = {}) {
  const src = String(text || '').replace(/^\ufeff/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === delimiter) {
      if (row.length < maxCols) row.push(field)
      field = ''
    } else if (ch === '\n') {
      if (row.length < maxCols) row.push(field)
      if (row.some(cell => cell.length > 0)) rows.push(row)
      row = []
      field = ''
      if (rows.length >= maxRows + 1) break
    } else {
      field += ch
    }
  }
  if (rows.length < maxRows + 1 && (field.length > 0 || row.length > 0)) {
    if (row.length < maxCols) row.push(field)
    if (row.some(cell => cell.length > 0)) rows.push(row)
  }
  const truncatedRows = rows.length > maxRows
  const body = truncatedRows ? rows.slice(0, maxRows) : rows
  return { headers: body[0] || [], rows: body.slice(1), truncatedRows }
}
