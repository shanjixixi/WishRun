// #83 hue separation helpers: HSL hue (the card's 25° rule), OKLCH lightness/chroma/hue, CIEDE2000 ΔE.
// Shared by test/k83-fresh-palettes.test.mjs and evidence/k83/hue-table.mjs.
import { PALETTES } from '../../frontend/src/lib/theme.js'
import { effectiveTokens, parseTokens } from './k49-palette-contrast.mjs'

const rgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16))
const lin = c => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }

export function hslHue(hex) {
  const [r, g, b] = rgb(hex).map(c => c / 255)
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn
  if (!d) return 0
  const x = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4
  return Number(((x * 60 + 360) % 360).toFixed(1))
}

export function hslSaturation(hex) {
  const [r, g, b] = rgb(hex).map(c => c / 255)
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2
  return mx === mn ? 0 : Number(((mx - mn) / (1 - Math.abs(2 * l - 1))).toFixed(3))
}

export const hueDistance = (a, b) => { const d = Math.abs(a - b) % 360; return Number(Math.min(d, 360 - d).toFixed(1)) }

export function oklch(hex) {
  const [r, g, b] = rgb(hex).map(lin)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  return { L: Number(L.toFixed(3)), C: Number(Math.hypot(A, B).toFixed(3)), h: Number(((Math.atan2(B, A) * 180 / Math.PI + 360) % 360).toFixed(1)) }
}

function lab(hex) {
  const [r, g, b] = rgb(hex).map(lin)
  const X = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
  const Y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b
  const Z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883
  const f = t => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116)
  return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))]
}

// CIEDE2000 (Sharma et al. 2005 reference formulation).
export function deltaE2000(h1, h2) {
  const [L1, a1, b1] = lab(h1), [L2, a2, b2] = lab(h2)
  const rad = Math.PI / 180
  const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2), Cb = (C1 + C2) / 2
  const G = 0.5 * (1 - Math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7)))
  const ap1 = (1 + G) * a1, ap2 = (1 + G) * a2
  const Cp1 = Math.hypot(ap1, b1), Cp2 = Math.hypot(ap2, b2)
  const hp = (a, b) => (a === 0 && b === 0 ? 0 : (Math.atan2(b, a) / rad + 360) % 360)
  const hp1 = hp(ap1, b1), hp2 = hp(ap2, b2)
  const dL = L2 - L1, dC = Cp2 - Cp1
  let dh = 0
  if (Cp1 * Cp2 !== 0) { dh = hp2 - hp1; if (dh > 180) dh -= 360; else if (dh < -180) dh += 360 }
  const dH = 2 * Math.sqrt(Cp1 * Cp2) * Math.sin(dh * rad / 2)
  const Lb = (L1 + L2) / 2, Cpb = (Cp1 + Cp2) / 2
  let hb = hp1 + hp2
  if (Cp1 * Cp2 !== 0) hb = Math.abs(hp1 - hp2) <= 180 ? hb / 2 : (hb + (hb < 360 ? 360 : -360)) / 2
  const T = 1 - 0.17 * Math.cos((hb - 30) * rad) + 0.24 * Math.cos(2 * hb * rad) + 0.32 * Math.cos((3 * hb + 6) * rad) - 0.2 * Math.cos((4 * hb - 63) * rad)
  const dTheta = 30 * Math.exp(-(((hb - 275) / 25) ** 2))
  const Rc = 2 * Math.sqrt(Cpb ** 7 / (Cpb ** 7 + 25 ** 7))
  const Sl = 1 + 0.015 * (Lb - 50) ** 2 / Math.sqrt(20 + (Lb - 50) ** 2), Sc = 1 + 0.045 * Cpb, Sh = 1 + 0.015 * Cpb * T
  const Rt = -Math.sin(2 * dTheta * rad) * Rc
  return Number(Math.sqrt((dL / Sl) ** 2 + (dC / Sc) ** 2 + (dH / Sh) ** 2 + Rt * (dC / Sc) * (dH / Sh)).toFixed(2))
}

// One row per palette: its light-mode --accent-block (the "主色") with HSL hue, saturation and OKLCH.
export function hueTable(css, mode = 'light') {
  const parsed = parseTokens(css)
  return PALETTES.map(({ id, label }) => {
    const accent = effectiveTokens(parsed, id, mode)['accent-block'].toLowerCase()
    return { id, label, accent, hue: hslHue(accent), sat: hslSaturation(accent), oklch: oklch(accent) }
  })
}
