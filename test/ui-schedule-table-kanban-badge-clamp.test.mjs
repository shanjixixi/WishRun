// Schedules rules table scrolls inside its card with a pinned action column, kanban cards drop the phase badge that
// only repeats their lane title, and long toast text clamps to four lines with an ellipsis. Pure helper, wiring, CSS
// placement, and one real Chromium render of all three. Helpers are imported as a namespace so each check fails on
// its own on a tree without the change.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as boardView from '../frontend/src/lib/board-view.js'
import { zh } from '../frontend/src/lib/i18n/zh.js'
import { openCoreDb } from '../src/core/db.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = rel => readFileSync(join(ROOT, rel), 'utf8')
const css = read('frontend/src/styles/app.css')
const BANNER = 'Schedules table scroller, kanban card phase badge and toast text clamp'

/** This change's block: from its banner to the next top-level banner. */
function ownBlock() {
  const at = css.indexOf(BANNER)
  assert.ok(at > 0, 'app.css carries the schedules table / card badge / toast block')
  const start = css.lastIndexOf('/* ====', at)
  const end = css.indexOf('/* ====', at)
  assert.ok(start > 0 && end > at, 'block bounds')
  return { start, end, body: css.slice(start, end) }
}

/** Body of the first `@media (min-width: 861px) {` inside the block (brace-matched). */
function desktopMedia(body) {
  const open = body.indexOf('@media (min-width: 861px) {')
  assert.ok(open >= 0, 'desktop media block')
  let depth = 0
  for (let i = body.indexOf('{', open); i < body.length; i++) {
    if (body[i] === '{') depth++
    else if (body[i] === '}' && --depth === 0) return body.slice(open, i + 1)
  }
  throw new Error('unbalanced media block')
}

test('card badge: only the phase that repeats its lane title is redundant; other phases and laneless cards keep it', () => {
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

test('wiring: schedules scrollers + titles, kanban badge gate + ghost guard, toast text span', () => {
  const sched = read('frontend/src/components/SchedulesView.jsx')
  assert.match(sched, /<div className="ic-sched-table-scroll" data-testid="schedule-table-scroll">\s*<table className="ic-table ic-sched-table ic-sched-rules">/)
  // the recent-runs table is wrapped too and keeps the exact class the #81 phone rules (and k81) key on
  assert.match(sched, /<div className="ic-sched-table-scroll">\s*<table className="ic-table ic-sched-table">/)
  assert.match(sched, /className="ic-sched-target-name" title=\{tv\.name\}/)
  assert.match(sched, /className="ic-hint ic-sched-note" title=\{s\.note\}/)
  assert.match(sched, /className="ic-hint ic-mono" title=\{freqDesc\}/)
  assert.match(sched, /className=\{`ic-sched-result tone-\$\{rv\.tone\}`\} title=\{kernelText\(rv\.text\)\}/)

  const kb = read('frontend/src/components/KanbanBoard.jsx')
  assert.match(kb, /\n\s*isLanePhaseRedundant,\n[\s\S]*?\} from '\.\.\/lib\/board-view\.js'/)
  assert.match(kb, /const phaseRedundant = isLanePhaseRedundant\(card\.phase, laneId\)/)
  assert.match(kb, /\{!phaseRedundant && <span className=\{`ic-badge \$\{pm\.tone\} ic-todo-card-phase`\}>\{pm\.label\}<\/span>\}/)
  assert.equal((kb.match(/ic-todo-card-phase`\}>/g) || []).length, 1, 'one phase badge, always behind the gate')
  // the FLIP ghost copies the badge padding only when the badge exists
  assert.match(kb, /if \(src && dst\) dst\.style\[prop\] = getComputedStyle\(src\)\[prop\]/)
  assert.doesNotMatch(kb, /ghost\.querySelector\(selector\)\.style\[prop\]/)

  const app = read('frontend/src/App.jsx')
  assert.match(app, /<span className="ic-toast-text" title=\{typeof t\.message === 'string' \? t\.message : undefined\}>\{t\.message\}<\/span>/)
})

test('CSS: one top-level block after the topic ownership pill block and before #81; semantic tokens only', () => {
  const { start, end, body } = ownBlock()
  const k81 = css.lastIndexOf('/* ====', css.indexOf(' * #81 Mobile touch targets'))
  assert.ok(k81 > 0 && end <= k81, 'before the #81 block (k81 keeps #81 last)')
  const pill = css.indexOf(' * Topic ownership pill in the chat header')
  assert.ok(pill > 0 && start > pill, 'after the topic ownership pill block')
  assert.ok(start > css.indexOf('Board "To do" lane: "Scheduled" section'), 'after the board Scheduled block')
  const before = css.slice(0, start).replace(/\/\*[\s\S]*?\*\//g, '')
  assert.equal(before.split('{').length - before.split('}').length, 0, 'top level, not nested in an earlier @media')
  assert.ok(body.startsWith('/* ===='))
  assert.doesNotMatch(body, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'no colour literals, comments included')
  assert.doesNotMatch(body, /!important|@keyframes|transition\s*:\s*all|position:\s*fixed|\.ic-topic-row/)
  for (const m of body.matchAll(/font-size:\s*([^;]+);/g)) assert.match(m[1], /^var\(--fs-(xs|sm|base)\)$/, m[0])

  // schedules table
  assert.match(body, /\n\.ic-sched-table-scroll \{[^}]*overflow-x: auto;[^}]*overscroll-behavior-x: contain;/)
  assert.match(body, /\n\.ic-sched-target-name,\n\.ic-sched-note \{[^}]*-webkit-line-clamp: 2;[^}]*white-space: normal;/)
  const desk = desktopMedia(body)
  assert.match(desk, /\.ic-sched-table\.ic-sched-rules \{[^}]*table-layout: fixed;[^}]*min-width: \d+px;/)
  for (const n of [2, 3, 4, 5, 6]) assert.match(desk, new RegExp(`\\.ic-sched-rules th:nth-child\\(${n}\\) \\{ width: \\d+px; \\}`))
  for (const n of [3, 4]) {
    const px = Number(new RegExp(`th:nth-child\\(${n}\\) \\{ width: (\\d+)px; \\}`).exec(desk)[1])
    assert.ok(px >= 164, `column ${n} fits a four-digit-year time (${px}px)`)
  }
  assert.match(desk, /\.ic-sched-rules th:last-child,\n\s*\.ic-sched-rules td\.ic-sched-actions \{[^}]*position: sticky;[^}]*right: 0;/)
  assert.match(desk, /\.ic-sched-rules \.ic-sched-result \{[^}]*white-space: nowrap;[^}]*text-overflow: ellipsis;/)
  // card head / toast
  assert.match(body, /\n\.ic-todo-card-head:not\(:has\(> \.ic-todo-card-phase\)\) > \.ic-card-orb \{\s*margin-left: auto;/)
  assert.match(body, /\n\.ic-toast-text \{[^}]*min-width: 0;[^}]*-webkit-line-clamp: 4;[^}]*overflow: hidden;[^}]*overflow-wrap: anywhere;/)
})

// ---------------------------------------------------------------- real Chromium, isolated kernel

const binary = findChromium()
const LONG_TOPIC = '星图离线索引迁移与旧版观测记录、备注、收藏位置的逐项核对和回滚预案（含桌面端与手机端）'
const LONG_NOTE = '每周一早上先核对上周的离线索引构建日志 StarAtlasOfflineIndexBuildLogWithoutAnyBreakOpportunity，再唤醒话题汇总'
const LONG_TOAST = '触发失败：' + '目标话题的离线索引仍在重建，调度器无法确认上一轮是否已经结束，请稍后在话题里确认后再试。'.repeat(6)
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

/** Page-side probe of the schedules page; returns plain numbers so a failing assert prints them. */
async function probeSchedules() {
  await document.fonts.ready
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const doc = document.scrollingElement
  const page = document.querySelector('.ic-page-scroll')
  const scroller = document.querySelector('[data-testid="schedule-table-scroll"]')
  const table = scroller?.querySelector('table')
  const box = el => el.getBoundingClientRect()
  const inside = (child, parent, slack = 0.5) => {
    const c = box(child), p = box(parent)
    return c.left >= p.left - slack && c.right <= p.right + slack
  }
  const rows = [...(table?.querySelectorAll('tbody tr') || [])]
  const cellsFit = rows.every(tr => [...tr.querySelectorAll('td:nth-child(5) .ic-switch, td.ic-sched-actions .ic-row')]
    .every(el => inside(el, el.closest('td'))))
  const headFits = [...(table?.querySelectorAll('th') || [])].every(th => th.scrollWidth <= th.clientWidth)
  const pinned = () => {
    const td = rows[0]?.querySelector('td.ic-sched-actions')
    const btn = td?.querySelector('button')
    if (!td || !btn) return { gap: -1, hit: false }
    const b = box(btn)
    const hit = btn.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2))
    return { gap: Math.round((box(scroller).right - box(td).right) * 10) / 10, hit, visible: inside(btn, scroller) }
  }
  scroller.scrollLeft = 0
  const atStart = pinned()
  scroller.scrollLeft = scroller.scrollWidth
  const atEnd = pinned()
  scroller.scrollLeft = 0
  return {
    width: innerWidth,
    docOverflow: doc.scrollWidth - doc.clientWidth,
    pageOverflow: page ? page.scrollWidth - page.clientWidth : -1,
    scrollerScroll: scroller ? scroller.scrollWidth - scroller.clientWidth : -1,
    layout: table ? getComputedStyle(table).tableLayout : '',
    theadDisplay: table ? getComputedStyle(table.querySelector('thead')).display : '',
    rows: rows.length,
    cellsFit,
    headFits,
    atStart,
    atEnd,
  }
}

renderTest('real page: the schedules table scrolls inside its card with the action column pinned and no page-wide scroll; the board hides only the phase badge that repeats the lane title; a long toast clamps to four lines', {
  skip: !binary && 'Chromium / Chrome not found', timeout: 120000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-sched-table-badge-')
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
    for (const [topicId, note] of [['tp-main', LONG_NOTE], ['tp-short', ''], ['tp-main', '']]) {
      await rpc(kernel.base, 'save-schedule', { target: 'topic', topicId, frequency: 'weekly', weekday: 1, hour: 9, minute: 30, enabled: true, note })
    }
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    // trigger-schedule answers with a long kernel error, so "run now" raises a long error toast through rpc().
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
      const orig = window.fetch.bind(window)
      window.fetch = async (...args) => String(args[0]?.url || args[0] || '').includes('/api/rpc/trigger-schedule')
        ? new Response(JSON.stringify({ ok: false, error: ${JSON.stringify(LONG_TOAST)} }), { status: 500, headers: { 'content-type': 'application/json' } })
        : orig(...args)
      window.addEventListener('error', e => { (window.__pageErrors ||= []).push(String(e.message)) })
    })()` })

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
    const orb = cards.find(c => c.id === 'c-build').orbGap
    if (orb !== null) assert.ok(orb <= 1, `a running card's orb sits at the right edge without the badge: ${where}`)

    // ---- schedules: desktop widths, then a phone
    const openSchedules = async () => {
      await waitFor(() => evaluate(`!!document.querySelector('.ic-shell[data-ic-ready="true"] button[aria-label="${zh['nav.schedules']}"]')`), 'shell')
      await evaluate(`document.querySelector('button[aria-label="${zh['nav.schedules']}"]').click()`)
      await waitFor(() => evaluate(`document.querySelectorAll('[data-testid="schedule-table-scroll"] tbody tr').length === 3`), 'schedule rows')
    }
    for (const [width, height, lang] of [[1024, 768, 'zh'], [1440, 900, 'zh'], [1024, 768, 'en']]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
      await send('Page.navigate', { url: `${kernel.base}/?theme=dark` })
      await waitFor(() => evaluate('document.readyState === "complete"'), 'loaded')
      await evaluate(`localStorage.setItem('infinite-code:locale', '${lang}')`)
      await send('Page.reload', {})
      if (lang === 'en') {
        await waitFor(() => evaluate(`!!document.querySelector('.ic-shell[data-ic-ready="true"] button[aria-label="Schedules"]')`), 'shell en')
        await evaluate(`document.querySelector('button[aria-label="Schedules"]').click()`)
        await waitFor(() => evaluate(`document.querySelectorAll('[data-testid="schedule-table-scroll"] tbody tr').length === 3`), 'schedule rows en')
      } else {
        await openSchedules()
      }
      const p = await evaluate('(' + probeSchedules + ')()')
      const at = `${width} ${lang} ${JSON.stringify(p)}`
      assert.equal(p.layout, 'fixed', at)
      assert.ok(p.docOverflow <= 0 && p.pageOverflow <= 0, 'the page itself never scrolls sideways: ' + at)
      if (width === 1024) assert.ok(p.scrollerScroll > 0, 'the table scrolls inside its card: ' + at)
      for (const s of [p.atStart, p.atEnd]) {
        assert.ok(s.gap >= -0.5 && s.gap <= 1, 'the action column stays on the scroller\'s right edge: ' + at)
        assert.ok(s.hit && s.visible, 'run-now stays visible and clickable: ' + at)
      }
      assert.ok(p.cellsFit, 'status switch and action buttons fit their cells: ' + at)
      assert.ok(p.headFits, 'no header spills out of its column: ' + at)
    }
    await evaluate(`localStorage.setItem('infinite-code:locale', 'zh')`)
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await send('Page.reload', {})
    await openSchedules()
    const phone = await evaluate('(' + probeSchedules + ')()')
    assert.equal(phone.theadDisplay, 'none', 'phones keep the #81 stacked rows: ' + JSON.stringify(phone))
    assert.ok(phone.docOverflow <= 0 && phone.pageOverflow <= 0 && phone.scrollerScroll <= 0, JSON.stringify(phone))

    // ---- toast: a long error clamps to four lines, keeps the full text in the title, dismiss stays reachable
    for (const [width, height, mobile] of [[1440, 900, false], [390, 844, true]]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
      await send('Page.reload', {})
      await openSchedules()
      await evaluate(`document.querySelector('[data-testid="schedule-table-scroll"] td.ic-sched-actions button').click()`)
      await waitFor(() => evaluate(`!!document.querySelector('.ic-toast.error .ic-toast-text')`), 'error toast')
      const toast = await evaluate(`(() => {
        const el = document.querySelector('.ic-toast.error .ic-toast-text'), toast = el.closest('.ic-toast')
        const cs = getComputedStyle(el), line = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5
        const close = toast.querySelector('button[aria-label]'), r = close.getBoundingClientRect(), t = toast.getBoundingClientRect()
        return { lines: Math.round(el.clientHeight / line), clamped: el.scrollHeight > el.clientHeight + 1, title: el.title,
          overflowX: toast.scrollWidth - toast.clientWidth, right: t.right, vw: innerWidth,
          closeHit: close.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) }
      })()`)
      const at = `${width} ${JSON.stringify({ ...toast, title: toast.title.length })}`
      assert.ok(toast.clamped && toast.lines <= 4 && toast.lines >= 2, 'long toast text clamps to four lines: ' + at)
      assert.equal(toast.title, LONG_TOAST, 'the full text stays in the title')
      assert.ok(toast.overflowX <= 0 && toast.right <= toast.vw, 'no sideways spill: ' + at)
      assert.ok(toast.closeHit, 'the dismiss button stays reachable: ' + at)
    }
    assert.deepEqual(await evaluate('window.__pageErrors || []'), [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})
