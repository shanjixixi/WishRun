// #49 palette token parser + WCAG contrast matrix (shared by test/k49-palettes.test.mjs and evidence/k49-palettes).
import assert from 'node:assert/strict'
import { PALETTES } from '../../frontend/src/lib/theme.js'

export function parseTokens(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const blocks = []
  const re = /([^{}]+)\{([^{}]*)\}/g
  let m
  while ((m = re.exec(clean))) {
    const selector = m[1].trim().replace(/\s+/g, ' ')
    const decls = {}
    for (const d of m[2].split(';')) {
      const i = d.indexOf(':')
      if (i < 0) continue
      const k = d.slice(0, i).trim()
      if (k.startsWith('--')) decls[k.slice(2)] = d.slice(i + 1).trim()
    }
    blocks.push({ selector, decls, index: m.index })
  }
  const find = pred => blocks.filter(b => pred(b.selector))
  const baseLight = find(s => s.includes(':root[data-theme="light"]') && !s.includes('data-palette'))
  const baseDark = find(s => s.includes(':root[data-theme="dark"]') && !s.includes('data-palette'))
  const palettes = {}
  for (const b of blocks) {
    const pm = b.selector.match(/data-palette="([a-z-]+)"/)
    if (!pm) continue
    const mode = /data-theme="dark"|\.dark/.test(b.selector) ? 'dark' : 'light'
    palettes[pm[1]] ||= {}
    assert.equal(palettes[pm[1]][mode], undefined, `${pm[1]} ${mode} declared twice`)
    palettes[pm[1]][mode] = b
  }
  return { blocks, baseLight, baseDark, palettes }
}

export const toRgb = value => {
  const v = String(value).trim()
  let m = v.match(/^#([0-9a-f]{6})$/i)
  if (m) return { rgb: [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16)), a: 1 }
  m = v.match(/^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/i)
  if (m) return { rgb: [m[1], m[2], m[3]].map(Number), a: Number(m[4]) }
  throw new Error(`unparseable color ${v}`)
}
const over = (fg, bg) => fg.rgb.map((c, i) => c * fg.a + bg[i] * (1 - fg.a))
const lum = rgb => {
  const [r, g, b] = rgb.map(c => c / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)

// Effective token map for (palette, mode) as the cascade resolves it in the browser.
export function effectiveTokens(parsed, id, mode) {
  const base = mode === 'dark'
    ? { ...parsed.baseLight[0].decls, ...parsed.baseDark[0].decls }
    : { ...parsed.baseLight[0].decls }
  if (id === 'iris') return base // The CSS base stays iris even when a different palette is selected on first paint.
  const p = parsed.palettes[id]
  return mode === 'dark' ? { ...base, ...p.light.decls, ...p.dark.decls } : { ...base, ...p.light.decls }
}

export const PAIRS = [
  ['text-primary', 'surface-base'],
  ['text-secondary', 'surface-base'],
  ['text-heading', 'surface-base'],
  ['text-primary', 'surface-panel'],
  ['text-on-accent', 'accent-block'],
  ['status-current', 'status-current-bg'],
]

export function contrastMatrix(css) {
  const parsed = parseTokens(css)
  const rows = []
  for (const { id } of PALETTES) {
    for (const mode of ['light', 'dark']) {
      const t = effectiveTokens(parsed, id, mode)
      const page = toRgb(t['surface-base']).rgb
      for (const [fg, bg] of PAIRS) {
        const bgRgb = over(toRgb(t[bg]), page)
        const fgRgb = over(toRgb(t[fg]), bgRgb)
        rows.push({ id, mode, pair: `${fg}/${bg}`, ratio: Number(contrast(fgRgb, bgRgb).toFixed(2)) })
      }
    }
  }
  return rows
}

// WCAG 1.4.11 non-text contrast: the accent fill (primary buttons, selected states) against the page base.
export function accentMatrix(css) {
  const parsed = parseTokens(css)
  const rows = []
  for (const { id } of PALETTES) {
    for (const mode of ['light', 'dark']) {
      const t = effectiveTokens(parsed, id, mode)
      const page = toRgb(t['surface-base']).rgb
      rows.push({ id, mode, pair: 'accent-block/surface-base', ratio: Number(contrast(over(toRgb(t['accent-block']), page), page).toFixed(2)) })
    }
  }
  return rows
}

// Hover-state text contrast. Two pairs: the semantic one (--text-on-accent on --accent-block-hover) and the one the
// primary button actually renders on :hover (app.css .ic-btn.primary:hover -> --action-primary-text on --action-primary-hover).
export const HOVER_PAIRS = [
  ['text-on-accent', 'accent-block-hover'],
  ['action-primary-text', 'action-primary-hover'],
]
export function hoverMatrix(css) {
  const parsed = parseTokens(css)
  const rows = []
  for (const { id } of PALETTES) {
    for (const mode of ['light', 'dark']) {
      const t = effectiveTokens(parsed, id, mode)
      const page = toRgb(t['surface-base']).rgb
      for (const [fg, bg] of HOVER_PAIRS) {
        const bgRgb = over(toRgb(t[bg]), page)
        rows.push({ id, mode, pair: `${fg}/${bg}`, ratio: Number(contrast(over(toRgb(t[fg]), bgRgb), bgRgb).toFixed(2)) })
      }
    }
  }
  return rows
}

// Control, badge, kbd, and secondary-button resting & hover surface contrast pairs actually rendered in app.css
// (e.g. .ic-search-pill normal/hover, .ic-kbd, .ic-topbar-context .ic-badge.ic-mono, .ic-btn normal/hover).
export const CONTROL_PAIRS = [
  ['text-secondary', 'surface-control'],
  ['text-secondary', 'surface-row'],
  ['text-secondary', 'surface-raised'],
  ['text-primary', 'surface-control'],
  ['text-primary', 'surface-control-hover'],
  ['text-primary', 'action-secondary'],
  ['text-primary', 'action-secondary-hover'],
]
export function controlContrastMatrix(css) {
  const parsed = parseTokens(css)
  const rows = []
  for (const { id } of PALETTES) {
    for (const mode of ['light', 'dark']) {
      const t = effectiveTokens(parsed, id, mode)
      const page = toRgb(t['surface-base']).rgb
      for (const [fg, bg] of CONTROL_PAIRS) {
        const bgRgb = over(toRgb(t[bg]), page)
        rows.push({ id, mode, pair: `${fg}/${bg}`, ratio: Number(contrast(over(toRgb(t[fg]), bgRgb), bgRgb).toFixed(2)) })
      }
    }
  }
  return rows
}

function resolveColorExpr(tokens, val) {
  const v = String(val || '').trim()
  const varM = v.match(/^var\(--([a-z0-9-]+)\)$/i)
  if (varM) return resolveColorExpr(tokens, tokens[varM[1]])
  const mixM = v.match(/^color-mix\(\s*in\s+srgb\s*,\s*(.+?)\s+([\d.]+)%\s*,\s*(.+)\)$/i)
  if (mixM) {
    const a = resolveColorExpr(tokens, mixM[1])
    const p = Number(mixM[2]) / 100
    const b = resolveColorExpr(tokens, mixM[3])
    return { rgb: a.rgb.map((c, i) => c * p + b.rgb[i] * (1 - p)), a: a.a * p + b.a * (1 - p) }
  }
  return toRgb(v)
}

// WCAG 1.4.11 non-text contrast (>= 3.0:1) for ProgressRing / BoardSummary lane tokens on both normal
// (surface-base / surface-panel) and active-selected tab (accent-soft) backgrounds across all palettes x modes.
export const LANE_TOKENS = ['lane-todo', 'lane-active', 'lane-review', 'lane-done']
export const LANE_BACKGROUNDS = ['surface-base', 'surface-panel', 'accent-soft']
export function laneRingContrastMatrix(css) {
  const parsed = parseTokens(css)
  const rows = []
  for (const { id } of PALETTES) {
    for (const mode of ['light', 'dark']) {
      const t = effectiveTokens(parsed, id, mode)
      const page = toRgb(t['surface-base']).rgb
      for (const lane of LANE_TOKENS) {
        const fg = resolveColorExpr(t, t[lane])
        for (const bg of LANE_BACKGROUNDS) {
          const bgRgb = over(toRgb(t[bg]), page)
          const fgRgb = over(fg, bgRgb)
          rows.push({ id, mode, pair: `${lane}/${bg}`, ratio: Number(contrast(fgRgb, bgRgb).toFixed(3)) })
        }
      }
    }
  }
  return rows
}

// #457 The keyboard focus ring is an outline in --text-accent, drawn on whatever surface the control sits on.
export const FOCUS_SURFACES = [
  'surface-base', 'surface-canvas', 'surface-panel', 'surface-raised', 'surface-row', 'surface-control',
  'surface-control-hover', 'surface-code', 'accent-soft',
]

export function focusRingMatrix(css) {
  const parsed = parseTokens(css)
  return PALETTES.flatMap(({ id }) => ['light', 'dark'].flatMap(mode => {
    const t = effectiveTokens(parsed, id, mode)
    const page = toRgb(t['surface-base']).rgb
    return FOCUS_SURFACES.map(bg => {
      const bgRgb = over(toRgb(t[bg]), page)
      return { id, mode, surface: bg, ratio: Number(contrast(over(toRgb(t['text-accent']), bgRgb), bgRgb).toFixed(2)) }
    })
  }))
}
