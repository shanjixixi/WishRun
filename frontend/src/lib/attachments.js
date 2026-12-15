import { t as translate } from './i18n/index.js'
// #71 message attachments: render-branch helpers shared by MessageAttachments and node --test (no JSX here).
import {
  ATTACHMENT_ACCEPT,
  IMAGE_ATTACHMENT_MIMES,
  MAX_ATTACHMENT_BYTES,
  attachmentHref,
  attachmentKind,
  attachmentTypeInfo,
  formatAttachmentLimit,
  isBlockedAttachment,
} from '../../../src/shared/attachment-types.mjs'

export { ATTACHMENT_ACCEPT, MAX_ATTACHMENT_BYTES, attachmentHref, attachmentKind, attachmentTypeInfo, formatAttachmentLimit, isBlockedAttachment }

/** Text previews stop after this many characters (the file itself is still downloadable in full). */
export const TEXT_PREVIEW_MAX_CHARS = 200_000

/**
 * Upload pre-check (composer + knowledge base). #75: every file is accepted except executables / installers, which
 * the kernel refuses with 415 anyway; images, documents and unknown types (`other`) all pass.
 */
export function isSupportedAttachmentFile(file) {
  if (!file) return false
  return !isBlockedAttachment(file.name, file.type)
}

/** True when an upload must be refused before it starts: blocked type or over the shared per-file limit. */
export function attachmentRejection(file) {
  if (!file) return 'invalid'
  if (!isSupportedAttachmentFile(file)) return 'blocked'
  if (Number(file.size) > MAX_ATTACHMENT_BYTES) return 'too_large'
  return ''
}

export function isImageAttachment(att) {
  return attachmentKind(att) === 'image'
}

/** Split one message's attachments into the image gallery and the document list (order preserved). */
export function splitAttachments(list) {
  const images = []
  const documents = []
  for (const att of Array.isArray(list) ? list : []) {
    if (!att || !attachmentHref(att)) continue
    if (attachmentKind(att) === 'image') images.push(att)
    else documents.push(att)
  }
  return { images, documents }
}

/** Markdown line used by "复制消息": images as `![]()`, documents as plain links. Always relative URLs. */
export function attachmentCopyLine(att) {
  const href = attachmentHref(att)
  if (!href) return ''
  const label = String(att?.originalName || att?.id || translate('common.attachments')).replace(/[[\]]/g, '')
  return attachmentKind(att) === 'image' ? `![${label}](${href})` : `[${label}](${href})`
}

/** Wrap-around gallery step used by the lightbox (←/→ and the on-screen arrows). */
export function stepGalleryIndex(index, delta, length) {
  const n = Number(length) || 0
  if (n <= 0) return 0
  const i = Number(index) || 0
  return (((i + delta) % n) + n) % n
}

/** Clip a text preview; returns `{ text, truncated }`. */
export function clipPreviewText(raw, max = TEXT_PREVIEW_MAX_CHARS) {
  const s = String(raw ?? '')
  return s.length > max ? { text: s.slice(0, max), truncated: true } : { text: s, truncated: false }
}

/** Short label for a pending (not yet sent) file in the composer tray. */
export function pendingFileKind(file) {
  const mime = String(file?.type || '').toLowerCase()
  if (mime.startsWith('image/')) return 'image'
  if (/\.(?:png|jpe?g|webp|gif|svg)$/i.test(String(file?.name || ''))) return 'image'
  return 'document'
}
