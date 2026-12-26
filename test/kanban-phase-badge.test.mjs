// @tier render @area board
// A kanban card drops the phase badge that only repeats its lane title; every other phase keeps its badge.
// Pure helper, wiring, CSS placement, and one real Chromium render.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as boardView from '../frontend/src/lib/board-view.js'
import { zh } from '../frontend/src/lib/i18n/zh.js'
import { openCoreDb } from '../src/core/db.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = rel => readFileSync(join(ROOT, rel), 'utf8')
const css = read('frontend/src/styles/app.css')
const BANNER = 'Kanban card head without a phase badge'

/** The style block of this feature: from its banner to the next top-level banner. */
function styleBlock() {
  const at = css.indexOf(BANNER)
  assert.ok(at > 0, 'app.css carries the block')
  const start = css.lastIndexOf('/* ====', at)
  const end = css.indexOf('/* ====', at)
  assert.ok(start > 0 && end > at, 'block bounds')
  return { start, end, body: css.slice(start, end) }
}

test('only the phase that repeats its lane title is redundant; other phases and laneless cards keep it', () => {
  const { isLanePhaseRedundant, LANE_CANONICAL_PHASE } = boardView
  assert.equal(typeof isLanePhaseRedundant, 'function')
  assert.deepEqual({ ...LANE_CANONICAL_PHASE }, { todo: 'todo', active: 'building', done: 'done' })
  assert.ok(Object.isFrozen(LANE_CANONICAL_PHASE))
  for (const [phase, lane] of [['todo', 'todo'], ['building', 'active'], ['done', 'done']]) {
    assert.equal(isLanePhaseRedundant(phase, lane), true, `${phase} in ${lane}`)
  }
  for (const [phase, lane] of [['queued', 'todo'], ['confirm', 'todo'], ['reviewing', 'active'], ['merging', 'active'],
    ['review', 'review'], ['failed', 'review'], ['closed', 'done'], ['done', ''], ['building', 'todo'], ['todo', undefined],
    [undefined, 'constructor'], ['function', 'constructor'], ['', '']]) {
    assert.equal(isLanePhaseRedundant(phase, lane), false, `${phase} in ${lane || '(no lane)'}`)
  }
})

test('wiring: kanban badge gate + ghost guard', () => {
  const kb = read('frontend/src/components/KanbanBoard.jsx')
  assert.match(kb, /\n\s*isLanePhaseRedundant,\n[^}]*\} from '\.\.\/lib\/board-view\.js'/)
  assert.match(kb, /const phaseRedundant = isLanePhaseRedundant\(card\.phase, laneId\)/)
  assert.match(kb, /\{!phaseRedundant && <span className=\{`ic-badge \$\{pm\.tone\} ic-todo-card-phase`\}>\{pm\.label\}<\/span>\}/)
  assert.equal((kb.match(/ic-todo-card-phase`\}>/g) || []).length, 1, 'one phase badge, always behind the gate')
  // the FLIP ghost copies the badge padding only when the badge exists
  assert.match(kb, /if \(src && dst\) dst\.style\[prop\] = getComputedStyle\(src\)\[prop\]/)
  assert.doesNotMatch(kb, /ghost\.querySelector\(selector\)\.style\[prop\]/)
})

test('CSS: one top-level block between the in-app update block and #81; tokens only', () => {
  const { start, end, body } = styleBlock()
  const update = css.indexOf(' * k377 In-app update')
  const touch = css.indexOf(' * #81 Mobile touch targets')
  assert.ok(update > 0 && touch > 0, 'both neighbours exist')
  assert.ok(start > update, 'after the in-app update block')
  assert.ok(end <= css.lastIndexOf('/* ====', touch), 'before the #81 block (it stays last)')
  const before = css.slice(0, start).replace(/\/\*[\s\S]*?\*\//g, '')
  assert.equal(before.split('{').length - before.split('}').length, 0, 'top level, not nested in an earlier @media')
  assert.ok(body.startsWith('/* ===='))
  assert.doesNotMatch(body, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'no colour literals, comments included')
  assert.doesNotMatch(body, /!important|@keyframes|transition\s*:\s*all|position:\s*fixed|\.ic-topic-row/)
  assert.match(body, /\n\.ic-todo-card-head:not\(:has\(> \.ic-todo-card-phase\)\) > \.ic-card-orb \{\s*margin-left: auto;/)
})

// ---------------------------------------------------------------- real Chromium, isolated kernel

const binary = findChromium()
const LONG_TOPIC = '星图离线索引迁移与旧版观测记录、备注、收藏位置的逐项核对和回滚预案（含桌面端与手机端）'
const CARDS = [
  // [id, lane, phase]: redundant badges (todo / building / done) are hidden, every other phase keeps its badge
  ['c-todo', 'todo', 'todo'], ['c-queued', 'todo', 'queued'], ['c-confirm', 'todo', 'confirm'],
  ['c-build', 'active', 'building'], ['c-reviewing', 'active', 'reviewing'],
  ['c-review', 'review', 'review'], ['c-failed', 'review', 'failed'],
  ['c-done', 'done', 'done'], ['c-closed', 'done', 'closed'],
]

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: '星图工坊', autoDispatch: false })
    db.createTopic({ id: 'tp-main', projectId: 'atlas', title: LONG_TOPIC, autopilot: false })
    db.createTopic({ id: 'tp-short', projectId: 'atlas', title: '周报', autopilot: false })
    for (const [id, , phase] of CARDS) db.createTodo({ id, projectId: 'atlas', topicId: 'tp-main', title: `卡片 ${id}`, phase })
  } finally {
    db.close()
  }
}

renderTest('真渲染：看板只隐藏与列名同义的阶段徽章，其余阶段照常显示；运行中的进度点贴右', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 120000,
}, async signal => {
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-kanban-phase-badge-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    seed(join(root, 'data'))
    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    // --no-engine startup recovery settles running phases; put them back the way a live run shows them.
    const live = openCoreDb({ dataDir: kernel.dataDir })
    try {
      live.updateTodo('c-build', { phase: 'building' })
      live.updateTodo('c-reviewing', { phase: 'reviewing' })
    } finally {
      live.close()
    }
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.addEventListener('error', e => { (window.__pageErrors ||= []).push(String(e.message)) })` })
    // ---- kanban (wide enough that no lane folds into a rail)
    await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false })
    await send('Page.navigate', { url: `${kernel.base}/?topic=tp-main&theme=light` })
    await waitFor(() => evaluate(`${JSON.stringify(CARDS.map(c => c[0]))}.every(id => document.querySelector('[data-testid="todo-card-' + id + '"]'))`), 'all cards')
    const cards = await evaluate(`(${JSON.stringify(CARDS)}).map(([id]) => {
      const el = document.querySelector('[data-testid="todo-card-' + id + '"]')
      const head = el.querySelector('.ic-todo-card-head'), badge = head.querySelector('.ic-todo-card-phase'), orb = head.querySelector('.ic-card-orb')
      return { id, lane: el.dataset.lane, badge: badge ? badge.textContent : null,
        orbGap: orb ? Math.round(head.getBoundingClientRect().right - orb.getBoundingClientRect().right) : null }
    })`)
    const where = JSON.stringify(cards)
    for (const [i, [id, lane, phase]] of CARDS.entries()) {
      assert.equal(cards[i].lane, lane, `${id} lane: ${where}`)
      const redundant = ['todo', 'building', 'done'].includes(phase)
      assert.equal(cards[i].badge, redundant ? null : zh[`phase.${phase}`], `${id} (${phase}) badge: ${where}`)
    }
    // with or without a badge next to it, the run orb ends at the right edge of the card head
    for (const id of ['c-build', 'c-reviewing']) assert.equal(cards.find(c => c.id === id).orbGap, 0, `${id} orb: ${where}`)
    assert.deepEqual(await evaluate('window.__pageErrors || []'), [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})
