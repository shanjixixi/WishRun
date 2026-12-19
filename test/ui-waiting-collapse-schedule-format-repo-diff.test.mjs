// The decision card folds into one bar per topic + decision, long inline code in bubble paragraphs wraps its
// trailing spaces instead of hanging them past the bubble, cross-year times on the schedules page carry the year and
// schedule statuses read as words, and the repo browser's commit diff reuses the drawer's line-numbered DiffLines
// with the shared wrap toggle. Pure helpers, wiring, CSS placement, and two real Chromium renders.
// Helpers of files that already exist are imported as namespaces (and the new waiting-card.js dynamically), so each
// check fails on its own on a tree without this change.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as api from '../frontend/src/lib/api.js'
import * as scheduleView from '../frontend/src/lib/schedule-view.js'
import * as i18n from '../frontend/src/lib/i18n/index.js'
import { en } from '../frontend/src/lib/i18n/en.js'
import { zh } from '../frontend/src/lib/i18n/zh.js'
import { createCoreEngine } from '../src/core/index.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = rel => readFileSync(join(ROOT, rel), 'utf8')
const css = read('frontend/src/styles/app.css')
const BANNER = 'Decision card fold, bubble inline-code wrap and repo diff tools'
const memStore = (init = {}) => {
  const m = new Map(Object.entries(init))
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)) }, removeItem: k => { m.delete(k) } }
}
// A key missing on an older tree must not turn a text check into a TypeError (behaviour is asserted first anyway).
const label = (dict, key, vars) => {
  const s = dict[key] ?? `<missing ${key}>`
  return vars ? s.replace(/\{(\w+)\}/g, (m, k) => (Object.hasOwn(vars, k) ? String(vars[k]) : m)) : s
}
const yearOf = ms => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(new Date(ms)))
const beijing = (y, mo, d, h, mi) => Date.parse(`${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}:00+08:00`)

/** This change's app.css block: from its banner to the next top-level banner. */
function ownBlock() {
  const at = css.indexOf(BANNER)
  assert.ok(at > 0, 'app.css carries the decision card / inline code / repo diff block')
  const start = css.lastIndexOf('/* ====', at)
  const end = css.indexOf('/* ====', at)
  assert.ok(start > 0 && end > at, 'block bounds')
  return { start, end, body: css.slice(start, end) }
}

test('waiting card: one fold key per topic + decision instance, remembered per tab, bounded, with a memory fallback', async () => {
  const { WAITING_FOLD_KEY, isWaitingFolded, waitingInstanceKey, writeWaitingFolded } = await import('../frontend/src/lib/waiting-card.js')
  assert.equal(WAITING_FOLD_KEY, 'infinite-code:waiting-folded')
  const q = { title: '迁移收藏？', why: '旧索引不兼容', options: [{ id: 'a', label: '迁移' }, { id: 'b', label: '稍后' }], askedAt: 1797500000000 }
  const key = waitingInstanceKey('tp-1', q)
  assert.match(key, /^tp-1:[0-9a-z]+$/)
  assert.equal(waitingInstanceKey('tp-1', { ...q, options: [...q.options] }), key, 'stable for the same decision')
  for (const next of [{ ...q, askedAt: q.askedAt + 1 }, { ...q, title: '另一个问题' }, { ...q, why: '新原因' }, { ...q, options: q.options.slice(1) }]) {
    assert.notEqual(waitingInstanceKey('tp-1', next), key, 'a new decision has a new key, so it arrives expanded')
  }
  assert.notEqual(waitingInstanceKey('tp-2', q), key, 'per topic')
  for (const [topicId, waiting] of [['', q], [undefined, q], ['tp-1', null], ['tp-1', 'text']]) assert.equal(waitingInstanceKey(topicId, waiting), '')

  const store = memStore()
  assert.equal(isWaitingFolded(key, store), false, 'expanded until folded')
  assert.equal(writeWaitingFolded(key, true, store), true)
  assert.equal(isWaitingFolded(key, store), true)
  assert.deepEqual(JSON.parse(store.getItem(WAITING_FOLD_KEY)), [key])
  assert.equal(writeWaitingFolded(key, false, store), false)
  assert.equal(isWaitingFolded(key, store), false)
  assert.equal(writeWaitingFolded('', true, store), false, 'nothing to fold')
  for (let i = 0; i < 60; i++) writeWaitingFolded(`tp-${i}:x`, true, store)
  assert.equal(JSON.parse(store.getItem(WAITING_FOLD_KEY)).length, 50, 'bounded list')
  assert.equal(isWaitingFolded('tp-0:x', store), false, 'the oldest fold is forgotten first')
  assert.equal(isWaitingFolded('tp-59:x', store), true)
  assert.equal(isWaitingFolded(key, memStore({ [WAITING_FOLD_KEY]: '{"not":"a list"}' })), false, 'junk reads as nothing folded')
  // readable but not writable (quota): the fold sticks from memory and the stale stored list is not read again
  const quota = memStore({ [WAITING_FOLD_KEY]: '[]' })
  quota.setItem = () => { throw new Error('QuotaExceededError') }
  assert.equal(writeWaitingFolded(key, true, quota), true)
  assert.equal(isWaitingFolded(key, quota), true)
  assert.equal(writeWaitingFolded('tp-none:y', true, null), true, 'no storage at all')
  assert.equal(isWaitingFolded('tp-none:y', null), true)
})

test('schedule times: formatShanghaiTime keeps its default output; year "auto" (schedules page) adds the year across years', () => {
  assert.equal(typeof api.shanghaiYear, 'function')
  assert.equal(typeof scheduleView.formatScheduleTime, 'function')
  const now = beijing(2026, 12, 18, 12, 0)
  const thisYear = beijing(2026, 3, 9, 9, 0)
  const nextYear = beijing(2027, 3, 9, 9, 0)
  const newYear = Date.UTC(2026, 11, 31, 16, 0) // 2027-01-01 00:00 in Beijing, still 2026 in UTC
  assert.equal(api.shanghaiYear(newYear), 2027)
  assert.ok(Number.isNaN(api.shanghaiYear(Number.NaN)))
  i18n.writeLocale('zh', memStore())
  try {
    // opt-in: a four-digit year only when the time is not in the current Shanghai year
    assert.equal(api.formatShanghaiTime(nextYear, { nowMs: now, year: 'auto' }), '2027/03/09 09:00')
    assert.equal(api.formatShanghaiTime(newYear, { nowMs: now, year: 'auto' }), '2027/01/01 00:00')
    assert.equal(api.formatShanghaiTime(thisYear, { nowMs: now, year: 'auto' }), '03/09 09:00', 'the current year stays as it was')
    assert.equal(api.formatShanghaiTime(thisYear, { nowMs: now, year: 'always' }), '2026/03/09 09:00')
    assert.equal(api.formatShanghaiTime(nextYear, { nowMs: now, year: 'auto', includeSeconds: true }), '2027/03/09 09:00:00')
    assert.equal(api.formatShanghaiTime(nextYear, { nowMs: now, dateOnly: true }), '2027/03/09', 'dateOnly keeps its own format')
    // default unchanged for every other call site: recent times elsewhere (e.g. done cards from the last few days)
    // keep their "MM/DD HH:mm" form across New Year
    const jan3 = beijing(2027, 1, 3, 8, 0)
    assert.equal(api.formatShanghaiTime(beijing(2026, 12, 25, 10, 0), { nowMs: jan3 }), '12/25 10:00')
    assert.equal(api.formatShanghaiTime(nextYear, { nowMs: now }), '03/09 09:00')
    assert.equal(api.formatShanghaiTime(0, { nowMs: now }), '—')
    // the schedules page opts in
    assert.equal(scheduleView.formatScheduleTime(nextYear, { nowMs: now }), '2027/03/09 09:00')
    assert.equal(scheduleView.formatScheduleTime(beijing(2026, 12, 25, 10, 0), { nowMs: jan3 }), '2026/12/25 10:00')
    assert.equal(scheduleView.formatScheduleTime(thisYear, { nowMs: now }), '03/09 09:00')
    assert.equal(scheduleView.formatScheduleTime(nextYear, { nowMs: now, includeSeconds: true }), '2027/03/09 09:00:00')
    i18n.writeLocale('en', memStore())
    assert.equal(scheduleView.formatScheduleTime(nextYear, { nowMs: now }), '03/09/2027, 09:00')
    assert.equal(scheduleView.formatScheduleTime(thisYear, { nowMs: now }), '03/09, 09:00')
    assert.equal(api.formatShanghaiTime(nextYear, { nowMs: now }), '03/09, 09:00')
  } finally {
    i18n.writeLocale('zh', memStore())
  }
})

test('schedule statuses read as words in both languages; a once rule shows its time without ISO "T"', () => {
  const { formatScheduleRunAt, scheduleResultView, scheduleStatusLabel } = scheduleView
  assert.equal(typeof scheduleStatusLabel, 'function')
  assert.equal(typeof formatScheduleRunAt, 'function')
  const now = beijing(2026, 12, 18, 12, 0)
  // tone first (behaviour), words after
  const tones = Object.fromEntries(['triggered', 'quota-wait', 'queued', 'duplicate', 'error: x', 'disabled: y']
    .map(status => [status, scheduleResultView({ lastStatus: status, enabled: true }).tone]))
  assert.deepEqual(tones, { triggered: 'ok', 'quota-wait': 'warn', queued: 'warn', duplicate: 'ok', 'error: x': 'danger', 'disabled: y': 'danger' })
  i18n.writeLocale('zh', memStore())
  try {
    const expectZh = {
      '': '—',
      triggered: label(zh, 'schedule.statusTriggered'),
      'quota-wait': label(zh, 'schedule.quotaPendingAwaitingRetry'),
      queued: label(zh, 'schedule.queued'),
      duplicate: label(zh, 'schedule.duplicateWakeSkipped'),
      'error: ENOENT topic gone': label(zh, 'schedule.statusFailedWithReason', { detail: 'ENOENT topic gone' }),
      'disabled: 额度未恢复': label(zh, 'schedule.statusDisabledWithReason', { detail: '额度未恢复' }),
      'error:': label(zh, 'common.failed'),
      'disabled:': label(zh, 'schedule.disabledAutomatically'),
      constructor: 'constructor', __proto__: '__proto__', toString: 'toString', 'brand-new': 'brand-new',
    }
    for (const [status, text] of Object.entries(expectZh)) assert.equal(scheduleStatusLabel(status), text, status)
    assert.equal(scheduleStatusLabel('triggered'), '已触发')
    assert.equal(scheduleStatusLabel('error: ENOENT topic gone'), '失败：ENOENT topic gone')
    assert.equal(scheduleResultView({ lastStatus: 'triggered', enabled: true }).text, '已触发')
    assert.equal(formatScheduleRunAt('2027-03-09T09:00', { nowMs: now }), '2027/03/09 09:00')
    assert.equal(formatScheduleRunAt('2026-12-20T09:16', { nowMs: now }), '12/20 09:16')
    assert.equal(formatScheduleRunAt('2027-03-09T01:00Z', { nowMs: now }), '2027/03/09 09:00', 'Z is an absolute instant')
    assert.equal(formatScheduleRunAt('2026-13-45T25:99', { nowMs: now }), '2026-13-45 25:99', 'unparsable: still no "T"')
    assert.equal(formatScheduleRunAt('next Tuesday', { nowMs: now }), 'next Tuesday', 'only an ISO date-time "T" goes')
    assert.equal(formatScheduleRunAt('', { nowMs: now }), '—')
    i18n.writeLocale('en', memStore())
    assert.equal(scheduleStatusLabel('triggered'), 'Triggered')
    assert.equal(scheduleStatusLabel('error: ENOENT topic gone'), 'Failed: ENOENT topic gone')
    assert.equal(scheduleStatusLabel('disabled: quota'), 'Disabled: quota')
    assert.equal(formatScheduleRunAt('2027-03-09T09:00', { nowMs: now }), '03/09/2027, 09:00')
  } finally {
    i18n.writeLocale('zh', memStore())
  }
})

test('i18n: new keys in both languages, same placeholders, English without Han, none under topicLocator.*', () => {
  const KEYS = {
    'repo.diffWrapHint': [], 'repo.diffWrapLines': [],
    'schedule.statusDisabledWithReason': ['detail'], 'schedule.statusFailedWithReason': ['detail'], 'schedule.statusTriggered': [],
    'workbench.waitingCollapse': [], 'workbench.waitingCollapseHint': [], 'workbench.waitingExpand': [],
    'workbench.waitingExpandHint': [], 'workbench.waitingOptionsCount': ['count'],
  }
  for (const [key, vars] of Object.entries(KEYS)) {
    for (const [lang, dict] of [['zh', zh], ['en', en]]) {
      assert.equal(typeof dict[key], 'string', `${lang} ${key}`)
      assert.deepEqual([...dict[key].matchAll(/\{(\w+)\}/g)].map(m => m[1]), vars, `${lang} ${key} placeholders`)
    }
    assert.doesNotMatch(en[key], /\p{Script=Han}/u, key)
    assert.ok(!key.startsWith('topicLocator.'), key)
  }
})

test('wiring: decision card variants (fold is view-only), repo diff body + shared wrap toggle, once-rule time', () => {
  const wb = read('frontend/src/components/WorkbenchView.jsx')
  assert.match(wb, /import \{ isWaitingFolded, waitingInstanceKey, writeWaitingFolded \} from '\.\.\/lib\/waiting-card\.js'/)
  assert.match(wb, /const waitingKey = waitingInstanceKey\(activeTopic\?\.id, waiting\)/)
  const toggle = /const toggleWaitingFold = useCallback\(\(\) => \{([\s\S]*?)\}, \[waitingKey\]\)/.exec(wb)
  assert.ok(toggle, 'fold toggle')
  assert.doesNotMatch(toggle[1], /clear|rpc\(|waiting\s*=/i, 'folding never clears or edits the wait')
  assert.match(wb, /<div className="ic-waiting-card is-folded" data-testid="waiting-card" data-folded="1">/)
  assert.match(wb, /<div className="ic-waiting-card" data-testid="waiting-card" data-folded="0">\s*<div className="ic-between">/)
  assert.equal((wb.match(/data-testid="waiting-fold-toggle"/g) || []).length, 2, 'collapse / expand in both variants')
  assert.equal((wb.match(/onClick=\{\(\) => handleClearWaiting\(''\)\}/g) || []).length, 2, 'clear stays reachable when folded')

  const repo = read('frontend/src/components/RepoBrowser.jsx')
  assert.match(repo, /import DiffLines from '\.\/DiffLines\.jsx'/)
  assert.match(repo, /const \[diffWrap, setDiffWrap\] = useState\(\(\) => readDiffWrap\(\)\)/)
  assert.match(repo, /onClick=\{\(\) => setDiffWrap\(prev => writeDiffWrap\(!prev\)\)\}/)
  assert.match(repo, /<DiffLines hunk=\{f\.hunk\} wrap=\{diffWrap\} \/>/)
  assert.doesNotMatch(repo, /ic-diff-line/, 'the bare <pre> of raw lines is gone')
  assert.match(repo, /className="ic-diff-file-path" title=\{f\.path\}/, 'the file head stays')

  const sched = read('frontend/src/components/SchedulesView.jsx')
  assert.match(sched, /translate\('schedules\.once2', \{ runAtIso: formatScheduleRunAt\(s\.runAtIso\) \}\)/)
  for (const call of ['formatScheduleTime(s.nextRunAt)', 'formatScheduleTime(s.lastRunAt)', 'formatScheduleTime(r.at, { includeSeconds: true })']) {
    assert.ok(sched.includes(call), call)
  }
  assert.match(sched, /formatScheduleTime\(s\.retryAt\)/, 'retry time')
  assert.doesNotMatch(sched, /formatShanghaiTime\(/, 'every time on the schedules page opts into the cross-year year')
  assert.match(read('frontend/src/lib/api.js'), /year = 'never', nowMs = Date\.now\(\)/, 'the default output stays the upstream one')
})

test('CSS: one top-level block after the topic ownership pill block, before #81; tokens only', () => {
  const { start, end, body } = ownBlock()
  const pill = css.indexOf(' * Topic ownership pill in the chat header')
  assert.ok(pill > 0 && start > pill, 'after the topic ownership pill block')
  const k81 = css.lastIndexOf('/* ====', css.indexOf(' * #81 Mobile touch targets'))
  assert.ok(k81 > 0 && end <= k81, 'before the #81 block (#81 stays last)')
  const before = css.slice(0, start).replace(/\/\*[\s\S]*?\*\//g, '')
  assert.equal(before.split('{').length - before.split('}').length, 0, 'top level, not nested in an earlier @media')
  assert.ok(body.startsWith('/* ===='))
  assert.doesNotMatch(body, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'no colour literals, comments included')
  assert.doesNotMatch(body, /!important|@keyframes|transition\s*:\s*all|position:\s*fixed|\.ic-topic-row/)
  // font sizes are type tokens only (same rule as the topic-number C2 guard, whose slice reaches #81)
  for (const m of body.matchAll(/font-size:\s*([^;]+);/g)) assert.match(m[1], /^var\(--fs-(xs|sm|base)\)$/, m[0])
  // decision card
  assert.match(body, /\n\.ic-waiting-card\.is-folded \{[^}]*overflow: hidden;/)
  assert.match(body, /\n\.ic-waiting-fold-bar \{[^}]*container: ic-waiting-fold \/ inline-size;/)
  assert.match(body, /\n\.ic-waiting-fold-main \{[^}]*flex: 1 1 auto;[^}]*align-self: stretch;[^}]*cursor: pointer;/)
  assert.match(body, /@media \(max-width: 860px\) \{[^@]*?\.ic-waiting-fold-main \{\s*min-height: 40px;/)
  assert.match(body, /@container ic-waiting-fold \(max-width: 479px\) \{\s*\.ic-waiting-fold-count \{\s*display: none;/)
  // inline code: break-spaces only in bubble paragraphs and below every more specific rule; the existing rules stay
  assert.match(body, /\n:where\(\.ic-msg-bubble \.ic-md-p\) \.ic-md-inline-code:not\(\.is-short\) \{\s*white-space: break-spaces;\s*\}/)
  assert.doesNotMatch(body, /\n\.ic-md-inline-code\b|\n\.ic-msg-bubble \.ic-md-inline-code \{|box-decoration-break/)
  // the diff body itself comes from the shared DiffLines styles
  assert.doesNotMatch(body, /\.ic-diff-(body|rows?|ln|sign|code|meta)\b/)
  assert.match(body, /\n\.ic-repo-diff-tools \{[^}]*justify-content: flex-end;/)
})

// ---------------------------------------------------------------- real Chromium, isolated kernel

const binary = findChromium()
const DECISION_1 = '旧版星图里收藏的观测位置、历史记录和备注，要不要随新版离线地图一起迁移到手机和桌面两端？'
const DECISION_2 = '离线索引已重建完成，是否现在切换到新版地图？'
const OPTIONS_1 = ['先迁移观测位置，备注稍后', '全部迁移', '稍后决定', '取消迁移']
const CODE = {
  short: 'npm run build:web',
  cjkShort: '构建：npm',
  double: 'git  diff  --stat  HEAD~3  --  frontend/src/styles/app.css  src/core/orchestrator.mjs',
  path: '/srv/workbench/checkouts/example-org/example-project/frontend/src/components/TodoDetailDrawer.jsx',
  item: 'git  log  --oneline  --graph  -20  --  frontend/src/styles/app.css',
  cell: 'node --test test/ui-waiting-collapse-schedule-format-repo-diff.test.mjs',
}
const MD = [
  `先运行 \`${CODE.short}\`（或 \`${CODE.cjkShort}\`），再看 \`${CODE.double}\` 的输出，路径 \`${CODE.path}\` 也要核对。`,
  '',
  `- 列表里的 \`${CODE.item}\` 保持原样`,
  '',
  '| 命令 | 说明 |',
  '| --- | --- |',
  `| \`${CODE.cell}\` | 单跑 |`,
].join('\n')
const LONG_LINE = '超长的一行：' + 'StarAtlasOfflineIndexRebuildLogWithoutAnyBreakOpportunity '.repeat(8)

function makeRepo(dir) {
  mkdirSync(dir, { recursive: true })
  const git = (...args) => execFileSync('git', ['-c', 'user.email=dev@invalid', '-c', 'user.name=dev', '-c', 'commit.gpgsign=false', '-C', dir, ...args], { encoding: 'utf8' })
  git('init', '-q')
  const lines = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 行：观测记录 ${i + 1}`)
  writeFileSync(join(dir, 'notes.md'), lines.join('\n') + '\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'notes: first draft')
  lines.splice(104, 1, '- item added') // line 105: one deletion + one addition that starts with "-"
  lines.splice(110, 0, LONG_LINE) // a new line 111 too long for the pane
  writeFileSync(join(dir, 'notes.md'), lines.join('\n') + '\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'notes: list item and a long line')
}

async function seedWorkbench(root) {
  const repo = join(root, 'repo')
  makeRepo(repo)
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws') })
  try {
    await core.startupRecovery
    core.db.updateSettings({ onboardingCompleted: true })
    core.db.createProject({ id: 'atlas', name: '星图工坊', mode: 'repo', repoPath: repo, autoDispatch: false })
    core.db.createTopic({ id: 'tp-dec', projectId: 'atlas', title: '星图收藏迁移', autopilot: false })
    core.db.appendTopicMessage('tp-dec', { role: 'user', content: '帮我把收藏的星图迁移到新版离线地图。' })
    core.db.appendTopicMessage('tp-dec', { role: 'assistant', content: MD })
    await core.orchestrator.askUser({
      topicId: 'tp-dec', title: DECISION_1, why: '旧版索引与新版格式不兼容，迁移后不能回退。',
      options: [{ label: OPTIONS_1[0], recommended: true }, ...OPTIONS_1.slice(1)],
    })
    core.db.updateTopic('tp-dec', { queuePaused: true })
  } finally {
    core.dispose()
  }
}

/** Page-side: the decision card as plain numbers. */
function probeWaiting() {
  const card = document.querySelector('[data-testid="waiting-card"]')
  if (!card) return null
  const box = el => el?.getBoundingClientRect()
  const toggle = card.querySelector('[data-testid="waiting-fold-toggle"]')
  const main = card.querySelector('[data-testid="waiting-fold-main"]')
  const count = card.querySelector('[data-testid="waiting-fold-count"]')
  const bar = card.querySelector('.ic-waiting-fold-bar')
  const buttons = [...card.querySelectorAll('button')].filter(b => b.offsetParent)
  const reachable = buttons.every(b => {
    const r = box(b)
    return b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
  })
  return {
    folded: card.dataset.folded,
    height: Math.round(box(card).height),
    overflowX: card.scrollWidth - card.clientWidth,
    docOverflow: document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth,
    expanded: toggle?.getAttribute('aria-expanded'),
    options: card.querySelectorAll('.ic-waiting-option').length,
    title: (card.querySelector('.ic-waiting-fold-title') || card.querySelector('strong'))?.textContent || '',
    mainHeight: main ? Math.round(box(main).height) : 0,
    barWidth: bar ? Math.round(bar.clientWidth) : 0,
    countShown: Boolean(count && count.offsetWidth > 0),
    countText: count?.textContent || '',
    minButtonHeight: Math.min(...buttons.map(b => Math.round(box(b).height))),
    reachable,
  }
}

/** Page-side: inline code of the seeded assistant message, across bubble widths 140-520px. */
function probeBubble(code) {
  const bubble = [...document.querySelectorAll('.ic-msg.assistant .ic-msg-bubble')].find(b => b.querySelector('.ic-md-inline-code'))
  if (!bubble) return null
  const all = [...bubble.querySelectorAll('.ic-md-inline-code')]
  const pick = text => all.find(c => c.textContent === text)
  const el = Object.fromEntries(Object.entries(code).map(([k, v]) => [k, pick(v)]))
  if (Object.values(el).some(e => !e)) return { missing: Object.keys(el).filter(k => !el[k]) }
  const ws = Object.fromEntries(Object.entries(el).map(([k, e]) => [k, getComputedStyle(e).whiteSpace]))
  const saved = [bubble.style.width, bubble.style.maxWidth]
  bubble.style.maxWidth = 'none'
  let overWidths = 0, worst = -1e9, shortLines = 0
  for (let w = 140; w <= 520; w++) {
    bubble.style.width = w + 'px'
    const right = bubble.getBoundingClientRect().right
    const ends = [el.double, el.path].map(e => Math.max(...[...e.getClientRects()].map(r => r.right)) - right)
    if (ends.some(d => d > 0.5)) overWidths++
    worst = Math.max(worst, ...ends)
    shortLines = Math.max(shortLines, el.short.getClientRects().length, el.cjkShort.getClientRects().length)
  }
  ;[bubble.style.width, bubble.style.maxWidth] = saved
  return {
    ws, overWidths, worstPx: Math.round(worst * 100) / 100, shortLines,
    shortClass: [el.short.className, el.cjkShort.className, el.double.className],
  }
}

/** Page-side: the repo browser's commit diff. */
function probeRepoDiff() {
  const viewer = document.querySelector('.ic-repo-viewer')
  const body = viewer?.querySelector('[data-testid="diff-body"]')
  if (!body) return null
  const rowsBox = body.querySelector('.ic-diff-rows')
  const rows = [...body.querySelectorAll('.ic-diff-row')].map(r => {
    const [oldNo, newNo] = [...r.querySelectorAll('.ic-diff-ln')].map(s => s.textContent)
    return { kind: r.className.replace('ic-diff-row', '').trim(), oldNo, newNo, sign: r.querySelector('.ic-diff-sign')?.textContent, code: r.querySelector('.ic-diff-code')?.textContent }
  })
  const long = [...body.querySelectorAll('.ic-diff-row.add .ic-diff-code')].find(c => c.textContent.startsWith('超长的一行'))
  const wrap = document.querySelector('[data-testid="repo-diff-wrap"]')
  return {
    files: viewer.querySelectorAll('.ic-diff-file').length,
    bodies: viewer.querySelectorAll('[data-testid="diff-body"]').length,
    rawLines: viewer.querySelectorAll('.ic-diff-line').length,
    header: Boolean(body.querySelector('details[data-testid="diff-git-header"]:not([open])')),
    lnCh: body.style.getPropertyValue('--ic-diff-ln-ch'),
    dataWrap: body.dataset.wrap,
    pressed: wrap?.getAttribute('aria-pressed'),
    stored: localStorage.getItem('infinite-code:diff-wrap'),
    rows,
    longLines: long ? Math.round(long.getBoundingClientRect().height / (parseFloat(getComputedStyle(long).lineHeight) || 18)) : 0,
    rowsScroll: rowsBox.scrollWidth - rowsBox.clientWidth,
    viewerOverflow: viewer.scrollWidth - viewer.clientWidth,
    docOverflow: document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth,
  }
}

renderTest('真实页面：待决策卡折叠/展开/刷新保持/新决策自动展开且不解除等待；气泡行内代码行尾空格不越界；仓库浏览器 diff 行号与共用换行开关', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 140000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-waiting-fold-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    await seedWorkbench(root)
    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    // record every RPC the page makes: folding must never call clear-topic-waiting
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
      const orig = window.fetch.bind(window)
      window.__rpcLog = []
      window.fetch = (...args) => {
        const m = /\\/api\\/rpc\\/([\\w-]+)/.exec(String(args[0]?.url || args[0] || ''))
        if (m) window.__rpcLog.push(m[1])
        return orig(...args)
      }
      window.addEventListener('error', e => { (window.__pageErrors ||= []).push(String(e.message)) })
    })()` })
    const probe = () => evaluate('(' + probeWaiting + ')()')
    const card = async folded => {
      await waitFor(() => evaluate(`document.querySelector('[data-testid="waiting-card"]')?.dataset.folded === '${folded}'`), `waiting card folded=${folded}`)
      return probe()
    }
    const clickAt = async (selector, part = '') => {
      const r = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)})${part}; if (!e) return null
        const b = e.getBoundingClientRect(); return { x: b.left + Math.min(b.width / 2, 40), y: b.top + b.height / 2 } })()`)
      assert.ok(r, `click target ${selector}`)
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 })
      }
    }
    const noClear = async at => assert.ok(!(await evaluate('window.__rpcLog')).includes('clear-topic-waiting'), `no clear-topic-waiting (${at})`)

    // ---- decision card fold on a desktop split view
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await send('Page.navigate', { url: `${kernel.base}/?topic=tp-dec&theme=light` })
    const open1 = await card('0')
    assert.equal(open1.expanded, 'true', JSON.stringify(open1))
    assert.equal(open1.options, OPTIONS_1.length, 'a decision arrives expanded with its options')
    await clickAt('[data-testid="waiting-fold-toggle"]')
    const fold1 = await card('1')
    const where1 = JSON.stringify(fold1)
    assert.equal(fold1.options, 0, where1)
    assert.ok(fold1.height <= 44 && fold1.height < open1.height - 40, 'one compact bar: ' + where1)
    assert.ok(fold1.overflowX <= 0 && fold1.docOverflow <= 0 && fold1.reachable, where1)
    assert.equal(fold1.expanded, 'false', where1)
    assert.equal(fold1.countShown, fold1.barWidth >= 480, 'the option count shows only when the bar has room: ' + where1)
    // the count is a container query on the bar: give the card room and it appears
    const wide = await evaluate(`(() => {
      const card = document.querySelector('[data-testid="waiting-card"]'), count = card.querySelector('[data-testid="waiting-fold-count"]')
      const saved = [card.style.width, card.style.maxWidth]
      card.style.maxWidth = 'none'
      card.style.width = '720px'
      const out = { bar: card.querySelector('.ic-waiting-fold-bar').clientWidth, shown: count.offsetWidth > 0, text: count.textContent, height: Math.round(card.getBoundingClientRect().height) }
      ;[card.style.width, card.style.maxWidth] = saved
      return out
    })()`)
    assert.ok(wide.bar >= 480 && wide.shown && wide.height <= 44, 'a roomy bar shows the option count: ' + JSON.stringify(wide))
    assert.equal(wide.text, label(zh, 'workbench.waitingOptionsCount', { count: OPTIONS_1.length }))
    assert.equal(fold1.title, DECISION_1, 'the bar keeps the full title (ellipsis is CSS only)')
    assert.match(await evaluate(`sessionStorage.getItem('infinite-code:waiting-folded') || ''`), /"tp-dec:[0-9a-z]+"/)
    await noClear('fold')
    // a reload keeps it folded (same tab)
    await send('Page.reload', {})
    await card('1')
    // the whole bar body expands it, not just the chevron
    await clickAt('[data-testid="waiting-fold-main"]', `.querySelector('.ic-waiting-fold-title')`)
    const open2 = await card('0')
    assert.equal(open2.options, OPTIONS_1.length, JSON.stringify(open2))
    await clickAt('[data-testid="waiting-fold-toggle"]')
    await card('1')
    await noClear('expand / fold again')
    const live = openCoreDb({ dataDir: kernel.dataDir })
    try {
      const w = live.getTopic('tp-dec').waiting
      assert.ok(w && w.title === DECISION_1 && !w.answeredAt, 'the wait itself is untouched: ' + JSON.stringify(w))
    } finally {
      live.close()
    }

    // ---- inline code in the seeded assistant bubble (same page)
    const bubble = await evaluate('(' + probeBubble + ')(' + JSON.stringify(CODE) + ')')
    const whereB = JSON.stringify(bubble)
    assert.ok(bubble && !bubble.missing, whereB)
    assert.deepEqual(bubble.shortClass.map(c => /\bis-short\b/.test(c)), [true, true, false], whereB)
    assert.equal(bubble.shortLines, 1, 'short spans (CJK counted double) never break: ' + whereB)
    assert.equal(bubble.overWidths, 0, 'no cloned fragment of long code paints past the bubble: ' + whereB)
    assert.deepEqual(bubble.ws, {
      short: 'nowrap', cjkShort: 'nowrap', double: 'break-spaces', path: 'break-spaces', item: 'normal', cell: 'nowrap',
    }, 'only long code in bubble paragraphs changes; list items and table cells keep theirs: ' + whereB)

    // ---- RepoBrowser commit diff: line numbers, separate sign column, shared wrap toggle
    await evaluate(`[...document.querySelectorAll('button.ic-tab-btn')].find(b => b.textContent.includes(${JSON.stringify(label(zh, 'workbench.repositoryReadOnly'))})).click()`)
    await waitFor(() => evaluate(`!![...document.querySelectorAll('button.ic-tab-btn')].find(b => b.textContent.startsWith(${JSON.stringify(label(zh, 'repo.history'))}))`), 'repo tabs')
    await evaluate(`[...document.querySelectorAll('button.ic-tab-btn')].find(b => b.textContent.startsWith(${JSON.stringify(label(zh, 'repo.history'))})).click()`)
    await waitFor(() => evaluate(`document.querySelectorAll('.ic-repo-tree .ic-nav-item').length === 2`), 'two commits')
    await evaluate(`document.querySelector('.ic-repo-tree .ic-nav-item').click()`)
    await waitFor(() => evaluate(`!!document.querySelector('.ic-repo-viewer [data-testid="diff-body"]')`), 'commit diff')
    const d1 = await evaluate('(' + probeRepoDiff + ')()')
    const whereD = JSON.stringify({ ...d1, rows: d1.rows.length })
    assert.equal(d1.files, 1, whereD)
    assert.equal(d1.bodies, 1, whereD)
    assert.equal(d1.rawLines, 0, 'no raw "+-" lines any more: ' + whereD)
    assert.ok(d1.header, 'git header folded: ' + whereD)
    assert.equal(d1.lnCh, '3', 'line-number column sized for 3 digits: ' + whereD)
    const added = d1.rows.find(r => r.code === '- item added')
    const removed = d1.rows.find(r => r.code === '第 105 行：观测记录 105')
    assert.deepEqual(added && [added.kind, added.sign, added.oldNo, added.newNo], ['add', '+', '', '105'], JSON.stringify(d1.rows))
    assert.deepEqual(removed && [removed.kind, removed.sign, removed.oldNo, removed.newNo], ['del', '-', '105', ''], JSON.stringify(d1.rows))
    assert.ok(d1.rows.some(r => r.kind === 'ctx' && r.oldNo === '104' && r.newNo === '104'), 'context rows carry both numbers')
    assert.deepEqual([d1.pressed, d1.dataWrap], ['true', '1'], 'wrap is on by default: ' + whereD)
    assert.ok(d1.longLines > 1 && d1.rowsScroll <= 0 && d1.viewerOverflow <= 0 && d1.docOverflow <= 0, 'long lines wrap: ' + whereD)
    await evaluate(`document.querySelector('[data-testid="repo-diff-wrap"]').click()`)
    await waitFor(() => evaluate(`document.querySelector('.ic-repo-viewer [data-testid="diff-body"]').dataset.wrap === '0'`), 'wrap off')
    const d2 = await evaluate('(' + probeRepoDiff + ')()')
    const whereD2 = JSON.stringify({ ...d2, rows: d2.rows.length })
    assert.deepEqual([d2.pressed, d2.stored], ['false', '0'], 'the preference is the one the task drawer reads: ' + whereD2)
    assert.ok(d2.longLines === 1 && d2.rowsScroll > 0, 'wrap off scrolls inside the diff: ' + whereD2)
    assert.ok(d2.viewerOverflow <= 0 && d2.docOverflow <= 0, 'never the page: ' + whereD2)
    await evaluate(`document.querySelector('[data-testid="repo-diff-wrap"]').click()`)
    await waitFor(() => evaluate(`localStorage.getItem('infinite-code:diff-wrap') === '1'`), 'wrap back on')

    // ---- a new decision arrives expanded even though the previous one is folded in this tab
    const live2 = openCoreDb({ dataDir: kernel.dataDir })
    try {
      live2.updateTopic('tp-dec', { waiting: {
        title: DECISION_2, why: '重建日志无报错。', recommendation: '',
        options: [{ id: 'now', label: '现在切换' }, { id: 'later', label: '明天再说' }],
        askedAt: Date.now(), answeredAt: 0, answeredOptionId: '', answeredText: '',
      } })
    } finally {
      live2.close()
    }
    await send('Page.navigate', { url: `${kernel.base}/?topic=tp-dec&theme=dark` })
    await waitFor(() => evaluate(`(document.querySelector('[data-testid="waiting-card"] strong')?.textContent || '').includes(${JSON.stringify(DECISION_2)})`), 'new decision')
    const open3 = await card('0')
    assert.equal(open3.options, 2, JSON.stringify(open3))

    // ---- phone: the folded bar keeps the 40px tap floor and never spills sideways
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await send('Page.reload', {})
    await card('0')
    await clickAt('[data-testid="waiting-fold-toggle"]')
    const phone = await card('1')
    const whereP = JSON.stringify(phone)
    assert.ok(phone.height >= 40 && phone.height <= 52, 'one bar on a phone too: ' + whereP)
    assert.ok(phone.mainHeight >= 40 && phone.minButtonHeight >= 40 && phone.reachable, '40px tap targets: ' + whereP)
    assert.ok(phone.overflowX <= 0 && phone.docOverflow <= 0, whereP)
    assert.equal(phone.countShown, false, 'no room for the count on a phone: ' + whereP)
    await noClear('phone')
    assert.deepEqual(await evaluate('window.__pageErrors || []'), [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})

function seedSchedules(dataDir, Y, recent) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: '星图工坊', autoDispatch: false })
    db.createTopic({ id: 'tp-a', projectId: 'atlas', title: '周报', autopilot: false })
    const base = { target: 'topic', topicId: 'tp-a', projectId: 'atlas', enabled: true }
    db.saveSchedule({ ...base, id: 's-once', frequency: 'once', runAtIso: `${Y + 1}-03-09T09:00`, nextRunAt: beijing(Y + 1, 3, 9, 9, 0) })
    db.saveSchedule({ ...base, id: 's-trig', frequency: 'weekly', weekday: 1, hour: 9, minute: 30, lastStatus: 'triggered', lastRunAt: recent })
    db.saveSchedule({ ...base, id: 's-err', frequency: 'daily', hour: 8, minute: 30, lastStatus: 'error: ENOENT topic gone', lastRunAt: beijing(Y - 1, 11, 20, 8, 30) })
    db.saveSchedule({ ...base, id: 's-dis', frequency: 'daily', hour: 7, minute: 0, enabled: false, lastStatus: 'disabled: quota' })
    db.saveSchedule({ ...base, id: 's-quota', frequency: 'hourly', minute: 15, lastStatus: 'quota-wait', lastRunAt: recent })
  } finally {
    db.close()
  }
}

renderTest('真实页面：调度页跨年时间补四位年份（当年不变）、单次规则不露 ISO T、状态枚举走中英文', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 90000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-sched-format-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  const Y = yearOf(Date.now())
  const recent = Date.now() - 60_000
  try {
    seedSchedules(join(root, 'data'), Y, recent)
    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    for (const [lang, dict, width, height] of [['zh', zh, 1024, 768], ['en', en, 1440, 900]]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
      await send('Page.navigate', { url: `${kernel.base}/?theme=light` })
      await waitFor(() => evaluate('document.readyState === "complete"'), 'loaded')
      await evaluate(`localStorage.setItem('infinite-code:locale', '${lang}')`)
      await send('Page.reload', {})
      const nav = label(dict, 'nav.schedules')
      await waitFor(() => evaluate(`!!document.querySelector('.ic-shell[data-ic-ready="true"] button[aria-label="${nav}"]')`), 'shell ' + lang)
      await evaluate(`document.querySelector('button[aria-label="${nav}"]').click()`)
      await waitFor(() => evaluate(`document.querySelectorAll('tr[data-testid^="schedule-row-"]').length === 5`), 'schedule rows ' + lang)
      const rows = await evaluate(`Object.fromEntries([...document.querySelectorAll('tr[data-testid^="schedule-row-"]')].map(tr => {
        const cell = n => tr.querySelector('td:nth-child(' + n + ')')
        const fit = el => !el || el.scrollWidth <= el.clientWidth
        const next = cell(3).querySelector(':scope > div'), last = cell(4).querySelector('.ic-mono'), freq = cell(2).querySelector('.ic-hint.ic-mono')
        const result = tr.querySelector('.ic-sched-result')
        return [tr.dataset.testid.replace('schedule-row-', ''), {
          freq: freq.textContent, next: next.textContent, last: last.textContent,
          fits: fit(next) && fit(last), result: result.textContent, tone: (result.className.match(/tone-(\\w+)/) || [])[1],
        }]
      }))`)
      const where = `${lang} ${JSON.stringify(rows)}`
      // behaviour first: tones, then the words
      assert.deepEqual(Object.fromEntries(Object.entries(rows).map(([id, r]) => [id, r.tone])),
        { 's-once': 'muted', 's-trig': 'ok', 's-err': 'danger', 's-dis': 'danger', 's-quota': 'warn' }, where)
      for (const r of Object.values(rows)) {
        assert.doesNotMatch(r.freq + r.next + r.last, /\dT\d/, 'no ISO "T": ' + where)
        assert.ok(r.fits, 'times fit their columns: ' + where)
        assert.doesNotMatch(r.result, /^(triggered|quota-wait|error:|disabled:)/, 'no raw status enum: ' + where)
      }
      const fmt = (ms, withYear) => new Intl.DateTimeFormat(lang === 'en' ? 'en' : 'zh-CN', {
        timeZone: 'Asia/Shanghai', ...(withYear ? { year: 'numeric' } : {}), month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).format(new Date(ms))
      const once = beijing(Y + 1, 3, 9, 9, 0)
      assert.equal(rows['s-once'].next, fmt(once, true), 'next year carries the year: ' + where)
      assert.equal(rows['s-once'].freq, label(dict, 'schedules.once2', { runAtIso: fmt(once, true) }), where)
      assert.equal(rows['s-err'].last, fmt(beijing(Y - 1, 11, 20, 8, 30), true), 'last year carries the year: ' + where)
      assert.equal(rows['s-trig'].last, fmt(recent, yearOf(recent) !== Y), 'the current year stays without it: ' + where)
      assert.equal(rows['s-trig'].result, label(dict, 'schedule.statusTriggered'), where)
      assert.equal(rows['s-err'].result, label(dict, 'schedule.statusFailedWithReason', { detail: 'ENOENT topic gone' }), where)
      assert.equal(rows['s-dis'].result, label(dict, 'schedule.statusDisabledWithReason', { detail: 'quota' }), where)
      assert.equal(rows['s-quota'].result, label(dict, 'schedule.quotaPendingAwaitingRetry'), where)
    }
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})
