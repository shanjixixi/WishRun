// @tier unit @area knowledge
// The part of #207 that needs no browser: the source contract, and that the layout audit still sees 0.01px.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { detailLines } from '../scripts/test-tracks.mjs'
import { auditScenario, drifts, failureMessage } from './helpers/k207-layout.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(ROOT, rel), 'utf8')

test('#207 static contract: DocsMemoriesView preserves testids & app.css remains token-only', () => {
  const jsx = read('frontend/src/components/DocsMemoriesView.jsx')
  for (const tid of [
    'kb-artifacts',
    'btn-memory-history',
    'btn-tidy-memories',
    'kb-filters',
    'kb-filter-category',
    'kb-filter-scope',
    'kb-filter-owner',
    'kb-sort',
    'kb-memory-list',
    'kb-document-list',
    'artifact-center',
    'kb-memory-modal',
    'kb-doc-modal',
  ]) {
    assert.ok(jsx.includes(tid), `DocsMemoriesView must preserve ${tid}`)
  }

  const css = read('frontend/src/styles/app.css').replace(/\/\*[\s\S]*?\*\//g, '')
  assert.doesNotMatch(css, /#[0-9a-f]{3}(?:[0-9a-f]{3})?(?:[0-9a-f]{2})?(?![0-9a-z_-])/i, 'app.css must stay hex-free')
  assert.doesNotMatch(css, /\b(?:rgba?|hsla?)\s*\(/i, 'app.css must stay rgb/hsl-free')
})

test('#207 #396 the layout audit reports a drift of 0.01px, and the count and the first culprit lead the message', () => {
  const rect = (left, top = 0) => ({ left, right: left + 80, top, bottom: top + 40, width: 80, height: 40 })
  const sample = (activeTab, { tabsTop = 0, occludedButtons = [] } = {}) => ({
    activeTab, vw: 390, docOverflowX: 0, scrollOverflowX: 0, tabGroupOverflowX: 0, overlapPairs: [], clippedButtons: [], occludedButtons,
    tabs: { memories: { rect: rect(0, tabsTop) }, documents: { rect: rect(80, tabsTop) }, artifacts: { rect: rect(160, tabsTop) } },
    actions: { refresh: { visible: true, rect: rect(300, 50) }, primary: { visible: activeTab !== 'artifacts', rect: rect(200, 50) } },
  })
  const audit = changes => auditScenario('390-zh-light', ['memories', 'documents', 'artifacts'].map(tab => sample(tab, changes[tab])))
  assert.deepEqual(audit({}), [])

  const shifted = audit({ documents: { tabsTop: 0.01 } })
  assert.equal(shifted.length, 3)
  const covered = audit({ memories: { occludedButtons: ['记忆 3'] } })
  for (const [failures, start] of [
    [shifted, 'failures=3: 390-zh-light [documents]: tab "memories" shifted vs baseline: delta={"top":0.01,"bottom":0.01}'],
    [covered, 'failures=1: 390-zh-light [memories]: occluded header buttons ["记忆 3"]'],
  ]) {
    const message = failureMessage(failures)
    assert.ok(message.slice(0, 120).startsWith(start), message)
    const [, line] = detailLines([{ file: 'test/k207.test.mjs', what: '#207', message }])
    assert.ok(line.includes(`| ${start}`), line)
  }
})

test('#565 a drift names the font on both sides and its first frame, each part on its own', () => {
  const rect = { left: 0, right: 80, top: 0, bottom: 40, width: 80, height: 40 }
  const sample = (font, memories = rect, first) => ({
    first,
    tabs: { memories: { rect: memories, font }, documents: { rect, font: '600 13px' }, artifacts: { rect, font: '600 13px' } },
    actions: { refresh: { rect, font: '600 13px' } },
  })
  const wider = { ...rect, right: 82, width: 82 }
  const first = { 'tab "memories"': { frame: 1, ms: 9 }, 'tab "documents"': { frame: 2, ms: 20 } }
  assert.deepEqual(drifts('t', sample('600 13px'), sample('600 13px', rect, first)), [], 'a part that is back in place has not drifted')

  const [restyled, ...others] = drifts('t', sample('600 13px'), sample('500 13px', wider, first))
  assert.deepEqual(others, [])
  assert.ok(restyled.startsWith('t: tab "memories" shifted vs baseline: delta={"right":2,"width":2} font=600 13px → 500 13px first=frame 1, 9ms'), restyled)
  // The same font: the layout around the part moved it.
  assert.match(drifts('t', sample('600 13px'), sample('600 13px', wider))[0], /delta=\{"right":2,"width":2\} font=600 13px \(base=/)
  assert.match(drifts('t', sample('600 13px'), sample('600 13px', null))[0], /delta=\{"missing":true\}/)
})
