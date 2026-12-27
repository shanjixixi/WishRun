// @tier unit
// #475 The numbers of .agents/tools/scroll-bench: a late frame is one that took longer than its name says, counted whole.
import assert from 'node:assert/strict'
import test from 'node:test'
import { analyse, frameStats, summarise } from '../scripts/scroll-analysis.mjs'

const late = ({ frames, over16, over16Pct, over33, over33Pct, over50 }) => ({ frames, over16, over16Pct, over33, over33Pct, over50 })

/** One traced gesture whose frames took `gaps` ms: the box moves 10px with each of them. */
function gesture(gaps, more = {}) {
  const at = [1000]
  for (const gap of gaps) at.push(at.at(-1) + gap)
  const us = t => Math.round(t * 1000)
  const mark = (name, t) => ({ name, cat: 'blink.user_timing', ts: us(t), pid: 7, tid: 1 })
  return [
    [mark('probe-start', 900), mark('probe-stop', at.at(-1) + 100), ...at.map(t => ({ name: 'DrawFrame', ts: us(t), pid: 7 }))],
    {
      at: 900, touchStart: 1000, touchEnd: at.at(-1), frames: at.map((t, i) => [t, i * 10]), scrollTop: gaps.length * 10, max: 5000,
      styleWrites: 0, scrollWrites: [], outside: [], offscreen: [], fx: [], ghosts: [], ghostGone: [], long: [], scrollEvents: 0, viewportEvents: 0, ...more,
    },
    1,
  ]
}

test('#475 bench: >16.7 and >33 mean longer than that, and percentages are whole frames over all frames', () => {
  for (const [gaps, over16, over16Pct, over33, over33Pct] of [
    [[16.8, 33.3], 2, 100, 1, 50],
    [[16.8, 33.3, 16.7, 33.0], 3, 75, 1, 25], // as long as the limit is not longer
    [[16.7, 16.6, 33.1, 33.4], 2, 50, 2, 50],
    [[16.7, 33.0], 1, 50, 0, 0],
    [[16.6, 50, 50.1], 2, 66.67, 2, 66.67],
  ]) {
    const expected = { frames: gaps.length, over16, over16Pct, over33, over33Pct, over50: gaps.filter(gap => gap === 50.1).length }
    assert.deepEqual(late(frameStats(gaps)), expected, `${gaps}`)
    const round = analyse(...gesture(gaps))
    assert.deepEqual(late(round), expected, `traced: ${gaps}`)
    assert.deepEqual(round.gapsUs, gaps.map(gap => Math.round(gap * 1000)), 'every frame time is kept')
    assert.deepEqual(late(frameStats(round.gapsUs.map(us => us / 1000))), expected, 'and gives the same count again')
  }
  assert.deepEqual(late(frameStats([])), { frames: 0, over16: 0, over16Pct: 0, over33: 0, over33Pct: 0, over50: 0 })
})

test('#475 bench: rounds are added up before a percentage is made', () => {
  // 1 of 400 and 1 of 2: the middle of the percentages would say 0.25 or 50.
  const rounds = [[33.3, ...Array(399).fill(16.6)], [33.1, 16.6], Array(200).fill(16.6)].map(frameStats)
  assert.deepEqual(rounds.map(round => round.over33), [1, 1, 0])
  assert.deepEqual(late(summarise(rounds)), { frames: 602, over16: 2, over16Pct: 0.33, over33: 2, over33Pct: 0.33, over50: 0 })
})

test('#475 bench: with a feed, writes and reversals count in one fixed window, also while the box stands still', () => {
  const write = t => [t, 'scrollTop', 0, 0]
  const feed = { window: 2500, at: Array.from({ length: 80 }, (_, i) => 500_000 + 500 + i * 50) }
  const [events, d, dir] = gesture([16.6, 16.6, 16.6], { origin: 500_000, feed, scrollWrites: [999, 1000, 1010, 3499, 3500].map(write) })
  d.frames.push([2000, 30], [2016, 20], [3600, 10])
  const { windowMs, windowFed, windowWrites, windowReversals } = analyse(events, d, dir)
  assert.deepEqual({ windowMs, windowFed, windowWrites, windowReversals }, { windowMs: 2500, windowFed: 50, windowWrites: 3, windowReversals: 1 })
  assert.equal(analyse(...gesture([16.6])).windowMs, undefined, 'no feed, no window')
})
