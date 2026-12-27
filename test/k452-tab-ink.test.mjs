// @tier unit
// #452 Motion of the drop on the phone tab bar: how far it stretches, how it lands, and how a second tap takes over.
// The rendered bar is checked in k452-mobile-tabbar-indicator.test.mjs.
import assert from 'node:assert/strict'
import test from 'node:test'
import { inkAt, inkCover, inkFrames, inkTo, restingInk } from '../frontend/src/lib/tab-ink.js'

const SLOT = 71 // px between two tabs on a 390px phone
const at = x => inkAt(restingInk(x), Infinity)
const near = (a, b, tolerance, what) => assert.ok(Math.abs(a - b) <= tolerance, `${what}: ${a} vs ${b}`)

test('#452 the drop leaves round, stretches with the distance, slows down, bounces a little and lands round', () => {
  let widest = 0
  for (const tabs of [1, 2, 3, 4]) {
    for (const sign of [1, -1]) {
      const from = 200
      const way = sign * tabs * SLOT
      const move = inkTo(at(from), from + way)
      const frames = inkFrames(move)
      const done = frames.map(f => (f.x - from) / way)
      const peak = Math.max(...frames.map(f => f.scaleX))
      const where = `${tabs} tabs, ${sign}`
      assert.ok(move.ms >= 380 && move.ms <= 460, `${where}: ${move.ms} ms`)
      const round = ({ x, scaleX, scaleY }) => ({ x, scaleX, scaleY })
      assert.deepEqual([round(frames[0]), round(frames.at(-1))], [{ x: from, scaleX: 1, scaleY: 1 }, { x: from + way, scaleX: 1, scaleY: 1 }], where)
      assert.ok(peak >= 1.35 && peak <= 1.65, `${where}: stretched to ${peak}`)
      if (sign > 0) assert.ok(peak > widest, `${where}: a longer way stretches more`)
      widest = peak
      assert.ok(frames.every(f => f.scaleX >= 1 && f.scaleY <= 1 && f.scaleY >= 0.915), where)
      near(Math.min(...frames.map(f => f.scaleY)), 0.94, 0.025, `${where}: thinnest`)
      // More than 85% of the way in the first half of the time; past the place by one to three pixels, once.
      assert.ok(done[Math.floor(done.length / 2)] > 0.85, where)
      const past = (Math.max(...done) - 1) * Math.abs(way)
      assert.ok(past >= 1 && past <= 3, `${where}: ${past}px past its place`)
      const steps = frames.slice(1).map((f, i) => Math.abs(f.x - frames[i].x))
      assert.ok(steps.at(-1) < 0.5, `${where}: comes to rest`)
    }
  }
})

test('#452 a tap in mid-flight goes on from the same place, shape and speed, however often and whichever way', () => {
  let move = inkTo(at(50), 50 + 3 * SLOT)
  for (const [after, to] of [[70, 50 + SLOT], [30, 50 + 4 * SLOT], [110, 50], [16, 50 + 2 * SLOT], [390, 50 + 3 * SLOT]]) {
    const before = inkAt(move, after)
    const speed = (inkAt(move, after).x - inkAt(move, after - 1).x)
    move = inkTo(before, to)
    const next = inkAt(move, 0)
    for (const key of ['x', 'scaleX', 'scaleY']) near(next[key], before[key], 1e-6, key)
    near(inkAt(move, 1).x - next.x, speed, 0.12, 'px per ms')
    assert.ok(inkFrames(move).every(f => f.scaleX < 1.67 && f.x > 20 && f.x < 50 + 4 * SLOT + 30), 'nothing adds up')
    assert.equal(inkFrames(move).at(-1).x, to)
  }
})

test('#452 an icon counts as covered by the nearer edge of the drop, not by where the drop is heading', () => {
  const icon = { x: 100, w: 22 }
  const cover = (x, scaleX = 1) => inkCover({ x, scaleX }, 19, icon)
  assert.deepEqual([cover(100), cover(108), cover(92), cover(130), cover(60)], [1, 1, 1, 0, 0])
  near(cover(81), 0.5, 1e-9, 'edge on the middle of the icon')
  assert.ok(cover(75, 1.6) > cover(75), 'a stretched drop reaches further')
})
