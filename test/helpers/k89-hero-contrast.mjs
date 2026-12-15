// #89 BrandHeroIllustration (round 8: emblem + two closed breathing rings + one travelling dot) colour model, shared
// by test/k89-brand-hero.test.mjs and evidence/k89/contrast.mjs. Inputs are real: frontend/src/styles/tokens.css
// (via the #49 cascade helper) and the server-rendered hero markup, including its scoped <style>, so the table cannot
// drift from the component.
//
// What is under the art: the .ic-dashed-card background (--surface-base, checked per cell by render-probe.py); there
// is no halo. Painted parts (data-part):
//   - plate: BrandMark's --illust-leaf fill; the ∞ on it is --brand-ink (BrandMark's own pair, #82);
//   - ring-outer / ring-inner: closed circles in one token; base stroke-opacity = breathing peak, the 50% keyframe of
//     `@keyframes ic-hero-<part>` = breathing trough;
//   - dot: a small filled circle on the outer ring (fill token × fill-opacity).
// Ratio = WCAG 2.x, composited over the card colour.
import assert from 'node:assert/strict'
import { PALETTES } from '../../frontend/src/lib/theme.js'
import { effectiveTokens, parseTokens } from './k49-palette-contrast.mjs'

export const MODES = ['light', 'dark']
export const RING_PARTS = ['ring-outer', 'ring-inner']

const hex = v => {
  const m = String(v).trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)
  assert.ok(m, `not a hex colour: ${v}`)
  let h = m[1]
  if (h.length === 3) h = [...h].map(c => c + c).join('')
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16))
}
const resolve = (t, name, seen = new Set()) => {
  assert.ok(!seen.has(name), `var() cycle at --${name}`)
  seen.add(name)
  const v = t[name]
  assert.ok(v !== undefined, `--${name} undefined`)
  const m = v.match(/^var\(\s*--([a-z0-9-]+)\s*\)$/i)
  return m ? resolve(t, m[1], seen) : v
}
const over = (fg, a, bg) => fg.map((c, i) => c * a + bg[i] * (1 - a))
const lum = rgb => {
  const [r, g, b] = rgb.map(c => c / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
export const contrast = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)
export const toHex = rgb => '#' + rgb.map(v => Math.round(v).toString(16).padStart(2, '0')).join('')
const tokenOf = v => {
  const m = String(v).match(/^var\(--([a-z0-9-]+)\)$/)
  assert.ok(m, `paint is not a token: ${v}`)
  return m[1]
}
const attrs = tag => Object.fromEntries([...tag.matchAll(/\s([a-zA-Z:-]+)="([^"]*)"/g)].map(m => [m[1], m[2]]))

export function heroParts(html) {
  const css = (html.match(/<style>([\s\S]*?)<\/style>/) || [])[1]
  assert.ok(css, 'scoped <style> missing')
  const rings = RING_PARTS.map(part => {
    const m = html.match(new RegExp(`<circle([^>]*data-part="${part}"[^>]*)>`))
    assert.ok(m, `${part} missing`)
    const a = attrs(m[1])
    const kf = css.match(new RegExp(`@keyframes ic-hero-${part}\\{0%,100%\\{stroke-opacity:([\\d.]+)\\}50%\\{stroke-opacity:([\\d.]+)\\}\\}`))
    assert.ok(kf, `${part} breathing keyframes missing`)
    const rule = css.match(new RegExp(`\\.ic-hero-${part}\\{animation:ic-hero-${part} ([\\d.]+)s ([a-z-]+) (-?[\\d.]+)s infinite\\}`))
    assert.ok(rule, `${part} animation rule missing`)
    return {
      part,
      token: tokenOf(a.stroke),
      width: Number(a['stroke-width']),
      r: Number(a.r),
      base: Number(a['stroke-opacity']),
      peak: Number(kf[1]),
      trough: Number(kf[2]),
      period: Number(rule[1]),
      easing: rule[2],
      delay: Number(rule[3]),
      dasharray: a['stroke-dasharray'] || null,
    }
  })
  const dotM = html.match(/<circle([^>]*data-part="dot"[^>]*)>/)
  assert.ok(dotM, 'dot missing')
  const d = attrs(dotM[1])
  const dot = { token: tokenOf(d.fill), opacity: Number(d['fill-opacity'] ?? 1), r: Number(d.r), cx: Number(d.cx), cy: Number(d.cy) }
  const duration = cls => Number((css.match(new RegExp(`\\.ic-brand-hero \\.${cls}\\{animation-duration:([\\d.]+)s\\}`)) || [])[1])
  const plateM = html.match(/<rect([^>]*data-part="plate"[^>]*)>/)
  assert.ok(plateM, 'plate missing')
  const p = attrs(plateM[1])
  return {
    css,
    rings,
    dot,
    plate: { fill: tokenOf(p.fill), stroke: p.stroke || null },
    orbitPeriod: duration('ic-hero-orbit'),
    driftPeriod: duration('ic-hero-drift'),
  }
}

export function heroContrastRows(css, html) {
  const parsed = parseTokens(css)
  const P = heroParts(html)
  const rows = []
  for (const { id } of PALETTES) {
    for (const mode of MODES) {
      const t = effectiveTokens(parsed, id, mode)
      const c = name => hex(resolve(t, name))
      const card = c('surface-base')
      const ring = {}
      for (const r of P.rings) {
        const ink = c(r.token)
        ring[r.part] = {
          peak: contrast(over(ink, r.peak, card), card),
          trough: contrast(over(ink, r.trough, card), card),
          peakRgb: over(ink, r.peak, card),
        }
      }
      rows.push({
        id,
        mode,
        card,
        ring,
        dot: contrast(over(c(P.dot.token), P.dot.opacity, card), card),
        plate: contrast(c(P.plate.fill), card),
        glyph: contrast(c('brand-ink'), c(P.plate.fill)),
      })
    }
  }
  return { parts: P, rows }
}
