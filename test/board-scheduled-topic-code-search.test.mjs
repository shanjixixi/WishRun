// Board "Scheduled" section: topic entries show the topic code. The second row and the hover text read "T-05 Title",
// as in the sidebar and on the schedules page, and T-05 / t5 / T05 in the board search names exactly that topic
// (a bare number and #N stay card numbers on the board). board-scheduled.js still imports i18n only and
// KanbanBoard's import line is unchanged. Namespace imports, so on a tree without the change each case fails on its own.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as m from '../frontend/src/lib/board-scheduled.js'
import * as locator from '../frontend/src/lib/topic-locator.js'
import * as i18n from '../frontend/src/lib/i18n/index.js'
import { zh } from '../frontend/src/lib/i18n/zh.js'
import * as topicCode from '../src/shared/topic-code.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = rel => readFileSync(join(ROOT, rel), 'utf8')
const memStore = () => {
  const s = new Map()
  return { getItem: k => (s.has(k) ? s.get(k) : null), setItem: (k, v) => { s.set(k, String(v)) }, removeItem: k => { s.delete(k) } }
}
const withLocale = (locale, fn) => {
  i18n.writeLocale(locale, memStore())
  try { return fn() } finally { i18n.writeLocale('zh', memStore()) }
}
const label = (dict, key, vars) => {
  const s = dict[key] ?? `<missing ${key}>`
  return vars ? s.replace(/\{(\w+)\}/g, (x, k) => (Object.hasOwn(vars, k) ? String(vars[k]) : x)) : s
}
const beijing = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h - 8, mi)
const topics = () => new Map([
  ['t-a', { id: 't-a', number: 5, title: '周报汇总', projectId: 'p-a', archived: false }],
  ['t-b', { id: 't-b', number: 50, title: '发布巡检', projectId: 'p-a', archived: false }],
  ['t-c', { id: 't-c', number: 123, title: '季度复盘', projectId: 'p-a', archived: false }],
  ['t-n', { id: 't-n', title: '旧话题（无编号）', projectId: 'p-a', archived: false }],
])
const tsch = (id, topicId, extra = {}) => ({
  id, target: 'topic', todoId: '', topicId, projectId: 'p-a', enabled: true, targetState: 'ok', frequency: 'daily', hour: 9, minute: 0, note: '', ...extra,
})
const RULES = [tsch('s-a', 't-a'), tsch('s-b', 't-b'), tsch('s-c', 't-c'), tsch('s-n', 't-n', { note: 'T-05 交接说明' })]
const hits = search => m.topicScheduleEntries(RULES, { topicsById: topics(), filters: { search } }).map(e => e.schedule.id)

test('topic code: the local copy matches formatTopicCode value for value (no cross-module import)', () => {
  const samples = [1, 5, 9, 10, 99, 100, 123, 4567, 999999999, 0, -3, 1.5, '7', '12', null, undefined, NaN, 2 ** 53, 'x']
  for (const n of samples) {
    const want = topicCode.formatTopicCode(n)
    assert.equal(m.scheduledTopicCode({ number: n }), want, `number ${String(n)}`)
    assert.equal(locator.formatTopicCode(n), want, 'frontend locator agrees with the kernel')
  }
  assert.equal(m.scheduledTopicCode(null), '')
  assert.equal(m.scheduledTopicCode({ number: 5 }), 'T-05')
  assert.equal(m.scheduledTopicCode({ number: 123 }), 'T-123')
})

test('search: entries carry topicCode; T-05 / t5 / T05 / t-005 hit that topic exactly, T-0 / T-50 do not hit 5; #5 and bare numbers keep their card meaning', () => {
  const entries = m.topicScheduleEntries(RULES, { topicsById: topics() })
  assert.deepEqual(entries.map(e => [e.schedule.id, e.topicCode]), [['s-a', 'T-05'], ['s-b', 'T-50'], ['s-c', 'T-123'], ['s-n', '']])
  for (const q of ['T-05', 't5', 'T05', 't-005', '  t-05  ']) assert.deepEqual(hits(q), ['s-a', 's-n'].filter(id => id === 's-a' || q.trim().toLowerCase() === 't-05'), q)
  assert.deepEqual(hits('T-50'), ['s-b'], 'exact number, not a prefix of 5')
  assert.deepEqual(hits('t123'), ['s-c'])
  assert.deepEqual(hits('T-0'), ['s-n'], 'T-0 names no topic by number; plain text (the note "T-05 …") still matches')
  assert.ok(!hits('#5').includes('s-a'), '#5 is a card number on the board, not topic 5')
  assert.ok(!hits('5').includes('s-a'), 'a bare 5 is a card number on the board, not topic 5')
  assert.deepEqual(hits('5'), ['s-n'], 'a bare number still matches text, as before')
  assert.deepEqual(hits('T-05 周报'), ['s-a'], 'every term must hit (topic code + title)')
  assert.deepEqual(hits('T-05 复盘'), [])
  assert.deepEqual(hits('周报'), ['s-a'], 'plain text search unchanged')
  assert.deepEqual(hits('交接'), ['s-n'], 'note search unchanged')
  assert.deepEqual(hits('t-a'), ['s-a'], 'topic id search unchanged')
})

test('tooltip: the topic line carries the topic code; without a number it reads exactly as before', () => {
  const [a] = m.topicScheduleEntries([RULES[0]], { topicsById: topics() })
  const nowMs = beijing(2026, 12, 18, 10, 0)
  const tip = m.scheduledEntryTooltip(a, { nowMs }).split('\n')
  assert.equal(tip[0], '周报汇总')
  assert.ok(tip.includes(label(zh, 'boardScheduled.tipTopic', { title: 'T-05 周报汇总' })), tip.join(' | '))
  const plainTopics = new Map([...topics()].map(([id, t]) => [id, { ...t, number: undefined }]))
  const [bare] = m.topicScheduleEntries([RULES[0]], { topicsById: plainTopics })
  assert.equal(bare.topicCode, '')
  assert.ok(m.scheduledEntryTooltip(bare, { nowMs }).split('\n').includes(label(zh, 'boardScheduled.tipTopic', { title: '周报汇总' })))
  const en = withLocale('en', () => m.scheduledEntryTooltip(a, { nowMs }))
  assert.match(en, /T-05 周报汇总/)
})

test('source: board-scheduled.js still imports i18n only, KanbanBoard\'s import line is unchanged, the topic row renders the code', () => {
  const lib = read('frontend/src/lib/board-scheduled.js')
  assert.deepEqual([...lib.matchAll(/^import .* from '([^']+)'$/gm)].map(x => x[1]), ['./i18n/index.js'])
  const kb = read('frontend/src/components/KanbanBoard.jsx')
  assert.match(kb, /^import \{ buildTodoScheduledView, formatScheduleCompact, readScheduledCollapsed, scheduledEntryTooltip, writeScheduledCollapsed \} from '\.\.\/lib\/board-scheduled\.js'$/m)
  assert.match(kb, /<span>\{\[entry\.topicCode, topicTitle\]\.filter\(Boolean\)\.join\(' '\)\}<\/span>/)
  assert.match(lib, /lines\.push\(translate\('boardScheduled\.tipTopic', \{ title: \[entry\.topicCode, entry\.topicTitle\]\.filter\(Boolean\)\.join\(' '\) \}\)\)/)
})

// ---------------------------------------------------------------------------------------------------------------
// Real render: kernel + Chromium on web/dist (topics get T-01, T-02 from the kernel's counter).

const binary = findChromium()

function makeRepo(dir) {
  mkdirSync(dir, { recursive: true })
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore', env })
  git('init', '-q')
  writeFileSync(join(dir, 'README.md'), '# atlas\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
}

async function seed(root) {
  const repo = join(root, 'repo')
  makeRepo(repo)
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws') })
  try {
    await core.startupRecovery
    core.db.updateSettings({ onboardingCompleted: true })
    core.db.createProject({ id: 'atlas', name: '星图工坊', mode: 'repo', repoPath: repo, autoDispatch: false })
    const t1 = core.db.createTopic({ id: 'tp-weekly', projectId: 'atlas', title: '周报汇总', autopilot: false })
    const t2 = core.db.createTopic({ id: 'tp-release', projectId: 'atlas', title: '发布巡检', autopilot: false })
    core.db.saveSchedule({ id: 'sch-weekly', target: 'topic', topicId: 'tp-weekly', projectId: 'atlas', frequency: 'weekly', weekday: 0, hour: 3, minute: 30, enabled: true, note: '' })
    core.db.saveSchedule({ id: 'sch-release', target: 'topic', topicId: 'tp-release', projectId: 'atlas', frequency: 'daily', hour: 9, minute: 0, enabled: true, note: '' })
    return [core.db.getTopic(t1?.id || 'tp-weekly'), core.db.getTopic(t2?.id || 'tp-release')]
  } finally {
    core.dispose()
  }
}

renderTest('real page: scheduled topic rows and their hover text show the topic code; the board search finds T-02 / t1 exactly, #1 does not match a topic code', {
  skip: !binary && 'Chromium / Chrome not found', timeout: 120000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-board-sched-code-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const [weekly, release] = await seed(root)
    const codeW = topicCode.formatTopicCode(weekly.number)
    const codeR = topicCode.formatTopicCode(release.number)
    assert.ok(codeW && codeR && codeW !== codeR, 'the kernel numbered both topics')
    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "window.addEventListener('error', e => { (window.__pageErrors ||= []).push(String(e.message)) })" })
    await send('Page.bringToFront')
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await send('Page.navigate', { url: `${kernel.base}/?topic=tp-weekly&theme=light` })
    const items = () => evaluate(`[...document.querySelectorAll('[data-testid^="todo-schedule-topic-"][data-scheduled-kind="topic"]')].map(el => ({
      id: el.dataset.testid.replace('todo-schedule-topic-', ''), title: el.title,
      name: el.querySelector('[data-testid^="todo-schedule-topic-name-"]')?.textContent.trim() }))`)
    await waitFor(async () => (await items()).length === 2, 'two topic schedules on the board')
    const byId = Object.fromEntries((await items()).map(i => [i.id, i]))
    assert.equal(byId['sch-weekly'].name, `${codeW} 周报汇总`)
    assert.equal(byId['sch-release'].name, `${codeR} 发布巡检`)
    assert.ok(byId['sch-weekly'].title.split('\n').includes(label(zh, 'boardScheduled.tipTopic', { title: `${codeW} 周报汇总` })), byId['sch-weekly'].title)
    await evaluate(`document.querySelector('[data-testid="btn-board-filter"]').click()`)
    await waitFor(() => evaluate(`!!document.querySelector('[data-testid="input-board-search"]')`), 'filter pop')
    const typeSearch = v => evaluate(`(() => { const el = document.querySelector('[data-testid="input-board-search"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    const shown = async want => waitFor(async () => JSON.stringify((await items()).map(i => i.id).sort()) === JSON.stringify(want), `search shows ${want.join(',') || 'nothing'}`)
    await typeSearch(codeR)
    await shown(['sch-release'])
    await typeSearch(`t${release.number}`)
    await shown(['sch-release'])
    await typeSearch(`T${String(weekly.number).padStart(2, '0')}`)
    await shown(['sch-weekly'])
    await typeSearch(`#${weekly.number}`)
    await shown([])
    await typeSearch('')
    await shown(['sch-release', 'sch-weekly'])
    assert.deepEqual(await evaluate('window.__pageErrors || []'), [])
  } finally {
    unwatch()
    await page?.close?.()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})
