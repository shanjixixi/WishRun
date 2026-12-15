// Hue separation and dark-mode accent lift invariants across workbench palettes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PALETTES } from '../frontend/src/lib/theme.js'
import { accentMatrix, contrastMatrix, effectiveTokens, hoverMatrix, parseTokens } from './helpers/k49-palette-contrast.mjs'
import { hueDistance, hueTable } from './helpers/k83-hue.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TOKENS = readFileSync(join(ROOT, 'frontend/src/styles/tokens.css'), 'utf8')
const CHROMATIC = ['iris', 'clay', 'pine']

test('registry exposes the 5 palettes in curated order', () => {
  assert.deepEqual(
    PALETTES.map(p => [p.id, p.label, p.source]),
    [
      ['moon', '月青', 'WishRun'],
      ['iris', '星岚', 'Radix Colors'],
      ['clay', '素笺', 'Radix Colors'],
      ['graphite', '玄墨', 'Tailwind CSS'],
      ['pine', '雾松', 'Radix Colors'],
    ],
  )
})

test('hue separation: Radix palette accents stay >= 60° apart on the color wheel', () => {
  const rows = hueTable(TOKENS)
  assert.equal(rows.length, PALETTES.length)
  const hue = Object.fromEntries(rows.map(r => [r.id, r.hue]))
  for (let i = 0; i < CHROMATIC.length; i++) {
    for (let j = i + 1; j < CHROMATIC.length; j++) {
      const a = CHROMATIC[i]
      const b = CHROMATIC[j]
      const d = hueDistance(hue[a], hue[b])
      assert.ok(d >= 60, `${a} (${hue[a]}°) vs ${b} (${hue[b]}°) only ${d}° apart`)
    }
  }
})

test('matrix sizes & zero exemptions: 60 text cells >= 4.5, 10 accent fills >= 3.0, 20 hover cells >= 4.5', () => {
  const text = contrastMatrix(TOKENS)
  const accent = accentMatrix(TOKENS)
  const hover = hoverMatrix(TOKENS)
  assert.equal(text.length, 60)
  assert.equal(accent.length, 10)
  assert.equal(hover.length, 20)
  const mins = {
    text: Math.min(...text.map(r => r.ratio)),
    accent: Math.min(...accent.map(r => r.ratio)),
    hover: Math.min(...hover.map(r => r.ratio)),
  }
  assert.ok(mins.text >= 4.5 && mins.accent >= 3 && mins.hover >= 4.5, JSON.stringify(mins))
})

test('dark mode never darkens the accent fill relative to light mode', () => {
  const parsed = parseTokens(TOKENS)
  const lum = h => {
    const c = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  }
  for (const { id } of PALETTES) {
    const l = effectiveTokens(parsed, id, 'light')['accent-block']
    const d = effectiveTokens(parsed, id, 'dark')['accent-block']
    assert.ok(lum(d) >= lum(l), `${id}: dark accent ${d} should be >= light accent ${l}`)
  }
})
