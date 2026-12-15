import { t as translate } from './i18n/index.js'
// #57 Project avatar: pure helpers behind components/ProjectAvatar.jsx (node --test can import this file directly).
//
// Shape decision: a rounded block, not a circle. Agent avatars (AgentAvatar) are circles, so a project reads as
// "a workspace", not "a person"; the block sits in the same 16px icon slot (.ic-sb-icon) the old 10px
// .ic-project-dot used, with the radius scaled to the 5-6px status-label tier at 20px.
//
// Colour decision: background = project.accent (the existing projects.accent column + ProjectModal picker), text =
// one of two existing theme tokens, --avatar-ink or --avatar-paper. Those tokens only change between light and dark
// (no palette overrides them), so the choice is made once per accent: whichever token has the higher *worst-case*
// WCAG contrast against the accent across both themes. The luminances below are those four token values; the
// unit test re-derives them from styles/tokens.css, so a token edit without updating this table turns the test red.

export const AVATAR_TEXT_LUMINANCE = Object.freeze({
  ink: Object.freeze([0.0163, 0.0090]), // --avatar-ink light #16261A, dark #111A13
  paper: Object.freeze([0.9798, 0.8727]), // --avatar-paper light #FFFDF3, dark #EDF3DC
})

export const AVATAR_TEXT_TOKENS = Object.freeze({ ink: 'var(--avatar-ink)', paper: 'var(--avatar-paper)' })
// No valid accent: fall back to the palette's own block colour and its paired text token (both follow theme+palette).
export const AVATAR_FALLBACK = Object.freeze({ background: 'var(--accent-block)', color: 'var(--text-on-accent)' })

export const PROJECT_AVATAR_SIZES = Object.freeze({ sm: 20, md: 24 })

const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i

export function parseHexColor(value) {
  const s = String(value ?? '').trim()
  const m = HEX_RE.exec(s)
  if (!m) return null
  const h = m[1].length === 3 ? m[1].split('').map(c => c + c).join('') : m[1]
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16))
}

export function relativeLuminance([r, g, b]) {
  const lin = c => {
    const v = c / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

export function contrastRatio(l1, l2) {
  const [a, b] = l1 >= l2 ? [l1, l2] : [l2, l1]
  return (a + 0.05) / (b + 0.05)
}

// Returns { tone: 'ink'|'paper', worst: { ink, paper } } for a valid hex accent, null otherwise.
export function pickAvatarTone(accent, refs = AVATAR_TEXT_LUMINANCE) {
  const rgb = parseHexColor(accent)
  if (!rgb) return null
  const L = relativeLuminance(rgb)
  const worst = {
    ink: Math.min(...refs.ink.map(l => contrastRatio(L, l))),
    paper: Math.min(...refs.paper.map(l => contrastRatio(L, l))),
  }
  return { tone: worst.ink >= worst.paper ? 'ink' : 'paper', worst }
}

// First letter/number of displayName || name, upper-cased (CJK unchanged). A name with no letter/number (e.g. only
// an emoji) uses its first code point; an empty name returns '' and the component draws a folder glyph instead.
export function projectInitial(project) {
  const label = String(project?.displayName || project?.name || '').trim()
  if (!label) return ''
  const chars = Array.from(label)
  const ch = chars.find(c => /[\p{L}\p{N}]/u.test(c)) || chars[0]
  return ch.toUpperCase()
}

export function projectAvatarSize(size) {
  if (typeof size === 'number' && Number.isFinite(size) && size >= 12 && size <= 64) return Math.round(size)
  return PROJECT_AVATAR_SIZES[size] || PROJECT_AVATAR_SIZES.sm
}

// Everything ProjectAvatar renders, as plain data.
export function projectAvatarModel(project, size) {
  const px = projectAvatarSize(size)
  const pick = pickAvatarTone(project?.accent)
  const colors = pick
    ? { background: String(project.accent).trim(), color: AVATAR_TEXT_TOKENS[pick.tone] }
    : { ...AVATAR_FALLBACK }
  const initial = projectInitial(project)
  return {
    size: px,
    initial,
    tone: pick ? pick.tone : 'fallback',
    accentValid: Boolean(pick),
    background: colors.background,
    color: colors.color,
    label: String(project?.displayName || project?.name || '').trim() || translate('projectAvatar.unnamedProject'),
  }
}
