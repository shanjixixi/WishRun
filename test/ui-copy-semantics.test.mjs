// @tier unit @area knowledge
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import { memoryCountSummary, memoryTotalsTitle } from '../frontend/src/lib/ui-copy.js'

test('概览按未归档记忆计数，悬停说明总数和范围统计口径', t => {
  t.after(() => writeLocale('zh'))
  const overview = { total: 15, archived: 3 }
  const empty = { total: 0, archived: 0, visible: 0 }
  assert.deepEqual(memoryCountSummary(overview), { total: 15, archived: 3, visible: 12 })
  assert.deepEqual(memoryCountSummary({ total: 2, archived: 9 }), { total: 2, archived: 2, visible: 0 })
  assert.deepEqual(memoryCountSummary({ total: 4.9, archived: -1 }), { total: 4, archived: 0, visible: 4 })
  assert.deepEqual(memoryCountSummary({ total: '4', archived: 1.9 }), { total: 4, archived: 1, visible: 3 })
  assert.deepEqual(memoryCountSummary({ total: -1, archived: 3 }), empty)
  assert.deepEqual(memoryCountSummary(null), empty)
  writeLocale('zh')
  assert.equal(memoryTotalsTitle(overview), '共 15 条 = 可见 12 条 + 已归档 3 条。「全部」分段只数可见记忆；按范围的统计含已归档。')
  writeLocale('en')
  assert.equal(memoryTotalsTitle(overview), '15 in total = 12 visible + 3 archived. The “All” tab counts visible memories only; the per-scope counts include archived ones.')
})
