// @tier unit @area knowledge
import assert from 'node:assert/strict'
import test from 'node:test'
import { snapshotMemoriesForTidy, validateTidyUpOps } from '../src/core/memory-ops.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'

test('归档与合并保留五种原因及双语解释，非法建议不占归档额度', () => {
  const rows = snapshotMemoriesForTidy(Array.from({ length: 20 }, (_, i) => ({
    id: String(i), title: '星图 ' + i, updatedAt: 1, content: '报名截止。',
  })))
  const reasons = ['done', 'stale', 'wrong', 'not-a-lesson', 'duplicate']
  const ops = reasons.slice(0, 4).map((reason, i) => ({ op: 'retire', ref: rows[i].ref, reason, why: '依据'.repeat(60) }))
  ops.push({ op: 'merge', refs: [rows[4].ref, rows[5].ref], keep: rows[4].ref, reason: 'duplicate', why: '相同。' })
  const result = validateTidyUpOps([{ ...ops[0], why: '长'.repeat(121) }, ...ops], rows, { requireWhy: true })
  assert.deepEqual(result.skipped, [{ index: 0, reason: 'invalid_why' }])
  assert.deepEqual(result.accepted.map(op => op.reason), reasons)
  assert.equal(result.accepted[0].why.length, 120)
  for (const reason of reasons) {
    const key = 'tidy.reason.' + reason.replaceAll('-', '_')
    assert.match(zh[key], /\p{Script=Han}/u)
    assert.match(en[key], /[A-Za-z]/)
  }
})
