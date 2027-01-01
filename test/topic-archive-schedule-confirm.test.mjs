// @tier unit
// Archiving a topic by hand while enabled schedules still point at it: which ones count, and what the dialog says.
// The module is reached through import() so that a tree without it fails case by case instead of at import time.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import { formatScheduleCompact } from '../frontend/src/lib/board-scheduled.js'

const { ARCHIVE_SCHEDULES_SHOWN, topicArchiveConfirm, topicArchiveSchedules } = await import('../frontend/src/lib/topic-archive-guard.js').catch(() => ({}))

const src = new URL('../frontend/src/', import.meta.url)
const tide = { id: 'tp-tide', title: '潮汐巡检' }
const due = day => Date.parse(`2099-03-0${day}T09:00:00+08:00`)
const onTopic = (id, extra = {}) => ({ id, target: 'topic', topicId: 'tp-tide', frequency: 'daily', hour: 9, minute: 0, enabled: true, nextRunAt: due(1), ...extra })
const onCard = (id, extra = {}) => ({
  id, target: 'card', todoId: 'td-chart', targetName: '#7 导出海图', targetTopicId: 'tp-tide', frequency: 'weekly', weekday: 3, hour: 18, minute: 30,
  enabled: true, nextRunAt: due(1), ...extra,
})
const ids = hit => [hit.topic.map(s => s.id), hit.card.map(s => s.id)]

test('话题上有已启用的定时：点明话题名、条数、自动停用和恢复后要手动启用，逐条列出规律和备注', () => {
  const ask = topicArchiveConfirm(tide, [onTopic('a', { note: '核对今日潮位\n超过警戒线就提醒' })], [])
  assert.deepEqual(ask, {
    title: '归档话题？',
    message: '话题「潮汐巡检」有 1 条已启用的定时。归档后会自动停用，不再唤醒这个话题；恢复话题后需要手动重新启用。',
    lines: ['话题定时 · 每天 09:00 · 核对今日潮位'],
    confirmLabel: '仍要归档',
    tone: 'primary',
    testId: 'confirm-archive-topic-schedules',
  })
  const css = readFileSync(new URL('styles/app.css', src), 'utf8')
  assert.ok(css.includes(`.ic-confirm-icon.${ask.tone} {`), 'the dialog has a style for this tone')
})

test('已经停用的定时不算：跑完的一次性、手动停用的周期、停用的任务卡定时', () => {
  const off = [
    onTopic('once', { frequency: 'once', runAtIso: '2026-01-05T09:00', enabled: false, nextRunAt: 0, lastStatus: 'triggered' }),
    onTopic('daily', { enabled: false, nextRunAt: 0 }),
    onTopic('zero', { enabled: 0 }),
    onCard('card', { enabled: false }),
  ]
  assert.equal(topicArchiveConfirm(tide, off, []), null)
  assert.deepEqual(ids(topicArchiveSchedules('tp-tide', [...off, onTopic('live')], [])), [['live'], []])
})

test('任务卡定时按 targetTopicId 归到话题；字段缺失时用快照里的卡反查，空串表示卡没有话题', () => {
  const todos = [{ id: 'td-chart', number: 7, title: '导出海图', topicId: 'tp-tide' }, { id: 'td-dock', number: 8, title: '泊位表', topicId: 'tp-dock' }]
  const old = { targetTopicId: undefined, targetName: '' }
  assert.deepEqual(ids(topicArchiveSchedules('tp-tide', [
    onCard('direct'),
    onCard('other', { targetTopicId: 'tp-dock' }),
    onCard('loose', { targetTopicId: '' }),
    onCard('old', old),
    onCard('old-other', { ...old, todoId: 'td-dock' }),
    onCard('old-gone', { ...old, todoId: 'td-none' }),
    onCard('no-target', { target: undefined }),
    onTopic('other-topic', { topicId: 'tp-dock' }),
  ], todos)), [[], ['direct', 'old', 'no-target']])

  const ask = topicArchiveConfirm(tide, [onCard('old', old)], todos)
  assert.equal(ask.message, '话题「潮汐巡检」下的任务卡有 1 条已启用的定时。归档后到点仍会执行，但执行结果不会再唤醒这个话题。')
  assert.deepEqual(ask.lines, ['任务卡定时 · 每周三 18:30 · #7 导出海图'])
})

test('两类都有：分别说明数量和影响，话题的排在前面，同类里先到点的在前，多于 3 条只列前 3 条', () => {
  assert.equal(ARCHIVE_SCHEDULES_SHOWN, 3)
  const rules = [
    onCard('c2', { nextRunAt: due(4), targetName: '#8 泊位表' }), onCard('c1', { nextRunAt: due(2) }),
    onTopic('t2', { nextRunAt: due(5), hour: 20 }), onTopic('t1', { nextRunAt: due(3), hour: 8 }),
  ]
  assert.deepEqual(ids(topicArchiveSchedules('tp-tide', rules, [])), [['t1', 't2'], ['c1', 'c2']])
  const ask = topicArchiveConfirm(tide, rules, [])
  assert.equal(ask.message, '话题「潮汐巡检」有 4 条已启用的定时。归档后，2 条话题定时会自动停用，不再唤醒这个话题，恢复话题后需要手动重新启用；2 条任务卡定时到点仍会执行，但执行结果不会再唤醒这个话题。')
  assert.deepEqual(ask.lines, ['话题定时 · 每天 08:00', '话题定时 · 每天 20:00', '任务卡定时 · 每周三 18:30 · #7 导出海图', '……等共 4 条已启用定时'])
  assert.equal(topicArchiveConfirm(tide, rules.slice(0, 3), []).lines.length, 3, 'three fit without a total')
})

test('每种周期都写得出来；备注和卡片名过长时截断，没有名字时用备注', () => {
  const once = onTopic('once', { frequency: 'once', runAtIso: '2099-03-01T09:00' })
  const line = s => topicArchiveConfirm(tide, [s], []).lines[0]
  assert.equal(line(once), '话题定时 · 下次 2099/03/01 09:00')
  assert.equal(line({ ...once, nextRunAt: 0 }), '话题定时 · 下次 2099/03/01 09:00')
  assert.equal(line(onTopic('hourly', { frequency: 'hourly', minute: 5 })), '话题定时 · 每小时 :05')
  for (const s of [once, onTopic('daily'), onCard('weekly')]) assert.ok(line(s).includes(formatScheduleCompact(s)), 'same wording as the board')
  for (const s of [onTopic('long', { note: '潮'.repeat(200) }), onCard('long', { targetName: `#7 ${'海图'.repeat(100)}` })]) {
    const name = line(s).split(' · ')[2]
    assert.equal(name.length, 60)
    assert.ok(name.endsWith('…'))
  }
  assert.equal(line(onCard('nameless', { targetName: '', note: '夜间导出' })), '任务卡定时 · 每周三 18:30 · 夜间导出')
  assert.equal(line(onCard('bare', { targetName: '' })), '任务卡定时 · 每周三 18:30')
})

test('英文界面：三种正文、明细和按钮都是英文，单数复数都读得通', () => {
  const store = { getItem: () => null, setItem() {} }
  writeLocale('en', store)
  try {
    const topic = { id: 'tp-tide', title: 'Tide watch' }
    const rules = [onTopic('t', { note: 'Check the tide' }), onCard('c', { targetName: '#7 Export charts' })]
    const one = topicArchiveConfirm(topic, rules.slice(0, 1), [])
    assert.equal(one.title, 'Archive topic?')
    assert.equal(one.confirmLabel, 'Archive anyway')
    assert.equal(one.message, 'Enabled schedules for “Tide watch”: 1. After archiving, they are disabled automatically and no longer wake this topic. If you restore it, enable them again yourself.')
    assert.deepEqual(one.lines, ['Topic schedule · Daily 09:00 · Check the tide'])
    const card = topicArchiveConfirm(topic, rules.slice(1), [])
    assert.equal(card.message, 'Enabled schedules on cards in “Tide watch”: 1. After archiving, they still run on time, but their results no longer wake this topic.')
    assert.deepEqual(card.lines, ['Card schedule · Wed 18:30 · #7 Export charts'])
    const both = topicArchiveConfirm(topic, [...rules, ...rules], [])
    assert.match(both.message, /^Enabled schedules for “Tide watch”: 4\. After archiving, topic schedules \(2\) are disabled .* Card schedules \(2\) still run on time/)
    assert.equal(both.lines[3], '… 4 enabled schedules in total')
    assert.doesNotMatch(JSON.stringify([one, card, both]), /\p{Script=Han}/u)
  } finally {
    writeLocale('zh', store)
  }
})

test('没有可问的就返回 null：恢复已归档的话题、空列表、缺字段和坏数据；话题没有标题时用 ID', () => {
  assert.equal(topicArchiveConfirm({ ...tide, archived: true }, [onTopic('a'), onCard('b')], []), null)
  for (const topic of [null, undefined, {}, { id: '' }]) assert.equal(topicArchiveConfirm(topic, [onTopic('a', { topicId: undefined }), onCard('b', { targetTopicId: undefined })], [{ id: 'td-chart' }]), null)
  for (const schedules of [null, undefined, [], {}, 'x', [null, undefined, {}]]) assert.equal(topicArchiveConfirm(tide, schedules, null), null)
  const bare = topicArchiveConfirm({ id: 'tp-tide' }, [null, { target: 'topic', topicId: 'tp-tide', enabled: true }], null)
  assert.match(bare.message, /「tp-tide」/)
  assert.doesNotMatch(JSON.stringify(bare), /undefined|null|NaN/)
})

test('前端只有一处发出 archive-topic，并且先问过', () => {
  const senders = readdirSync(src, { recursive: true }).filter(file => /\.jsx?$/.test(file) && readFileSync(new URL(file.replaceAll('\\', '/'), src), 'utf8').includes("'archive-topic'"))
  assert.deepEqual(senders, ['App.jsx'])
  const app = readFileSync(new URL('App.jsx', src), 'utf8')
  assert.equal(app.split("rpc('archive-topic'").length, 2)
  assert.match(app, /if \(archived\) \{[\s\S]{0,700}topicArchiveConfirm\([\s\S]{0,300}!await confirm\([\s\S]{0,200}return\s+\}\s+const res = await rpc\('archive-topic'/)
})
