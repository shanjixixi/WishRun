// @tier unit
// #461 Which rows of the Wish Desk are on their way out, where they stand meanwhile, and which of them may show a tick.
// The page itself is checked in k461-deck-two-beat.test.mjs.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { COLLAPSE_MS, CONFIRM_MS, MAX_LEAVING, dropLeavingRow, leavingMs, leavingRows, nextDeckList } from '../frontend/src/lib/card-motion.js'

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const card = id => ({ id })
const groups = spec => Object.entries(spec).map(([id, ids]) => ({ id, cards: ids.split(' ').map(card) }))
/** One line per section: `a -b* c` is a, then b on its way out with a tick, then c. */
const drawn = list => Object.fromEntries(list.sections.map(s => [s.id, s.rows
  .map(({ card: { id }, leaving }) => (leaving ? `${leaving.own ? '-' : '~'}${id}${leaving.done ? '*' : ''}` : id)).join(' ')]))
const place = 'open|active|1/50'
const step = (before, spec, receipts = {}, more = {}) => nextDeckList(before, { place, groups: groups(spec), receipts, ...more })

test('#461 两拍合计 360ms，用的是现有动效令牌，放得进 400ms 防误点时间', () => {
  const tokens = read('frontend/src/styles/tokens.css')
  assert.match(tokens, new RegExp(`--motion-fast: ${CONFIRM_MS}ms;`))
  assert.match(tokens, new RegExp(`--motion-enter: ${COLLAPSE_MS}ms;`))
  assert.deepEqual([CONFIRM_MS, COLLAPSE_MS, leavingMs({ own: true }), leavingMs({ own: false })], [140, 220, 360, 220])
  const guard = Number(read('frontend/src/components/CardDeckStage.jsx').match(/^const NEXT_CARD_GUARD_MS = (\d+)$/m)[1])
  assert.equal(guard, 400)
  assert.ok(leavingMs({ own: true }) <= guard)
})

test('#461 自己提交的行留在原位等对勾；别处处理的行没有对勾；回执后到也只补对勾', () => {
  const before = step(null, { decision: 'a b c', note: 'n' })
  assert.deepEqual(drawn(before), { decision: 'a b c', note: 'n' })
  assert.deepEqual(drawn(step(before, { decision: 'a c', note: 'n' })), { decision: 'a ~b c', note: 'n' })
  assert.deepEqual(drawn(step(before, { decision: 'a c', note: 'n' }, { b: 'done' })), { decision: 'a -b* c', note: 'n' })

  // The event was faster than the answer. Then the answer comes, and it stays when the receipt has been put away.
  const early = step(before, { decision: 'a c', note: 'n' }, { b: 'sent' })
  assert.deepEqual(drawn(early), { decision: 'a -b c', note: 'n' })
  const confirmed = step(early, { decision: 'a c', note: 'n' }, { b: 'done' })
  assert.deepEqual(drawn(confirmed), { decision: 'a -b* c', note: 'n' })
  assert.deepEqual(drawn(step(confirmed, { decision: 'a c', note: 'n' })), { decision: 'a -b* c', note: 'n' })
  // It was refused: somebody else had handled the card. No tick.
  assert.deepEqual(drawn(step(early, { decision: 'a c', note: 'n' })), { decision: 'a -b c', note: 'n' })
  // Without a pushed event the row goes and the receipt is put away in the same moment.
  const answered = step(before, { decision: 'a b c', note: 'n' }, { b: 'done' })
  assert.deepEqual(drawn(step(answered, { decision: 'a c', note: 'n' })), { decision: 'a -b* c', note: 'n' })
  // Put away earlier: a later change of the card is news again.
  assert.deepEqual(drawn(step(step(answered, { decision: 'a b c', note: 'n' }), { decision: 'a c', note: 'n' })), { decision: 'a ~b c', note: 'n' })
  // A receipt that comes in later does not turn another desk's work into ours.
  const elsewhere = step(before, { decision: 'a c', note: 'n' })
  assert.deepEqual(drawn(step(elsewhere, { decision: 'a c', note: 'n' }, { b: 'done' })), { decision: 'a ~b c', note: 'n' })
})

test('#461 连续处理几张：各自留在原来的位置，各自收走，互不影响；又回来的卡是正常的行', () => {
  let list = step(null, { decision: 'a b c d' })
  list = step(list, { decision: 'a c d' }, { b: 'done' })
  list = step(list, { decision: 'a d' }, { c: 'sent' })
  assert.deepEqual(drawn(list), { decision: 'a -b* -c d' })
  list = step(list, { decision: 'x d' })
  assert.deepEqual(drawn(list), { decision: '~a -b* -c x d' })
  const without = dropLeavingRow(list, 'b')
  assert.deepEqual(drawn(without), { decision: '~a -c x d' })
  assert.equal(dropLeavingRow(without, 'b'), without, '已经收走的不再动')
  assert.equal(dropLeavingRow(without, 'd'), without, '还在列表里的行不会被计时器带走')
  assert.deepEqual(drawn(step(without, { decision: 'c x d' })), { decision: '~a c x d' }, '重新出现的卡不再是离场行')
  assert.deepEqual(leavingRows(without).map(row => row.card.id), ['a', 'c'])
})

test('#461 一组的最后一张走时标题留到收完，组的先后不变；换组不算离开', () => {
  const before = step(null, { redline: 'r', decision: 'a', note: 'n' })
  const list = step(before, { redline: 'r', note: 'n' }, { a: 'done' })
  assert.deepEqual(Object.entries(drawn(list)), [['redline', 'r'], ['decision', '-a*'], ['note', 'n']])
  assert.deepEqual(Object.keys(drawn(dropLeavingRow(list, 'a'))), ['redline', 'note'])
  assert.deepEqual(drawn(step(before, { redline: 'r a', note: 'n' })), { redline: 'r a', note: 'n' })
  assert.deepEqual(drawn(nextDeckList(before, { place, groups: [], receipts: { a: 'done' } })), { redline: '~r', decision: '-a*', note: '~n' })
})

test('#461 换页签、翻页、减弱动态：直接是新列表，离场中的行也一起清掉', () => {
  const before = step(step(null, { decision: 'a b c' }), { decision: 'a c' }, { b: 'done' })
  assert.deepEqual(drawn(step(before, { decision: 'd' }, {}, { place: 'open|active|2/50' })), { decision: 'd' })
  assert.deepEqual(drawn(step(before, { '': 'a' }, { c: 'done' }, { place: 'put_aside|active|' })), { '': 'a' })
  assert.deepEqual(drawn(step(before, { decision: 'a' }, { c: 'done' }, { moves: false })), { decision: 'a' })
})

test('#461 一次少很多行时最多动 6 行，其余直接消失', () => {
  const ids = Array.from({ length: 50 }, (_, i) => `n${i}`)
  let list = step(null, { decision: 'a', note: ids.join(' ') })
  list = step(list, { decision: 'a', note: ids.slice(4).join(' ') })
  assert.equal(leavingRows(list).length, 4)
  list = step(list, { decision: 'a' })
  assert.equal(leavingRows(list).length, MAX_LEAVING)
  assert.deepEqual(drawn(list), { decision: 'a', note: '~n0 ~n1 ~n2 ~n3 ~n4 ~n5' })
  // One that comes back makes room again.
  list = step(list, { decision: 'a', note: 'n0' })
  assert.deepEqual(drawn(step(list, { note: 'n0' })), { decision: '~a', note: 'n0 ~n1 ~n2 ~n3 ~n4 ~n5' })
})
