// @tier unit
// #469 The command palette waits 180 ms after the last key before it asks. In that time the answer to the previous words
// must neither be drawn nor be reachable with the keyboard, and it must not say 「no results」 about the new words.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { paletteSearchView } from '../frontend/src/lib/palette-search.js'

const hits = { todos: [{ id: 'td-1' }], topics: [], documents: [], memories: [], code: [] }
const none = { todos: [], topics: [], documents: [], memories: [], code: [] }
const answered = (data, q = '观测窗口', projectId = 'proj-a') => ({ q, projectId, data })
const view = (answer, rest = {}) => paletteSearchView({ answer, query: '观测窗口', projectId: 'proj-a', ...rest })
const SEARCHING = { results: null, searching: true, empty: false }

test('#469 an answer is shown for the words and the project it was asked for', () => {
  assert.deepEqual(view(answered(hits)), { results: hits, searching: false, empty: false })
  assert.deepEqual(view(answered(none)), { results: none, searching: false, empty: true })
  assert.equal(view(answered(hits), { query: '  观测窗口 ' }).results, hits, 'spaces around the words do not change the question')
  for (const kind of Object.keys(none)) {
    assert.equal(view(answered({ ...none, [kind]: [{ id: 'x' }] })).empty, false, `${kind} counts as a hit`)
  }
  assert.equal(view(answered({})).empty, true, 'an answer without lists has no hits')
})

test('#469 other words or another project hide the previous answer at once, even before the next search has started', () => {
  for (const data of [hits, none]) {
    for (const loading of [false, true]) {
      assert.deepEqual(view(answered(data), { query: '观测窗', loading }), SEARCHING)
      assert.deepEqual(view(answered(data), { projectId: 'proj-b', loading }), SEARCHING)
      assert.deepEqual(view(answered(data), { projectId: '', loading }), SEARCHING, 'all projects are not one project')
    }
  }
  assert.deepEqual(view(null), SEARCHING, 'the first search')
  assert.deepEqual(view(answered(hits, '观测窗'), { query: '观测窗' }).results, hits, 'the new answer is shown when it is there')
})

test('#469 back at the answered words while a search is due: one hint, not the hint on top of the list', () => {
  for (const data of [hits, none]) assert.deepEqual(view(answered(data), { loading: true }), SEARCHING)
})

test('#469 an empty query shows nothing, whatever was found or failed before', () => {
  for (const query of ['', '   ']) {
    for (const answer of [null, answered(hits), answered(none), answered(none, '')]) {
      for (const rest of [{}, { loading: true }, { error: '数据库暂时不可用' }]) {
        assert.deepEqual(view(answer, { query, ...rest }), { results: null, searching: false, empty: false })
      }
    }
  }
})

test('#469 a failure is told by its own block: neither searching nor 「no results」, also during a retry', () => {
  for (const answer of [null, answered(none)]) {
    for (const loading of [false, true]) {
      const { searching, empty } = view(answer, { error: '数据库暂时不可用', loading })
      assert.deepEqual({ searching, empty }, { searching: false, empty: false })
    }
  }
})

test('#469 the palette reads hits only through this view and says that it searches before the 180 ms are over', () => {
  const palette = readFileSync(new URL('../frontend/src/components/CommandPalette.jsx', import.meta.url), 'utf8')
  assert.match(palette, /= paletteSearchView\(\{ answer, query, projectId, loading, error: searchError \}\)/)
  assert.doesNotMatch(palette, /\banswer\??\./, 'the raw answer may belong to other words')
  assert.match(palette, /setAnswer\(\{ q, projectId, data \}\)/)
  assert.match(palette, /setLoading\(true\)\n\s+const timer = setTimeout\(/)
})
