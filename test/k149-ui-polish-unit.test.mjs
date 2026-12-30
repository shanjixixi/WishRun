// @tier unit @area todos topics cards board shell knowledge
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boardLaneCounts, computeProgressRingSegments } from '../frontend/src/lib/board-view.js'
import {
  ACHIEVEMENT_LOCK_KEY,
  ACHIEVEMENT_STORAGE_KEY,
  cardCompletionDay,
  createGlobalCompletionObserver,
  crossedMilestones,
  isAchievementMilestone,
  localDayKey,
  recordDailyCompletions,
  recordDailyCompletionsAtomic,
  selectAchievementCopy,
} from '../frontend/src/lib/achievements.js'
import { maxRevealRadius, runThemeTransition } from '../frontend/src/lib/theme-transition.js'
import { WELCOME_STORAGE_KEY, shouldPlayWelcome } from '../frontend/src/lib/welcome-gate.js'
import { buildPaletteCommands, filterPaletteCommands } from '../frontend/src/lib/command-palette.js'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import { effectiveTokens, parseTokens, toRgb } from './helpers/k49-palette-contrast.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(ROOT, rel), 'utf8')

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
    map,
  }
}

test('#149 ProgressRing: proportional unfinished-lane segments, empty/all-done states, single-lane solid fill, and paginated done counts', () => {
  const empty = computeProgressRingSegments({ counts: { todo: 0, active: 0, review: 0, done: 0, total: 0 } })
  assert.equal(empty.total, 0)
  assert.equal(empty.state, 'empty')
  assert.ok(empty.segments.every(s => s.count === 0 && s.length === 0))

  const allDone = computeProgressRingSegments({ counts: { todo: 0, active: 0, review: 0, done: 5, total: 5 } })
  assert.equal(allDone.total, 0, '#171 excludes done from ring denominator')
  assert.equal(allDone.done, 5)
  assert.equal(allDone.state, 'all-done')
  assert.equal(allDone.segments.some(s => s.id === 'done'), false)
  assert.ok(allDone.segments.every(s => s.count === 0 && s.length === 0))

  const singleActive = computeProgressRingSegments({ counts: { todo: 0, active: 3, review: 0, done: 20, total: 23 } })
  const activeSeg = singleActive.segments.find(s => s.id === 'active')
  assert.equal(activeSeg.pct, 100)
  assert.equal(activeSeg.length, 100, 'single non-zero unfinished lane fills full 100% without optical gap')

  const mixed = computeProgressRingSegments({ counts: { todo: 2, active: 1, review: 1, done: 6, total: 10 } })
  assert.equal(mixed.total, 4)
  assert.equal(mixed.done, 6)
  assert.deepEqual(
    mixed.segments.map(s => [s.id, s.count, s.pct]),
    [['active', 1, 25], ['review', 1, 25], ['todo', 2, 50]],
  )
  assert.equal(mixed.segments[0].start, 0)
  assert.equal(mixed.segments[1].start, 25)
  assert.equal(mixed.segments[2].start, 50)
  assert.ok(mixed.segments.every(s => s.length > 0 && s.length < s.rawPct), 'multi-lane ring inserts subtle optical gaps')

  const todos = [
    { id: 't1', phase: 'todo' },
    { id: 't2', phase: 'queued' },
    { id: 't3', phase: 'confirm' },
    { id: 'a1', phase: 'building' },
    { id: 'a2', phase: 'reviewing' },
    { id: 'r1', phase: 'review' },
    { id: 'r2', phase: 'failed' },
    { id: 'd1', phase: 'done' },
  ]
  const paged = boardLaneCounts({ todos, progress: { done: 25, total: 32 }, filtered: false })
  assert.deepEqual(paged, { todo: 3, active: 2, review: 2, done: 25, total: 32 })
  const filtered = boardLaneCounts({ todos, progress: { done: 25, total: 32 }, filtered: true })
  assert.deepEqual(filtered, { todo: 3, active: 2, review: 2, done: 1, total: 8 })
})

test('#149 Achievements: milestones, batch jumps, reload dedup, local day reset, zh/en copy, Web Locks & lease-lock serialization', async () => {
  assert.equal(isAchievementMilestone(0), false)
  assert.equal(isAchievementMilestone(1), true)
  assert.equal(isAchievementMilestone(2), false)
  assert.equal(isAchievementMilestone(10), true)
  assert.equal(isAchievementMilestone(50), false)
  assert.equal(isAchievementMilestone(100), true)
  assert.equal(isAchievementMilestone(200), true)
  assert.equal(isAchievementMilestone(300), true)
  assert.deepEqual(crossedMilestones(0, 1), [1])
  assert.deepEqual(crossedMilestones(0, 3), [1])
  assert.deepEqual(crossedMilestones(8, 12), [10])
  assert.deepEqual(crossedMilestones(99, 102), [100])
  assert.deepEqual(crossedMilestones(195, 305), [200, 300])

  const store = memoryStorage()
  const day1 = new Date(2026, 11, 16, 10, 0, 0).getTime()
  const day2 = new Date(2026, 11, 17, 9, 0, 0).getTime()

  const r1 = recordDailyCompletions([{ id: 'c1', title: '首张任务', updatedAt: 100 }], { storage: store, now: day1 })
  assert.equal(r1.count, 1)
  assert.equal(r1.milestone, 1)
  assert.equal(r1.tier, 'first')

  const dup = recordDailyCompletions([{ id: 'c1', title: '首张任务', updatedAt: 100 }], { storage: store, now: day1 })
  assert.equal(dup.added, 0)
  assert.equal(dup.count, 1)
  assert.equal(dup.milestone, null)

  const batchMid = Array.from({ length: 8 }, (_, i) => ({ id: `c${i + 2}`, title: `任务 ${i + 2}`, updatedAt: 200 + i }))
  const rMid = recordDailyCompletions(batchMid, { storage: store, now: day1 })
  assert.equal(rMid.count, 9)
  assert.equal(rMid.milestone, null)

  const r10 = recordDailyCompletions([{ id: 'c10', title: '第十张', updatedAt: 300 }], { storage: store, now: day1 })
  assert.equal(r10.count, 10)
  assert.equal(r10.milestone, 10)
  assert.equal(r10.tier, 'ten')

  const seed99 = JSON.parse(store.getItem(ACHIEVEMENT_STORAGE_KEY))
  seed99.count = 99
  store.setItem(ACHIEVEMENT_STORAGE_KEY, JSON.stringify(seed99))
  const r100 = recordDailyCompletions([{ id: 'c100', title: '百卡达成', updatedAt: 400 }], { storage: store, now: day1 })
  assert.equal(r100.count, 100)
  assert.equal(r100.milestone, 100)
  assert.equal(r100.tier, 'century')

  assert.notEqual(localDayKey(day1), localDayKey(day2))
  const rNextDay = recordDailyCompletions([{ id: 'n1', title: '新一天首张', updatedAt: 500 }], { storage: store, now: day2 })
  assert.equal(rNextDay.count, 1)
  assert.equal(rNextDay.milestone, 1)

  // Cross-midnight reconnect attribution: a card completed at 23:59:50 on day1 synced at 00:00:05 on day2
  // belongs strictly to day1 (never pollutes day2 or misfires day2's "first win" celebration).
  const beforeMidnight = new Date(2026, 11, 16, 23, 59, 50).getTime()
  const afterMidnight = new Date(2026, 11, 17, 0, 0, 5).getTime()
  const firstOnDay2 = new Date(2026, 11, 17, 0, 1, 10).getTime()
  assert.equal(cardCompletionDay({ id: 'mid-1', laneEnteredAt: beforeMidnight }, afterMidnight), localDayKey(beforeMidnight))
  const midStore = memoryStorage()
  const lateSync = recordDailyCompletions(
    [{ id: 'mid-1', title: '午夜前完成卡', laneEnteredAt: beforeMidnight, updatedAt: beforeMidnight }],
    { storage: midStore, now: afterMidnight },
  )
  assert.equal(lateSync.added, 0, 'yesterday completion must not count into today after midnight reconnect')
  assert.equal(lateSync.count, 0)
  assert.equal(lateSync.milestone, null)
  const mixedSync = recordDailyCompletions([
    { id: 'mid-1', title: '午夜前完成卡', laneEnteredAt: beforeMidnight, updatedAt: beforeMidnight },
    { id: 'mid-2', title: '次日首张真实完成', laneEnteredAt: firstOnDay2, updatedAt: firstOnDay2 },
  ], { storage: midStore, now: firstOnDay2 })
  assert.equal(mixedSync.added, 1)
  assert.equal(mixedSync.count, 1)
  assert.equal(mixedSync.milestone, 1)
  assert.equal(mixedSync.card.id, 'mid-2')

  // Atomic Web Locks serialization + lease-lock fallback serialization (locks: null)
  const webLockStore = memoryStorage()
  let lockChain = Promise.resolve()
  const mockLocks = {
    request(_name, _opts, cb) {
      const run = lockChain.then(() => cb())
      lockChain = run.catch(() => {})
      return run
    },
  }
  const [a1, a2] = await Promise.all([
    recordDailyCompletionsAtomic([{ id: 'same-1', title: '并发同卡', updatedAt: 1 }], { storage: webLockStore, locks: mockLocks, now: day1 }),
    recordDailyCompletionsAtomic([{ id: 'same-1', title: '并发同卡', updatedAt: 1 }], { storage: webLockStore, locks: mockLocks, now: day1 }),
  ])
  assert.equal([a1.milestone, a2.milestone].filter(Boolean).length, 1, 'same completion key claims milestone once under Web Locks')
  assert.equal(JSON.parse(webLockStore.getItem(ACHIEVEMENT_STORAGE_KEY)).count, 1)

  const fallbackStore = memoryStorage()
  const [f1, f2] = await Promise.all([
    recordDailyCompletionsAtomic([{ id: 'fb-1', title: '降级锁卡 A', updatedAt: 10 }], { storage: fallbackStore, locks: null, now: day1 }),
    recordDailyCompletionsAtomic([{ id: 'fb-2', title: '降级锁卡 B', updatedAt: 11 }], { storage: fallbackStore, locks: null, now: day1 }),
  ])
  assert.equal([f1.milestone, f2.milestone].filter(Boolean).length, 1)
  assert.equal(JSON.parse(fallbackStore.getItem(ACHIEVEMENT_STORAGE_KEY)).count, 2, 'lease-lock fallback keeps both distinct counts')

  // Lease-lock timeout marks bestEffort and preserves existing peer keys via monotonic merge
  const busyStore = memoryStorage()
  busyStore.setItem(ACHIEVEMENT_LOCK_KEY, JSON.stringify({ owner: 'peer-held', expiresAt: Date.now() + 60000 }))
  recordDailyCompletions([{ id: 'peer-1', title: '他页已完成', updatedAt: 50 }], { storage: busyStore, now: day1 })
  const timeoutRes = await recordDailyCompletionsAtomic([{ id: 'local-2', title: '超时合并卡', updatedAt: 51 }], { storage: busyStore, locks: null, now: day1 })
  assert.equal(timeoutRes.bestEffort, true)
  const mergedRec = JSON.parse(busyStore.getItem(ACHIEVEMENT_STORAGE_KEY))
  assert.equal(mergedRec.count, 2)
  assert.ok(mergedRec.seenKeys.includes('done:peer-1:50') && mergedRec.seenKeys.includes('done:local-2:51'))

  // View-independent global completion observer (decoupled from boardScope / pagination)
  const obs = createGlobalCompletionObserver()
  obs.seedBaseline([
    { id: 'hist-1', phase: 'done', laneEnteredAt: 1000, updatedAt: 1000 },
    { id: 'hist-2', phase: 'done', laneEnteredAt: 2000, updatedAt: 2000 },
  ], { hasMore: true })
  assert.deepEqual(obs.reconcileGlobalDone([
    { id: 'hist-1', phase: 'done', laneEnteredAt: 1000, updatedAt: 1000 },
    { id: 'ancient-0', phase: 'done', laneEnteredAt: 500, updatedAt: 500 },
  ]), [], 'historical & pre-baseline done cards never trigger')
  const live1 = obs.observeLiveEvent({
    type: 'core.todo.completed',
    data: { todo: { id: 'projA-1', title: '跨项目卡 A', phase: 'done', laneEnteredAt: 3000, updatedAt: 3000 } },
  })
  assert.equal(live1.length, 1)
  assert.equal(obs.observeLiveEvent({
    type: 'core.todo.completed',
    data: { todo: { id: 'projA-1', title: '跨项目卡 A', phase: 'done', laneEnteredAt: 3000, updatedAt: 3000 } },
  }).length, 0, 'duplicate live event deduped')
  assert.equal(obs.reconcileGlobalDone([
    { id: 'projA-1', title: '跨项目卡 A', phase: 'done', laneEnteredAt: 3000, updatedAt: 3000 },
    { id: 'projB-2', title: '补齐卡 B', phase: 'done', laneEnteredAt: 4000, updatedAt: 4000 },
  ]).map(c => c.id).join(','), 'projB-2', 'reconcile catches unseen done card without duplicating SSE-seen card')
  assert.equal(obs.observeLiveEvent({
    type: 'core.todo.merged',
    data: { todo: { id: 'projC-3', title: '合入卡 C', phase: 'done', laneEnteredAt: 5000, updatedAt: 5000 } },
  }).length, 1, 'core.todo.merged also triggers live observation')

  // Bilingual zh/en copy for all tiers
  for (const m of [1, 10, 100]) {
    const zhCopy = selectAchievementCopy(m, { day: '2026-12-16', cardTitle: 'Demo' })
    assert.ok(zhCopy.badge && zhCopy.title && zhCopy.quote && zhCopy.cardMeta)
  }
  const localeStore = memoryStorage()
  writeLocale('en', localeStore)
  try {
    for (const m of [1, 10, 200]) {
      const enCopy = selectAchievementCopy(m, { day: '2026-12-16', cardTitle: 'Demo' })
      assert.ok(enCopy.badge && enCopy.title && enCopy.quote)
      assert.doesNotMatch(enCopy.badge + enCopy.title + enCopy.quote, /\p{Script=Han}/u)
    }
  } finally {
    writeLocale('zh', localeStore)
  }
})

test('#149 WelcomeTransition gate: plays once per browser/session, skips under reduced motion, honors ?welcome=0/1', () => {
  const local = memoryStorage()
  const sess = memoryStorage()
  assert.equal(shouldPlayWelcome({ storage: local, session: sess, search: '', reduced: false }), true)
  assert.equal(local.getItem(WELCOME_STORAGE_KEY), '1')
  assert.equal(sess.getItem(WELCOME_STORAGE_KEY), '1')
  assert.equal(shouldPlayWelcome({ storage: local, session: sess, search: '', reduced: false }), false, 'reload must not replay')
  assert.equal(shouldPlayWelcome({ storage: local, session: sess, search: '?welcome=1', reduced: false }), true, 'test hook forces replay')
  assert.equal(shouldPlayWelcome({ storage: memoryStorage(), session: memoryStorage(), search: '?welcome=0', reduced: false }), false)
  assert.equal(shouldPlayWelcome({ storage: memoryStorage(), session: memoryStorage(), search: '', reduced: true }), false)
  assert.equal(shouldPlayWelcome({ storage: memoryStorage(), session: memoryStorage(), search: '?welcome=1', reduced: true }), false)
})

test('#149 ThemeTransition math & instant short-circuit without DOM', () => {
  assert.equal(maxRevealRadius({ x: 0, y: 0 }, 300, 400), 500)
  assert.equal(maxRevealRadius({ x: 1400, y: 26 }, 1440, 900), Math.ceil(Math.hypot(1400, 874)))
  let committed = 0
  const res = runThemeTransition({
    prevResolved: 'light',
    nextResolved: 'dark',
    applyAndCommit: () => { committed += 1; return { pref: 'dark', resolved: 'dark' } },
  })
  assert.equal(committed, 1)
  assert.equal(res.resolved, 'dark')
})

test('#149 Tide palette (all 20 exact hexes parsed per token) & Tone UI skill boundaries', () => {
  const cmds = buildPaletteCommands({ palette: 'moon' })
  assert.ok(filterPaletteCommands(cmds, '晴蓝').some(c => c.id === 'palette:tide'))
  assert.ok(filterPaletteCommands(cmds, 'tide').some(c => c.id === 'palette:tide'))
  assert.ok(filterPaletteCommands(cmds, '蓝').some(c => c.id === 'palette:tide'))

  const parsed = parseTokens(read('frontend/src/styles/tokens.css'))
  const light = parsed.palettes.tide.light.decls
  const dark = parsed.palettes.tide.dark.decls

  // Exact semantic token bindings for all 10 Tide light colors
  assert.equal(light['surface-base'].toLowerCase(), '#fffefb')
  assert.equal(light['surface-panel'].toLowerCase(), '#f5f4f1')
  assert.equal(light['border-default'].toLowerCase(), '#cccbc8')
  assert.equal(light['accent-soft'].toLowerCase(), '#d4eaf7')
  assert.equal(light['border-empty'].toLowerCase(), '#b6ccd8')
  assert.equal(light['status-todo'].toLowerCase(), '#3b3c3d')
  assert.equal(light['accent-border'].toLowerCase(), '#71c4ef')
  assert.equal(light['accent-block'].toLowerCase(), '#00668c')
  assert.equal(light['text-primary'].toLowerCase(), '#1d1c1c')
  assert.equal(light['text-secondary'].toLowerCase(), '#313d44')

  const lightValues = new Set(Object.values(light).map(v => v.toLowerCase()))
  for (const hex of ['#d4eaf7', '#b6ccd8', '#3b3c3d', '#71c4ef', '#00668c', '#1d1c1c', '#313d44', '#fffefb', '#f5f4f1', '#cccbc8']) {
    assert.ok(lightValues.has(hex), `parsed Tide light block maps ${hex}`)
  }

  // Exact semantic token bindings for all 10 Tide dark colors (including #ffffff and #e1ffff)
  assert.equal(dark['surface-base'].toLowerCase(), '#1e1e1e')
  assert.equal(dark['surface-panel'].toLowerCase(), '#2d2d2d')
  assert.equal(dark['border-default'].toLowerCase(), '#454545')
  assert.equal(dark['accent-block'].toLowerCase(), '#0085ff')
  assert.equal(dark['text-accent'].toLowerCase(), '#69b4ff')
  assert.equal(dark['accent-block-active'].toLowerCase(), '#e0ffff')
  assert.equal(dark['accent-border'].toLowerCase(), '#006fff')
  assert.equal(dark['text-accent-large'].toLowerCase(), '#e1ffff')
  assert.equal(dark['text-primary'].toLowerCase(), '#ffffff')
  assert.equal(dark['text-heading'].toLowerCase(), '#ffffff')
  assert.equal(dark['text-secondary'].toLowerCase(), '#9e9e9e')

  const darkValues = new Set(Object.values(dark).map(v => v.toLowerCase()))
  for (const hex of ['#0085ff', '#69b4ff', '#e0ffff', '#006fff', '#e1ffff', '#ffffff', '#9e9e9e', '#1e1e1e', '#2d2d2d', '#454545']) {
    assert.ok(darkValues.has(hex), `parsed Tide dark block maps ${hex}`)
  }

  // Full Tide dark/light control, badge & hover surface contrast matrix (zero pairs below 4.5:1)
  const over = (fg, bg) => fg.rgb.map((c, i) => c * fg.a + bg[i] * (1 - fg.a))
  const lum = rgb => {
    const [r, g, b] = rgb.map(c => c / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const cr = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)
  const tideDarkEff = effectiveTokens(parsed, 'tide', 'dark')
  const tideDarkPage = toRgb(tideDarkEff['surface-base']).rgb
  for (const [fg, bg] of [
    ['text-secondary', 'surface-control'],
    ['text-secondary', 'surface-row'],
    ['text-secondary', 'surface-raised'],
    ['text-secondary', 'surface-control-hover'],
    ['text-accent', 'surface-control-hover'],
    ['text-primary', 'surface-control-hover'],
    ['text-secondary', 'action-secondary'],
    ['text-secondary', 'action-secondary-hover'],
    ['text-accent', 'action-secondary-hover'],
    ['text-primary', 'action-secondary-hover'],
  ]) {
    const bgRgb = over(toRgb(tideDarkEff[bg]), tideDarkPage)
    const fgRgb = over(toRgb(tideDarkEff[fg]), bgRgb)
    const ratio = cr(fgRgb, bgRgb)
    assert.ok(ratio >= 4.5, `Tide dark ${fg}(${tideDarkEff[fg]}) on ${bg}(${tideDarkEff[bg]}) = ${ratio.toFixed(2)} < 4.5`)
  }

  // Tone UI skill installed cleanly with zero runtime npm deps or Tailwind migration
  for (const f of [
    '.agents/skills/tone-ui/SKILL.md',
    '.agents/skills/tone-ui/LICENSE',
    '.agents/skills/tone-ui/scripts/tone.mjs',
    '.agents/skills/tone-ui/references/start.md',
    '.agents/skills/tone-ui/references/audit-rules.json',
  ]) {
    assert.ok(existsSync(join(ROOT, f)), `Tone UI skill file present: ${f}`)
  }
  const rootPkg = JSON.parse(read('package.json'))
  assert.equal(rootPkg.dependencies, undefined)
  const webPkg = JSON.parse(read('frontend/package.json'))
  assert.equal(webPkg.dependencies.tailwindcss, undefined)
  assert.equal(webPkg.devDependencies?.tailwindcss, undefined)
})
