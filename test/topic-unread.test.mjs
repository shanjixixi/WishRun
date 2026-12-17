// Sidebar unread-reply dot and "needs a look" filter guard.
// 1. Pure helpers in frontend/src/lib/topic-unread.js: the first-run baseline and its floor, the unread rule and the
//    reply order, replies a tail window hides, marking read only on a visible workbench, pending kept separate,
//    storage fallbacks, trimming and tabs that never undo each other, marking read that settles at the cursor limit.
// 2. Wiring: App owns the read state and the decision (WorkbenchView remounts on every view switch and stays out of
//    it), the sidebar dot / filter / rail, CSS before #81 that wins over the idle-row and phone slot rules, i18n.
// 3. Real Chromium on an in-process kernel: replies landing in other topics, a notice after a reply, a running
//    topic, the filter, other views and a hidden page keeping the dot, reload, the rail, the 252px head in both
//    languages and 390 / 320 phones (44px rows, one-line head, no overflow).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import * as unread from '../frontend/src/lib/topic-unread.js'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const read = rel => readFileSync(join(repo, rel), 'utf8')
// Source assertions print the pattern, not the whole file, when they fail.
const has = (src, re, msg) => assert.ok(re.test(src), msg || `missing ${re}`)
const hasNot = (src, re, msg) => assert.ok(!re.test(src), msg || `unexpected ${re}`)

function memStore(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem: k => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)) },
    removeItem: k => { data.delete(k) },
  }
}
const brokenStore = {
  getItem() { throw new Error('SecurityError') },
  setItem() { throw new Error('QuotaExceededError') },
}

const msg = (id, role, createdAt) => ({ id, role, createdAt, content: 'x' })
const topic = (id, messages, extra = {}) => ({
  id,
  title: id,
  messages,
  lastMessageAt: messages.length ? messages[messages.length - 1].createdAt : 0,
  ...extra,
})
const cursorsOf = topics => ({ v: 1, floor: 0, topics })

test('first run: an empty store seeds every live topic as read; later pages and archived topics never light up', () => {
  assert.equal(unread.TOPIC_READ_CURSORS_KEY, 'infinite-code:topic-read-cursors')
  const st = memStore()
  assert.equal(unread.readTopicReadCursors(st), null, 'nothing stored: the caller seeds')
  const topics = [
    topic('t1', [msg('m1', 'assistant', 1000)]),
    topic('t2', [msg('m2', 'chief', 2000)]),
    topic('t3', [msg('m3', 'user', 3000)]),
    topic('t4', [msg('m4', 'assistant', 4000)], { archived: true }),
  ]
  const seeded = unread.writeTopicReadCursors(unread.seedTopicReadCursors(topics, { now: 5000 }), st)
  assert.deepEqual(Object.keys(seeded.topics).sort(), ['t1', 't2'], 'archived and reply-less topics get no cursor')
  assert.equal(seeded.floor, 5000, 'floor = the snapshot time')
  for (const tp of topics) assert.equal(unread.isTopicUnread(tp, seeded), false, tp.id)
  assert.equal(unread.isTopicUnread(topic('later-page', [msg('m9', 'assistant', 900)]), seeded), false, 'a topic the seed never saw')
  assert.deepEqual(unread.readTopicReadCursors(st), seeded, 'persisted under the documented key')
  assert.equal(unread.isTopicUnread(topics[0], null), false, 'not seeded yet: nothing is unread')
})

test('unread: a reply after the cursor, or a topic born after the baseline; replies order by time, then id', () => {
  const t1 = topic('t1', [msg('m1', 'assistant', 1000)])
  const cursors = unread.seedTopicReadCursors([t1], { now: 1500 })
  assert.equal(unread.isTopicUnread(t1, cursors), false)
  const newer = topic('t1', [msg('m1', 'assistant', 1000), msg('u1', 'user', 2000), msg('m2', 'assistant', 2100)])
  assert.equal(unread.isTopicUnread(newer, cursors), true)
  assert.equal(unread.isTopicUnread(topic('t1', [msg('m0', 'assistant', 500)]), cursors), false, 'an older reply never lights it')
  // Same millisecond: the greater id is the newer reply, so every tab agrees on the order.
  assert.equal(unread.isTopicUnread(topic('t1', [msg('m1z', 'assistant', 1000)]), cursors), true)
  assert.equal(unread.isTopicUnread(topic('t1', [msg('m1', 'assistant', 1000), msg('m0z', 'assistant', 1000)]), cursors), false)
  assert.deepEqual(unread.latestTopicReply(topic('x', [msg('b', 'assistant', 7), msg('a', 'assistant', 7)])), { id: 'b', at: 7 })
  assert.equal(unread.isTopicUnread(topic('fresh', [msg('u', 'user', 1600), msg('r', 'assistant', 1700)]), cursors), true, 'born after the baseline')
  assert.equal(unread.isTopicUnread(topic('empty', []), cursors), false)
  // A reply without its own time uses the topic's lastMessageAt.
  assert.equal(unread.isTopicUnread({ id: 't1', messages: [{ id: 'm5', role: 'assistant' }], lastMessageAt: 3000 }, cursors), true)
  assert.equal(unread.isReplyAfter({ id: 'a', at: 2 }, null), true)
  assert.equal(unread.isReplyAfter(null, { id: 'a', at: 2 }), false)
  assert.deepEqual(unread.newerReply({ id: 'a', at: 2 }, { id: 'b', at: 1 }), { id: 'a', at: 2 })
  assert.deepEqual(unread.newerReply(null, { id: 'b', at: 1 }), { id: 'b', at: 1 })
  assert.equal(unread.newerReply(null, null), null)
})

test('replies: assistant and chief messages count (executor replies too); user and system messages never do', () => {
  assert.equal(unread.isReplyMessage(msg('a', 'assistant', 1)), true)
  assert.equal(unread.isReplyMessage(msg('c', 'chief', 1)), true)
  assert.equal(unread.isReplyMessage({ ...msg('e', 'assistant', 1), meta: { role: 'executor' } }), true)
  assert.equal(unread.isReplyMessage(msg('u', 'user', 1)), false)
  assert.equal(unread.isReplyMessage(msg('s', 'system', 1)), false)
  const tp = topic('t', [msg('a', 'assistant', 10), msg('u', 'user', 20), msg('s', 'system', 30)])
  assert.deepEqual(unread.latestTopicReply(tp), { id: 'a', at: 10 })
  assert.equal(unread.isTopicUnread(tp, cursorsOf({ t: { id: 'a', at: 10 } })), false, 'your own message or a notice is no reply')
})

test('tail windows: a notice after a reply keeps the remembered reply; a full window is authoritative', () => {
  const reply = topic('t', [msg('r2', 'assistant', 20)], { messagesWindow: 'tail' })
  let known = unread.rememberTopicReplies({}, [reply])
  assert.deepEqual(known, { t: { id: 'r2', at: 20 } })
  assert.equal(unread.rememberTopicReplies(known, [reply]), known, 'nothing new: same object')
  const notice = topic('t', [msg('s1', 'system', 30)], { messagesWindow: 'tail' })
  known = unread.rememberTopicReplies(known, [notice])
  assert.deepEqual(known.t, { id: 'r2', at: 20 }, 'the notice hides the reply from the tail, not from the page')
  const cursors = cursorsOf({ t: { id: 'r1', at: 10 } })
  assert.equal(unread.isTopicUnread(notice, cursors), false, 'the tail alone cannot see it')
  assert.equal(unread.isTopicUnread(notice, cursors, { reply: unread.newerReply(known.t, unread.latestTopicReply(notice)) }), true)
  // A full window replaces what was remembered (a removed reply does not linger), 'none' rows are skipped.
  known = unread.rememberTopicReplies(known, [topic('t', [msg('r1', 'assistant', 10)], { messagesWindow: 'full' })])
  assert.deepEqual(known.t, { id: 'r1', at: 10 })
  assert.deepEqual(unread.rememberTopicReplies(known, [topic('t', [msg('u', 'user', 40)])]), {}, 'a full window without replies')
  assert.equal(unread.rememberTopicReplies(known, [{ id: 't', messages: [], messagesWindow: 'none' }]), known)
})

test('exemptions: archived and running topics are never unread (running from the flag or from the caller)', () => {
  const cursors = cursorsOf({ t: { id: 'a', at: 10 } })
  const newer = extra => topic('t', [msg('a', 'assistant', 10), msg('b', 'assistant', 20)], extra)
  assert.equal(unread.isTopicUnread(newer(), cursors), true)
  assert.equal(unread.isTopicUnread(newer({ archived: true }), cursors), false)
  assert.equal(unread.isTopicUnread(newer({ running: true }), cursors), false)
  assert.equal(unread.isTopicUnread(newer(), cursors, { running: true }), false, 'card-driven running from isTopicRunning')
  assert.equal(unread.isTopicUnread(newer({ running: true }), cursors, { running: false }), true, 'the caller value wins')
})

test('mark read: only the workbench in a visible page; a cursor never moves back and an unchanged one is not rewritten', () => {
  for (const view of ['agents', 'schedules', 'knowledge', 'quota', 'settings']) {
    assert.equal(unread.shouldMarkTopicRead({ view, topicId: 't' }), false, view)
  }
  assert.equal(unread.shouldMarkTopicRead({ view: 'workbench', topicId: 't', pageHidden: true }), false, 'hidden page')
  assert.equal(unread.shouldMarkTopicRead({ view: 'workbench', topicId: '' }), false)
  assert.equal(unread.shouldMarkTopicRead({ view: 'workbench', topicId: 't' }), true)
  const cursors = cursorsOf({ t: { id: 'a', at: 10 } })
  const next = unread.markTopicRead(cursors, 't', { id: 'b', at: 20 })
  assert.deepEqual(next.topics.t, { id: 'b', at: 20 })
  assert.equal(unread.markTopicRead(next, 't', { id: 'b', at: 20 }), next, 'same reply: same object (no write loop)')
  assert.equal(unread.markTopicRead(next, 't', { id: 'old', at: 5 }), next, 'never moves back')
  assert.equal(unread.markTopicRead(next, 't', { id: 'a', at: 20 }), next, 'same time, smaller id: not newer')
  assert.deepEqual(unread.markTopicRead(next, 'u', { id: 'x', at: 1 }).topics.u, { id: 'x', at: 1 })
  assert.equal(unread.markTopicRead(null, 't', { id: 'b', at: 20 }), null, 'not seeded: nothing to mark')
  assert.equal(unread.markTopicRead(next, 't', null), next)
})

test('pending is separate: needs a look = unread or pending, and reading a topic never clears its decision', () => {
  const cursors = cursorsOf({ a: { id: 'a1', at: 10 }, b: { id: 'b1', at: 10 } })
  const a = topic('a', [msg('a1', 'assistant', 10), msg('a2', 'assistant', 20)])
  const b = topic('b', [msg('b1', 'assistant', 10)], { waiting: { question: 'q', askedAt: 15 } })
  const c = topic('c', [msg('c1', 'assistant', 99)], { archived: true, waiting: { question: 'q' } })
  assert.equal(unread.isTopicWaiting(b), true)
  assert.equal(unread.isTopicWaiting({ waiting: null }), false, 'the kernel clears waiting once answered')
  const unreadOf = tp => unread.isTopicUnread(tp, cursors)
  assert.deepEqual(unread.topicAttentionCounts([a, b, c], unreadOf), { unread: 1, waiting: 1, attention: 2 })
  assert.deepEqual(unread.topicAttentionCounts([a, b], () => false), { unread: 0, waiting: 1, attention: 1 })
  assert.equal(unread.markTopicRead(cursors, 'b', unread.latestTopicReply(b)), cursors)
  assert.equal(unread.isTopicWaiting(b), true, 'opening the topic clears the dot, never the decision')
})

test('storage: private mode, quota and corrupt values degrade silently; trimming raises the floor; tabs never undo each other', () => {
  assert.equal(unread.readTopicReadCursors(brokenStore), null)
  const kept = unread.writeTopicReadCursors(cursorsOf({ t: { id: 'a', at: 2 } }), brokenStore)
  assert.deepEqual(kept.topics.t, { id: 'a', at: 2 }, 'a failing store still applies to this page')
  const key = unread.TOPIC_READ_CURSORS_KEY
  assert.equal(unread.readTopicReadCursors(memStore({ [key]: '{not json' })), null)
  assert.equal(unread.readTopicReadCursors(memStore({ [key]: '[1,2]' })), null)
  const odd = unread.readTopicReadCursors(memStore({ [key]: JSON.stringify({ floor: 'x', topics: { a: null, b: { id: 'm', at: '7' }, c: { at: 3 } } }) }))
  assert.deepEqual(odd, { v: 1, floor: 0, topics: { b: { id: 'm', at: 7 } } }, 'bad rows dropped, numbers coerced')

  assert.equal(unread.TOPIC_READ_CURSORS_LIMIT, 500)
  const many = cursorsOf({})
  for (let i = 1; i <= 520; i++) many.topics[`t${i}`] = { id: `m${i}`, at: i * 10 }
  const st = memStore()
  const written = unread.writeTopicReadCursors(many, st)
  assert.equal(Object.keys(written.topics).length, 500)
  assert.ok(!written.topics.t1 && written.topics.t520, 'the oldest read cursors go first')
  assert.equal(written.floor, 200, 'the floor rises to the newest dropped cursor')
  assert.equal(unread.isTopicUnread(topic('t1', [msg('m1', 'assistant', 10)]), written), false, 'a trimmed topic stays read')
  assert.equal(Object.keys(unread.trimTopicReadCursors(many, 3).topics).length, 3)

  // Two tabs: every write merges with the store and keeps the newer cursor per topic.
  const shared = memStore()
  unread.writeTopicReadCursors(cursorsOf({ a: { id: 'a2', at: 20 }, b: { id: 'b1', at: 10 } }), shared)
  const tabB = unread.writeTopicReadCursors(cursorsOf({ a: { id: 'a1', at: 10 }, b: { id: 'b2', at: 30 } }), shared)
  assert.deepEqual(tabB.topics, { a: { id: 'a2', at: 20 }, b: { id: 'b2', at: 30 } })
  assert.deepEqual(unread.mergeTopicReadCursors(null, tabB), tabB)
  // Same millisecond, different replies: both tabs settle on one cursor instead of overwriting each other forever.
  const tie = memStore()
  let tabX = unread.writeTopicReadCursors(cursorsOf({ t: { id: 'r-a', at: 50 } }), tie)
  let tabY = unread.writeTopicReadCursors(cursorsOf({ t: { id: 'r-b', at: 50 } }), tie)
  tabX = unread.mergeTopicReadCursors(tabX, unread.readTopicReadCursors(tie))
  assert.deepEqual(tabX.topics.t, tabY.topics.t)
  assert.equal(unread.markTopicRead(tabX, 't', { id: 'r-a', at: 50 }), tabX, 'the tab that saw the other reply writes nothing')
  tabY = unread.writeTopicReadCursors(tabY, tie)
  assert.deepEqual(unread.readTopicReadCursors(tie).topics.t, { id: 'r-b', at: 50 })
})

test('mark read settles at the cursor limit: a topic older than every kept cursor is written at most once', () => {
  const limit = unread.TOPIC_READ_CURSORS_LIMIT
  const full = cursorsOf({})
  for (let i = 1; i <= limit; i++) full.topics[`t${i}`] = { id: `m${i}`, at: 10_000 + i }
  const old = topic('old', [msg('r-old', 'assistant', 500)])
  // Replays App's mark-read effect: a changed object is written and set, and setting it runs the effect again.
  const replay = (cursors, st) => {
    let writes = 0
    for (let round = 0; round < 50; round++) {
      const next = unread.markTopicRead(cursors, old.id, unread.latestTopicReply(old))
      if (next === cursors) break
      writes++
      cursors = unread.writeTopicReadCursors(next, st)
    }
    return { cursors, writes }
  }

  // This page's own cursors fill the store, all newer than the topic it opens.
  const st = memStore()
  let setItems = 0
  const counted = { getItem: k => st.getItem(k), setItem: (k, v) => { setItems++; st.setItem(k, v) } }
  const own = replay(unread.writeTopicReadCursors(full, st), counted)
  assert.ok(own.writes <= 1, `settles after at most one write, wrote ${own.writes} times`)
  assert.equal(setItems, own.writes, 'one store write per round')
  assert.equal(Object.keys(own.cursors.topics).length, limit, 'the limit holds')
  assert.ok(!own.cursors.topics.old && own.cursors.floor >= 500, 'the new cursor was trimmed and left the floor behind it')
  assert.equal(unread.isTopicUnread(old, own.cursors), false)
  // Another tab filled the store: the merged write trims this page's new cursor the same way.
  const other = replay(cursorsOf({}), memStore({ [unread.TOPIC_READ_CURSORS_KEY]: JSON.stringify(full) }))
  assert.ok(other.writes <= 1, `another tab's full store: wrote ${other.writes} times`)
  assert.equal(unread.isTopicUnread(old, other.cursors), false)
  // Without a cursor, a reply the floor covers is already read and is not written; a newer one still is.
  const floored = { v: 1, floor: 900, topics: {} }
  assert.equal(unread.markTopicRead(floored, 'x', { id: 'r', at: 900 }), floored)
  assert.deepEqual(unread.markTopicRead(floored, 'x', { id: 'r', at: 901 }).topics.x, { id: 'r', at: 901 })
})

test('wiring: App owns the read state, the sidebar draws dot / filter / rail, CSS before #81 wins the icon slot, i18n', () => {
  const app = read('frontend/src/App.jsx')
  has(app, /from '\.\/lib\/topic-unread\.js'/)
  has(app, /useState\(\(\) => readTopicReadCursors\(\)\)/)
  has(app, /seedTopicReadCursors\(state\.topics, \{ now: state\.updatedAt \}\)/)
  has(app, /shouldMarkTopicRead\(\{ view, topicId: activeTopic\.id, pageHidden \}\)/)
  has(app, /setTopicReplies\(prev => rememberTopicReplies\(prev, topics\)\)/)
  has(app, /document\.addEventListener\('visibilitychange', onVisibility\)/)
  has(app, /window\.addEventListener\('storage', onStorage\)/)
  has(app, /readCursors=\{topicReadCursors\}\n\s*topicReplies=\{topicReplies\}/)
  // The workbench panel remounts on every view switch (key={activeView}): it must not mark anything read.
  has(app, /key=\{activeView\}/)
  for (const file of ['frontend/src/components/WorkbenchView.jsx', 'frontend/src/components/Sidebar.jsx']) {
    hasNot(read(file), /markTopicRead|writeTopicReadCursors|seedTopicReadCursors/, `${file} never writes read state`)
  }

  const sb = read('frontend/src/components/Sidebar.jsx')
  has(sb, /import \{ isTopicUnread, isTopicWaiting, latestTopicReply, newerReply, topicAttentionCounts \} from '\.\.\/lib\/topic-unread\.js'/)
  has(sb, /\{running && <span className="ic-pulse-dot" aria-hidden="true" data-testid=\{`topic-running-\$\{tp\.id\}`\} \/>\}\n\s*\{unread && <span className="ic-unread-dot" aria-hidden="true" data-testid=\{`topic-unread-\$\{tp\.id\}`\} \/>\}/)
  has(sb, /\$\{unread \? 'is-unread' : ''\}/)
  has(sb, /data-topic-unread=\{unread \? 'true' : 'false'\}/)
  has(sb, /\{unread && translate\('topicUnread\.srSuffix'\)\}/)
  has(sb, /data-testid="topic-attention-filter"/)
  has(sb, /disabled=\{!attentionOnly && attention\.attention === 0\}/)
  has(sb, /data-testid="topic-attention-empty"/)
  // Tree positions are computed over the rows actually listed.
  has(sb, /const firstTailIndex = listRows\.findIndex\(r => r\.unassignedTail\)/)
  has(sb, /return listRows\.map\(\(row, i\) => \{/)
  has(sb, /data-testid=\{`rail-topic-unread-\$\{tp\.id\}`\}/)
  has(sb, /translate\('topicUnread\.railTip', \{ base: railTopicsTip, unread: attention\.unread \}\)/)
  has(sb, /\{tp\.waiting && <span className="ic-badge warn">\{translate\('sidebar\.pending'\)\}<\/span>\}/, 'pending badge untouched')

  const css = read('frontend/src/styles/app.css')
  const start = css.indexOf(' * Sidebar unread-reply dot')
  const k81 = css.indexOf(' * #81 Mobile touch targets')
  assert.ok(start > 0 && k81 > start, 'block sits before #81 (k81 needs #81 last)')
  const before = css.slice(0, start).replace(/\/\*[\s\S]*?\*\//g, '')
  assert.equal(before.split('{').length - before.split('}').length, 0, 'top level, not nested in an earlier @media')
  const block = css.slice(start, k81)
  const slot = css.indexOf('.ic-sidebar .ic-topic-row.is-unread:not(.is-running):not(.is-archived) .ic-sb-icon {')
  assert.ok(slot > start && slot < k81)
  // Same specificity as the phone rule (0,6,0), so it has to come later; it also beats the idle-row rule (0,4,0).
  assert.ok(slot > css.indexOf('.ic-topic-row:not(.is-running):has(.ic-topic-tail > .ic-badge.warn) .ic-sb-icon {'))
  assert.ok(slot > css.indexOf('.ic-topic-row:not(.is-running):not(.is-archived) .ic-sb-icon {'))
  has(block, /\.ic-sidebar \.ic-topic-row\.is-unread:not\(\.is-running\):not\(\.is-archived\) \.ic-sb-icon \{\s*display: inline-flex;\s*width: 10px;/)
  has(block, /@media \(min-width: 861px\) \{\s*\.ic-sidebar \.ic-section-head\.ic-topic-section-head \{\s*flex-wrap: wrap;\s*flex-shrink: 0;/)
  hasNot(block, /\.ic-topic-row[^{]*\{[^}]*\b(min-)?height:/, 'row heights untouched (44px phone rows)')
  hasNot(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'token colours only')

  const keys = ['empty', 'filter', 'filterTitleNone', 'filterTitleOff', 'filterTitleOn', 'railTip', 'srSuffix', 'unreadReply']
  for (const key of keys) assert.ok(zh[`topicUnread.${key}`] && en[`topicUnread.${key}`], key)
  assert.equal(zh['topicUnread.filter'], '待看')
  assert.equal(zh['topicUnread.unreadReply'], '有新回复未读')
})

// ── Real Chromium on an in-process kernel ──
const binary = findChromium()
const NAMED = [
  ['quiet', 'Quiet unassigned topic', ''],
  ['pending', 'Waiting on a decision', ''],
  ['side', 'Reply lands here', 'proj-unread'],
  ['away', 'Reply while away', 'proj-unread'],
  ['main', 'Main topic on the workbench', 'proj-unread'],
]

function seed(db) {
  db.updateSettings({ onboardingCompleted: true })
  db.createProject({ id: 'proj-unread', name: 'Unread lab project', autoDispatch: false })
  // Three-digit counts: the 252px head has to fit (or wrap) four segments, and the list is full.
  for (let i = 1; i <= 100; i++) db.createTopic({ title: `Filler topic ${i}`, projectId: i % 2 ? 'proj-unread' : '' })
  db.db.prepare("UPDATE topics SET updated_at = updated_at - 600000 WHERE title LIKE 'Filler topic %'").run()
  const ids = {}
  for (const [key, title, projectId] of NAMED) {
    const tp = db.createTopic({ title, projectId })
    db.appendTopicMessage(tp.id, { role: 'user', content: 'Question' })
    db.appendTopicMessage(tp.id, { role: 'assistant', content: 'First answer' })
    ids[key] = tp.id
  }
  db.updateTopic(ids.pending, { waiting: { question: 'Ship it?', askedAt: Date.now() } })
  return ids
}

renderTest('real page: dot on new replies, filter, read only on a visible workbench, reload, rail, 252px head, phones', {
  skip: !binary && 'Chromium or Chrome not found', timeout: 120000,
}, async signal => {
  const root = makeTempRoot('ic-topic-unread-')
  let web, core, runtime, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    // No engine turn ever runs here: replies are written the way the kernel writes them, followed by its event.
    const adapter = { onUpdate: () => () => {}, createSession: async ({ sessionId }) => ({ sessionId }), prompt: () => new Promise(() => {}), cancel: async () => {} }
    runtime = createSessionRuntime({ dataDir: root, adapter, log: {}, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }) })
    core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent: (type, data) => web?.broadcast({ type, data }) })
    web = createStandaloneServer({ core, runtime })
    const ids = seed(core.db)
    const { port } = await web.listen(0)
    const base = `http://127.0.0.1:${port}`
    const [debugPort] = await freePorts(1)
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')

    const post = (topicId, role = 'assistant', content = 'New reply') => {
      const m = core.db.appendTopicMessage(topicId, { role, content })
      web.broadcast({ type: 'core.topic.message', data: { topicId, messageId: m.id } })
    }
    // A visible marker in the same snapshot as a change that draws nothing: rename the quiet topic and wait for it.
    let marks = 0
    const settle = async () => {
      const title = `Quiet unassigned topic ${++marks}`
      core.db.updateTopic(ids.quiet, { title })
      web.broadcast({ type: 'core.topic.updated', data: { topicId: ids.quiet } })
      await waitFor(() => evaluate(`document.querySelector('[data-testid="topic-row-${ids.quiet}"] .ic-nav-item-label')?.textContent === ${JSON.stringify(title)}`), `snapshot ${marks}`)
    }
    const viewport = (w, h) => send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w <= 860 })
    const dot = id => `[data-testid="topic-unread-${id}"]`
    const exists = sel => evaluate(`Boolean(document.querySelector(${JSON.stringify(sel)}))`)
    const gone = sel => evaluate(`!document.querySelector(${JSON.stringify(sel)})`)
    const nav = label => evaluate(`document.querySelector('.ic-sidebar button.ic-rail-btn[aria-label="${label}"]').click(); true`)
    const rows = () => evaluate("[...document.querySelectorAll('.ic-topic-row')].map(r => r.dataset.testid.slice('topic-row-'.length))")
    const ready = `document.querySelectorAll('.ic-topic-row').length >= 100 && Boolean(localStorage.getItem('${unread.TOPIC_READ_CURSORS_KEY}'))`
    /** The topic head: nothing past its box, every segment is what a click on its centre hits, the list starts below it. */
    const head = async (what, { oneLine } = {}) => {
      const m = await evaluate(`(() => {
        const h = document.querySelector('.ic-sidebar .ic-topic-section-head')
        const r = h.getBoundingClientRect()
        const scope = h.querySelector('.ic-topic-scope').getBoundingClientRect()
        const label = h.firstElementChild.getBoundingClientRect()
        const list = document.querySelector('[data-testid=topic-list]').getBoundingClientRect()
        const chips = [...h.querySelectorAll('.ic-topic-scope-btn')].map(b => {
          const c = b.getBoundingClientRect()
          return b.contains(document.elementFromPoint(c.x + c.width / 2, c.y + c.height / 2)) && c.left >= r.left - 0.5 && c.right <= r.right + 0.5
        })
        const badge = h.querySelector('.ic-topic-attn-count')?.getBoundingClientRect()
        return { overflow: h.scrollWidth > h.clientWidth, chips, badgeIn: !badge || (badge.right <= r.right + 0.5),
          below: list.top >= scope.bottom - 0.5, oneLine: scope.left >= label.right }
      })()`)
      assert.deepEqual({ overflow: m.overflow, chips: m.chips, badgeIn: m.badgeIn, below: m.below }, { overflow: false, chips: [true, true, true, true], badgeIn: true, below: true }, what)
      if (oneLine !== undefined) assert.equal(m.oneLine, oneLine, `${what}: one line`)
    }

    // First visit: the baseline marks everything read; only the pending decision needs a look.
    await viewport(1440, 900)
    await send('Page.navigate', { url: `${base}/?theme=light&welcome=0&topic=${ids.main}` })
    await waitFor(() => exists('.ic-sidebar'), 'app')
    await evaluate("localStorage.setItem('infinite-code:locale', 'zh'); localStorage.setItem('infinite-code:sidebar-rail', '0'); true")
    await send('Page.reload', {})
    await waitFor(() => evaluate(ready), 'rows and baseline')
    assert.equal(await evaluate("document.querySelectorAll('.ic-sidebar .ic-unread-dot').length"), 0, 'no dot after the baseline')
    const stored = await evaluate(`JSON.parse(localStorage.getItem('${unread.TOPIC_READ_CURSORS_KEY}'))`)
    assert.ok(stored.floor > 0 && stored.topics[ids.side] && stored.topics[ids.main], 'floor and cursors stored')
    const chip = '[data-testid=topic-attention-filter]'
    assert.deepEqual(await evaluate(`(() => { const b = document.querySelector('${chip}'); return [b.disabled, b.ariaPressed, document.querySelector('[data-testid=topic-attention-count]')?.textContent] })()`), [false, 'false', '1'])
    await head('zh 252 head')

    // A reply in another topic: the dot takes the icon slot; the row keeps its height; bold title; count 2.
    const rowHeight = () => evaluate(`document.querySelector('[data-testid="topic-row-${ids.main}"]').getBoundingClientRect().height`)
    const h0 = await rowHeight()
    post(ids.side)
    await waitFor(() => exists(dot(ids.side)), 'dot on the side topic')
    const side = await evaluate(`(() => {
      const row = document.querySelector('[data-testid="topic-row-${ids.side}"]')
      const d = row.querySelector('.ic-unread-dot').getBoundingClientRect()
      return { cls: row.classList.contains('is-unread'), data: row.dataset.topicUnread, slot: row.querySelector('.ic-sb-icon').getBoundingClientRect().width,
        dot: [d.width, d.height], weight: getComputedStyle(row.querySelector('.ic-nav-item-label')).fontWeight, h: row.getBoundingClientRect().height,
        title: row.title.endsWith(${JSON.stringify(zh['topicUnread.unreadReply'])}), count: document.querySelector('[data-testid=topic-attention-count]').textContent }
    })()`)
    assert.deepEqual(side, { cls: true, data: 'true', slot: 10, dot: [7, 7], weight: '600', h: h0, title: true, count: '2' })

    // A notice after the reply hides it from the tail window: the dot stays. A running topic shows its pulse instead.
    post(ids.side, 'system', 'Model switch applied')
    await settle()
    assert.equal(await exists(dot(ids.side)), true, 'a later notice does not clear the dot')
    core.db.updateTopic(ids.side, { running: true })
    web.broadcast({ type: 'core.topic.updated', data: { topicId: ids.side } })
    await waitFor(async () => (await exists(`[data-testid="topic-running-${ids.side}"]`)) && (await gone(dot(ids.side))), 'running replaces the dot')
    core.db.updateTopic(ids.side, { running: false })
    web.broadcast({ type: 'core.topic.updated', data: { topicId: ids.side } })
    await waitFor(() => exists(dot(ids.side)), 'dot back after the run')

    // The filter lists the open topic, unread and pending topics, with a closed tree track; it clears nothing.
    await evaluate(`document.querySelector('${chip}').click(); true`)
    await waitFor(async () => (await rows()).length === 3, 'filtered rows')
    assert.deepEqual(new Set(await rows()), new Set([ids.main, ids.side, ids.pending]))
    const pos = await evaluate("[...document.querySelectorAll('.ic-topic-row')].map(r => r.dataset.treePos)")
    assert.ok(['first', 'only'].includes(pos[0]) && ['last', 'only'].includes(pos.at(-1)), `tree track ${pos}`)
    assert.equal(await evaluate(`document.querySelector('${chip}').ariaPressed`), 'true')
    assert.equal(await exists(dot(ids.side)), true)
    await evaluate(`document.querySelector('${chip}').click(); true`)
    await waitFor(async () => (await rows()).length >= 100, 'all rows again')

    // Away from the workbench replies keep their dots, the open topic's too, until the workbench shows it.
    await nav(zh['nav.settings'])
    await waitFor(() => evaluate("!document.querySelector('.ic-workbench')"), 'settings view')
    post(ids.away)
    post(ids.main)
    await waitFor(async () => (await exists(dot(ids.away))) && (await exists(dot(ids.main))), 'dots while away')
    await nav(zh['nav.workbench'])
    await waitFor(() => gone(dot(ids.main)), 'back on the workbench: the open topic is read')
    assert.equal(await exists(dot(ids.away)), true, 'other topics keep their dot')
    await evaluate(`document.querySelector('[data-testid="topic-row-${ids.away}"]').click(); true`)
    await waitFor(() => gone(dot(ids.away)), 'opening a topic reads it')

    // A hidden page reads nothing: the reply in the open topic waits for the page to come back.
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
    try {
      await waitFor(() => evaluate("document.visibilityState === 'hidden'"), 'page hidden')
      post(ids.away)
      await waitFor(() => exists(dot(ids.away)), 'dot while hidden')
      await send('Page.bringToFront')
      await waitFor(() => evaluate("document.visibilityState === 'visible'"), 'page visible')
      await waitFor(() => gone(dot(ids.away)), 'read once visible')
    } finally {
      await send('Target.closeTarget', { targetId }).catch(() => {})
    }
    // A reply in the open topic of a visible workbench never shows a dot.
    post(ids.away)
    await settle()
    assert.equal(await exists(dot(ids.away)), false)

    // Cursors survive a reload.
    post(ids.quiet)
    await waitFor(() => exists(dot(ids.quiet)), 'dot on the quiet topic')
    await send('Page.reload', {})
    await waitFor(() => evaluate(ready), 'rows after reload')
    await waitFor(() => exists(dot(ids.quiet)), 'dot after reload')
    assert.equal(await exists(dot(ids.away)), false)

    // Rail: the topics button carries a dot, the flyout row too.
    await evaluate("document.querySelector('.ic-sb-toggle').click(); true")
    await waitFor(() => exists('.ic-sidebar.is-rail [data-testid=rail-topics-dot]'), 'rail dot')
    await evaluate("document.querySelector('[data-rail-menu=topics]').click(); true")
    await waitFor(() => exists(`[data-testid="rail-topic-unread-${ids.quiet}"]`), 'flyout dot')
    assert.equal(await evaluate(`document.querySelector('[data-testid="rail-topic-unread-${ids.quiet}"]').closest('.ic-nav-item').classList.contains('is-unread')`), true)
    await evaluate("document.querySelector('[data-rail-menu=topics]').click(); true")
    await evaluate("document.querySelector('.ic-sb-toggle').click(); true")
    await waitFor(() => evaluate("!document.querySelector('.ic-sidebar.is-rail')"), 'expanded again')

    // English 252px head: the switch wraps under the title, stays clickable and inside the column.
    await evaluate("localStorage.setItem('infinite-code:locale', 'en'); true")
    await send('Page.reload', {})
    await waitFor(async () => (await evaluate(ready)) && (await evaluate("document.documentElement.lang.startsWith('en')")), 'English page')
    await head('en 252 head')

    // Phones: 44px rows (an unread row next to a pending badge keeps its dot), one-line head, no overflow.
    post(ids.pending)
    await waitFor(() => exists(dot(ids.pending)), 'dot next to the pending badge')
    await send('Emulation.setTouchEmulationEnabled', { enabled: true })
    for (const [w, h, locale] of [[390, 844, 'zh'], [320, 640, 'en']]) {
      await viewport(w, h)
      await evaluate(`localStorage.setItem('infinite-code:locale', '${locale}'); true`)
      await send('Page.reload', {})
      await waitFor(async () => (await evaluate(ready)) && (await exists('.ic-mobile-menu-btn')), `${w}px page`)
      await evaluate("document.querySelector('.ic-mobile-menu-btn').click(); true")
      await waitFor(() => evaluate("document.querySelector('.ic-sidebar.open')?.getBoundingClientRect().left === 0"), `${w}px drawer`)
      const m = await evaluate(`(() => {
        const rowOf = id => document.querySelector('[data-testid="topic-row-' + id + '"]')
        const pending = rowOf(${JSON.stringify(ids.pending)})
        const d = pending.querySelector('.ic-unread-dot').getBoundingClientRect()
        const heights = [...document.querySelectorAll('.ic-topic-row')].slice(0, 12).map(r => Math.round(r.getBoundingClientRect().height))
        return { heights: [...new Set(heights)], pendingDot: [d.width, d.height], badge: Boolean(pending.querySelector('.ic-topic-tail > .ic-badge.warn')),
          quiet: Boolean(rowOf(${JSON.stringify(ids.quiet)}).querySelector('.ic-unread-dot')), page: document.documentElement.scrollWidth <= window.innerWidth }
      })()`)
      assert.deepEqual(m, { heights: [44], pendingDot: [7, 7], badge: true, quiet: true, page: true }, `${w}px`)
      await head(`${w}px head`, { oneLine: true })
    }
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await web?.close()
    core?.dispose()
    runtime?.close()
    removeTempRoot(root)
  }
})
