// @tier unit @area board
// #467 The plan row of a building card: what buildPlanTrack() makes of agentTodos, and the rules its CSS keeps.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { buildPlanTrack } from '../frontend/src/lib/plan-track.js'

const step = (content, status = 'pending') => ({ content, status })
/** `total` steps with the first `done` completed and, unless `idle`, the one after them in progress. */
const plan = (total, done, { idle = false } = {}) => Array.from({ length: total }, (_, i) =>
  step(`第 ${i + 1} 步`, i < done ? 'completed' : i === done && !idle ? 'in_progress' : 'pending'))

test('没有有效项时返回 null，脏数据不计入总数', () => {
  const dirty = [null, 7, 'x', [], {}, step(''), step('  '), step(42), step('未知状态', 'doing'), step('原型键', 'constructor'), { content: '无状态' }]
  for (const input of [undefined, null, {}, 'plan', 3, [], dirty]) assert.equal(buildPlanTrack(input), null)
  const kept = buildPlanTrack([...dirty, step('读代码', 'completed'), ...dirty, step('写测试')])
  assert.deepEqual([kept.done, kept.total, kept.dots], [1, 2, ['completed', 'pending']])
})

test('3 项完成、1 项进行中、3 项待办：真实计数、当前项与逐项刻度', () => {
  const track = buildPlanTrack(plan(7, 3))
  assert.deepEqual([track.done, track.total, track.current.content, track.next, track.compact], [3, 7, '第 4 步', null, false])
  assert.deepEqual(track.dots, ['completed', 'completed', 'completed', 'current', 'pending', 'pending', 'pending'])
})

test('没有进行中的步骤时只给出下一步，不谎报正在做；全部完成时两者都为空', () => {
  const idle = buildPlanTrack(plan(7, 3, { idle: true }))
  assert.equal(idle.current, null)
  assert.equal(idle.next.content, '第 4 步')
  assert.equal(idle.dots.includes('current'), false)
  const done = buildPlanTrack(plan(7, 7))
  assert.deepEqual([done.done, done.total, done.current, done.next], [7, 7, null, null])
  assert.deepEqual(new Set(done.dots), new Set(['completed']))
})

test('超过 12 项时聚合为 12 颗点：计数仍是真实值，实心点随进度只增不减', () => {
  const filled = track => track.dots.filter(dot => dot === 'completed').length
  assert.deepEqual([buildPlanTrack(plan(12, 5)).dots.length, buildPlanTrack(plan(12, 5)).compact], [12, false])
  for (const total of [13, 20, 24, 30]) {
    let last = 0
    for (let done = 0; done <= total; done += 1) {
      for (const idle of [true, false]) {
        const track = buildPlanTrack(plan(total, done, { idle }))
        const label = `${done}/${total} idle=${idle}`
        assert.deepEqual([track.done, track.total, track.dots.length, track.compact], [done, total, 12, true], label)
        assert.ok(filled(track) >= last, `${label}: a filled dot never empties`)
        assert.ok(Math.floor(filled(track) * total / 12) <= done, `${label}: a filled dot has no open step in it`)
        assert.equal(track.dots.filter(dot => dot === 'current').length, !idle && done < total ? 1 : 0, label)
        assert.equal(track.dots.lastIndexOf('completed'), filled(track) - 1, `${label}: filled from the front`)
        last = filled(track)
      }
    }
    assert.equal(last, 12)
  }
})

test('刻度样式不声明字号、不写死颜色，过渡不超过 180ms，减少动态效果时直接切换', () => {
  const read = file => readFileSync(new URL(`../frontend/src/styles/${file}`, import.meta.url), 'utf8')
  const css = read('app.css')
  const block = css.slice(css.indexOf('.ic-plan-track {'), css.indexOf('/* Card 235 '))
  assert.ok(block.length > 200 && css.indexOf('.ic-plan-track {') > css.indexOf('.ic-card-live-strip {'), 'the rules sit next to the live strip')
  const rules = text => text.match(/\.ic-plan-(?:track|dots?|count|title)\b/g).length
  assert.equal(rules(css), rules(block), 'and nowhere else')
  assert.doesNotMatch(block, /\bfont(?:-size)?\s*:|#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(|@keyframes|\banimation/i)
  const [moving, reduced] = [...block.matchAll(/transition:([^;]+);/g)].map(m => m[1])
  const parts = moving.split(/,\s*(?![^(]*\))/).map(part => part.trim().split(/\s+/))
  assert.deepEqual(parts.map(([property]) => property), ['background-color', 'border-color', 'box-shadow', 'transform'])
  for (const [property, duration] of parts) {
    const ms = Number(read('tokens.css').match(new RegExp(`${duration.slice(4, -1)}:\\s*(\\d+)ms`))[1])
    assert.ok(ms <= 180, `${property} ${ms}ms`)
  }
  assert.equal(reduced.trim(), 'none')
})
