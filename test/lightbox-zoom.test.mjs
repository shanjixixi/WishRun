// @tier unit
// Sizing rules of the image viewer: what fits, how far zooming goes, and 1:1.
import assert from 'node:assert/strict'
import test from 'node:test'
import { ACTUAL, SVG_MIN_HEIGHT, clampZoom, fitScale, imageSize, stepZoom, wheelZoom, zoomFactor } from '../frontend/src/lib/lightbox-zoom.js'

const wide = { width: 2880, height: 1800 }
const room = { width: 2494, height: 1310 }

test('a large picture fills the room on one axis and stays inside it on the other', () => {
  for (const natural of [wide, { width: 3840, height: 2985 }, { width: 1080, height: 12000 }, { width: 9000, height: 300 }]) {
    const size = imageSize(natural, fitScale(natural, room), 1)
    assert.ok(size.width <= room.width && size.height <= room.height, JSON.stringify(size))
    assert.ok(size.width === room.width || size.height === room.height, JSON.stringify(size))
    assert.ok(Math.abs(size.width / size.height / (natural.width / natural.height) - 1) < 0.02, JSON.stringify(size))
  }
})

test('a small picture keeps its own size, only a small SVG is raised to a readable height', () => {
  const small = { width: 320, height: 200 }
  assert.deepEqual(imageSize(small, fitScale(small, room), 1), small)
  const icon = { width: 24, height: 24 }
  assert.deepEqual(imageSize(icon, fitScale(icon, room, SVG_MIN_HEIGHT), 1), { width: 220, height: 220 })
  // Not at the price of leaving the room, and a large SVG is not affected.
  assert.deepEqual(imageSize(icon, fitScale(icon, { width: 100, height: 900 }, SVG_MIN_HEIGHT), 1), { width: 100, height: 100 })
  assert.equal(fitScale(wide, room, SVG_MIN_HEIGHT), fitScale(wide, room))
})

test('+ and - move by 25% of the fitted size between 50% and 300%', () => {
  const steps = (from, direction) => Array.from({ length: 12 }, () => (from = stepZoom(from, 1, direction)))
  assert.deepEqual(steps(1, 1).slice(0, 4), [1.25, 1.5, 1.75, 2])
  assert.equal(steps(1, 1).at(-1), 3)
  assert.deepEqual(steps(1, -1).slice(0, 3), [0.75, 0.5, 0.5])
})

test('1:1 is exact for every fit, always in reach, and + and - go on from it', () => {
  const tall = { width: 1080, height: 12000 }
  const fit = fitScale(tall, room)
  assert.deepEqual(imageSize(tall, fit, ACTUAL), tall)
  assert.ok(zoomFactor(ACTUAL, fit) > 9, 'far beyond 300%')
  assert.equal(clampZoom(99, fit), 1 / fit)
  assert.equal(stepZoom(ACTUAL, fit, -1), +(1 / fit - 0.25).toFixed(2))
  // A raised SVG icon has its 1:1 below 50%.
  assert.equal(clampZoom(0, 220 / 24), 1 / (220 / 24))
})

test('the wheel zooms both ways, a coarse mouse step is capped and a fine pinch step is not lost', () => {
  assert.ok(wheelZoom(1, 1, { deltaY: -4 }) > 1 && wheelZoom(1, 1, { deltaY: 4 }) < 1)
  assert.equal(wheelZoom(1, 1, { deltaY: -120 }), wheelZoom(1, 1, { deltaY: -900 }))
  assert.equal(wheelZoom(1, 1, { deltaY: -1, deltaMode: 1 }), wheelZoom(1, 1, { deltaY: -16 }))
  let zoom = 1
  for (let i = 0; i < 40; i++) zoom = wheelZoom(zoom, 1, { deltaY: -0.3 })
  assert.ok(zoom > 1.1, String(zoom))
  assert.equal(wheelZoom(3, 1, { deltaY: -120 }), 3)
  assert.equal(wheelZoom(0.5, 1, { deltaY: 120 }), 0.5)
})
