// @tier integration @area shell board knowledge
// Rendering the SVGs on the server starts esbuild's service, so this cannot run on the unit track.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(ROOT, rel), 'utf8')

test('#149 WishRun Orbital Icons: 20 inline SVG components share uniform 20x20 rounded grammar, zero hardcoded colors, zero AI Sparkles/Wand2 clichés', async () => {
  const frontendDir = join(ROOT, 'frontend')
  const esbuild = createRequire(join(frontendDir, 'package.json'))('esbuild')
  const tmp = makeTempRoot('ic-k149-icons-')
  try {
    const outfile = join(tmp, 'icons.cjs')
    await esbuild.build({
      stdin: {
        contents: [
          "import React from 'react'",
          "import { renderToStaticMarkup } from 'react-dom/server'",
          "import { BRAND_ICON_REGISTRY } from './src/components/Icons.jsx'",
          'export const rendered = Object.fromEntries(Object.entries(BRAND_ICON_REGISTRY).map(([k, C]) => [k, renderToStaticMarkup(React.createElement(C, { size: 16 }))]))',
          'export const labeled = renderToStaticMarkup(React.createElement(BRAND_ICON_REGISTRY.board, { size: 16, label: "Board" }))',
        ].join('\n'),
        resolveDir: frontendDir,
        loader: 'jsx',
      },
      bundle: true,
      format: 'cjs',
      platform: 'node',
      jsx: 'automatic',
      outfile,
      logLevel: 'silent',
    })
    const { rendered, labeled } = createRequire(import.meta.url)(outfile)
    const names = Object.keys(rendered)
    assert.ok(names.length >= 18, `expected >= 18 brand icons, got ${names.length}`)
    for (const [name, svg] of Object.entries(rendered)) {
      assert.match(svg, /^<svg[^>]*viewBox="0 0 20 20"/, `${name} viewBox`)
      assert.match(svg, /stroke="currentColor"/, `${name} uses currentColor`)
      assert.match(svg, /stroke-linecap="round"/, `${name} rounded linecap`)
      assert.match(svg, /aria-hidden="true"/, `${name} decorative aria-hidden`)
      assert.match(svg, new RegExp(`data-brand-icon="${name}"`), `${name} data attribute`)
      assert.doesNotMatch(svg, /#[0-9a-f]{3,8}|rgba?\(/i, `${name} zero hardcoded color literals`)
    }
    assert.match(labeled, /role="img"/)
    assert.match(labeled, /aria-label="Board"/)
    assert.doesNotMatch(labeled, /aria-hidden/)
  } finally {
    removeTempRoot(tmp)
  }

  for (const rel of ['AgentsView.jsx', 'CommandPalette.jsx', 'DocsMemoriesView.jsx', 'MemorySettings.jsx', 'QuotaView.jsx']) {
    const src = read(`frontend/src/components/${rel}`)
    assert.doesNotMatch(src, /\b(?:Sparkles|Wand2)\b/, `${rel} must replace cliché AI icon with WishRun OrbitSparkIcon`)
  }
})
