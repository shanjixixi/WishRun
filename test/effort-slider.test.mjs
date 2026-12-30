// @tier unit @area engine settings
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  INSET, RADIUS, TRAVEL_MS, levelPosition, pointerPosition, levelAt, keyLevel, rollAngle,
  restAt, retarget, sampleMotion, makeParticles, burstDistance,
} from '../frontend/src/lib/effort-slider.js'

test('档位数由模型决定，默认、端点、越界拖动和键盘共用同一坐标', () => {
  assert.ok(INSET - RADIUS >= 6, '首尾档时球与字段内边缘留有间距')
  for (const last of [0, 1, 2, 5, 10]) {
    for (let index = 0; index <= last; index++) {
      const p = levelPosition(index, last)
      assert.equal(levelAt(pointerPosition(INSET + p * 164, 164 + 2 * INSET), last), index)
      for (const key of ['ArrowUp', 'ArrowRight']) assert.equal(keyLevel(key, index, last), Math.min(index + 1, last))
      for (const key of ['ArrowDown', 'ArrowLeft']) assert.equal(keyLevel(key, index, last), Math.max(index - 1, 0))
      assert.equal(keyLevel('Home', index, last), 0)
      assert.equal(keyLevel('End', index, last), last)
      assert.equal(keyLevel('Tab', index, last), null)
    }
  }
  assert.equal(pointerPosition(-42, 188), 0)
  assert.equal(pointerPosition(248, 188), 1)
  assert.equal(levelAt(0.5, 5), 3)
  assert.equal(rollAngle(-3 * RADIUS, false), -3)
  assert.ok(Math.abs(rollAngle(2 * Math.PI * RADIUS, false) - Math.PI * 2) < 1e-12)
})

test('球与丝的粒子各有原点，前沿指数减速，悬停后错开回收', () => {
  for (const random of [0, 0.5, 0.999]) {
    const cloud = makeParticles(245, () => random)
    assert.equal(cloud.length, 1000)
    for (const [i, p] of cloud.entries()) {
      assert.ok(p.size >= 1 && p.size <= 3 && p.delay >= 0 && p.delay <= 150)
      assert.ok(Math.abs(Math.hypot(p.dx, p.dy) - 1) < 1e-10)
      if (i < 500) {
        assert.ok(Math.hypot(p.x - 245, p.y) <= RADIUS && p.reach >= 150 && p.reach <= 330)
      } else {
        assert.ok(p.x >= 0 && p.x <= 245 && Math.abs(p.y) <= RADIUS && p.reach >= 60 && p.reach <= 250)
      }
    }
  }
  for (const [ms, expected] of [[0, 0], [45, 111], [110, 209], [280, 304]]) {
    assert.equal(Math.round(burstDistance(ms, 330)), expected)
  }
  assert.ok(burstDistance(300, 150) > 139)
  assert.ok(burstDistance(750, 330) > 329)
  assert.ok(burstDistance(950, 330, 150) > burstDistance(950, 330))
  assert.ok(burstDistance(1050, 330) > 0.8 * 330)
  assert.equal(burstDistance(1300, 330), 0)
  assert.ok(burstDistance(1300, 330, 150) > 0)
  assert.equal(burstDistance(1350, 330, 150), 0)
})

test('只有用户首次到顶才爆散，回收亮度有界，减少动态效果时静止', () => {
  const initial = restAt(1)
  const idle = { position: 1, opacity: 1, age: -1, dust: 0, active: false }
  assert.deepEqual(sampleMotion(retarget(initial, 1, 0), 200), idle)
  const state = retarget(restAt(0), 1, 0)
  const at = age => sampleMotion(state, TRAVEL_MS + age)
  assert.equal(at(-1).dust, 0)
  assert.equal(at(0).opacity, 0)
  assert.equal(at(750).dust, 1)
  assert.ok(at(960).opacity > 0 && at(960).opacity < 0.1)
  assert.equal(at(1030).opacity, 0.5)
  assert.equal(at(1130).opacity, 1)
  assert.equal(at(1349).active, true)
  assert.deepEqual(at(1350), idle)
  assert.deepEqual(sampleMotion(retarget(state, 1, 200, true), 201), idle)
  assert.equal(rollAngle(75, true), 0)
})

test('拖动折返从在途位置接续，未到顶的爆散可取消，重复到顶无积压', () => {
  const up = retarget(restAt(0.2), 1, 0)
  const down = retarget(up, 0, 24)
  assert.equal(sampleMotion(up, 24).position, sampleMotion(down, 24).position)
  assert.equal(sampleMotion(down, 100).active, false)
  const interrupted = retarget(up, 0.3, 400)
  assert.equal(sampleMotion(interrupted, 400).opacity, 0)
  assert.ok(sampleMotion(interrupted, 434).dust < 1)
  assert.equal(sampleMotion(interrupted, 500).dust, 0)
  const drag = retarget(retarget(interrupted, 0.25, 444), 0.2, 467)
  assert.equal(sampleMotion(drag, 400 + TRAVEL_MS).dust, 0, '连续拖动不延长尘埃寿命')
  const again = retarget(interrupted, 1, 434)
  assert.equal(retarget(again, 1, 600), again)
  assert.equal(sampleMotion(again, 600).age, 600 - 434 - TRAVEL_MS)
  assert.equal(sampleMotion(again, 2000).active, false)
})
