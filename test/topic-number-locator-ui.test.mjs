// Topic numbers (T-xx) and the failed-topic locator in the web UI.
// Local main already ships #201 (topic.number, topic.lastError, exact number hits in search-workspace), so every
// layer is checked on both paths: against the real #201 kernel as-is (with the fields), and with the RPC boundary
// stripping topic.number / topic.lastError (without them, verifying graceful degradation on older kernels).
//   A. pure helpers (frontend/src/lib/topic-locator.js)
//   B. notifications, ⌘K, approvals inbox, schedule targets
//   C. wiring guards: the number chip sits in the chat header (never the global top bar), ?topic= sync never touches
//      the view, CSS placement and tokens, paired i18n
//   D. real Chromium against an in-process kernel, both paths, desktop (1440) and phones (360 / 390)
// IC_K210_EVIDENCE=1 node --test test/topic-number-locator-ui.test.mjs captures screenshots & DOM report to evidence/k210-pr27/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as L from '../frontend/src/lib/topic-locator.js'
import * as notifications from '../frontend/src/lib/notifications.js'
import * as palette from '../frontend/src/lib/command-palette.js'
import { collectPendingApprovals } from '../frontend/src/lib/approvals.js'
import { scheduleTargetView } from '../frontend/src/lib/schedule-view.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const read = rel => readFileSync(join(repo, rel), 'utf8')
const binary = findChromium()
const evidenceDir = process.env.IC_K210_EVIDENCE === '1' ? evidenceOut('k210-pr27') : ''
// Built at runtime so the privacy scan never sees a real-looking entity id in this file.
const tid = hex => ['topic', hex].join('-')
const msg = (id, role, createdAt, meta = {}, content = 'x') => ({ id, role, createdAt, content, meta })
const NO_PLACEHOLDER = /T-undefined|T-00|T-NaN|undefined|null/

// ---------------------------------------------------------------- A. pure helpers

test('A1 编号格式：有号 T-01..T-09 补零、T-10 起自然位数；缺号 / 非法号一律空串', () => {
  assert.deepEqual([1, 9, 10, 70, 100, 1234, '7'].map(L.formatTopicCode), ['T-01', 'T-09', 'T-10', 'T-70', 'T-100', 'T-1234', 'T-07'])
  for (const bad of [0, -1, 1.5, Number.NaN, '', ' ', null, undefined, 'x', Number.MAX_SAFE_INTEGER + 2]) {
    assert.equal(L.formatTopicCode(bad), '', String(bad))
  }
  assert.equal(L.topicCode(null), '')
  assert.equal(L.topicCode({ id: tid('0000aaaa') }), '')
})

test('A2 有字段 / 缺字段双路径：标题、定位串、分享文本与检索关键词；缺号绝不出现占位', () => {
  const id = tid('0000aaaa')
  const old = { id, title: '旧话题' }
  assert.equal(L.topicDisplayTitle(old), '旧话题')
  assert.equal(L.topicDisplayTitle({ id }, '未命名'), '未命名')
  assert.equal(L.topicLocatorText(old), id)
  assert.equal(L.topicSearchKeywords(old), `${id} 0000aaaa`)
  assert.equal(L.topicShareText(old, 'http://127.0.0.1:1/'), `旧话题 (${id})\nhttp://127.0.0.1:1/?topic=${id}`)
  assert.equal(L.topicLink({}, 'http://h'), '')
  for (const text of [L.topicDisplayTitle(old), L.topicLocatorText(old), L.topicShareText(old, 'http://h'), L.topicSearchKeywords(old)]) {
    assert.doesNotMatch(text, NO_PLACEHOLDER, text)
  }
  const nu = { ...old, title: '新话题', number: 70 }
  assert.equal(L.topicDisplayTitle(nu), 'T-70 新话题')
  assert.equal(L.topicLocatorText(nu), `T-70 (${id})`)
  assert.equal(L.topicSearchKeywords(nu), `t-70 t70 #70 70 ${id} 0000aaaa`)
  assert.equal(L.topicShareText(nu, 'http://127.0.0.1:1/'), `T-70 新话题 (${id})\nhttp://127.0.0.1:1/?topic=${id}`)
})

test('A3 按号 / 按 ID 检索：T-70 / t70 / #70 / 70 / T-070 解析为 70，其余为 0；精准命中排序分 2 / 1 / 0', () => {
  for (const q of ['T-70', 't-70', 'T70', '#70', '70', 'T-070', ' 70 ']) assert.equal(L.parseTopicNumberQuery(q), 70, q)
  for (const q of ['T-0', '0', 'T-', 'abc', 'T-70x', '7 0', '', null, '1234567890']) assert.equal(L.parseTopicNumberQuery(q), 0, String(q))
  assert.equal(L.parseTopicIdQuery('Topic-ABCD'), 'topic-abcd')
  assert.equal(L.parseTopicIdQuery('abcd'), 'abcd')
  assert.equal(L.parseTopicIdQuery('abc'), '')
  assert.equal(L.parseTopicIdQuery('hello'), '')
  const t70 = { id: tid('bbbb0070'), number: 70 }
  assert.equal(L.topicLocatorRank(t70, 'T70'), 2)
  assert.equal(L.topicLocatorRank(t70, 'bbbb'), 1)
  assert.equal(L.topicLocatorRank({ id: tid('aaaa0170'), number: 170 }, '70'), 0)
  assert.equal(L.topicLocatorRank({ id: tid('bbbb0070') }, '70'), 0, 'no number: a number query never ranks')
})

test('A4 故障状态：lastError 优先；缺字段退回尾条系统报错（run_failed / 队列启动失败 / 看门狗中止）；自动换模、运行中、归档不亮红点', () => {
  const le = { error: 'HTTP 500 boom\nstack', errorCode: 'provider_http_500', runId: 'r', sessionId: 's', messageId: 'm9', at: 5 }
  const withField = L.getTopicErrorState({ id: 't', lastError: le, messages: [msg('u', 'user', 1)] })
  assert.equal(withField.source, 'lastError')
  assert.equal(withField.summary, 'HTTP 500 boom')
  assert.equal(withField.key, 'le:m9:5')
  assert.equal(L.topicErrorDetail(withField), 'provider_http_500 · HTTP 500 boom')
  assert.equal(L.getTopicErrorState({ id: 't', lastError: null, messages: [msg('r', 'assistant', 3)] }), null)
  assert.equal(L.getTopicErrorState({ id: 't', lastError: { error: '', errorCode: '' } }), null, 'an empty snapshot is no fault')

  const tail = meta => ({ id: 't', messages: [msg('u', 'user', 1), msg('f', 'system', 2, meta, '执行失败：bad')] })
  const legacy = L.getTopicErrorState(tail({ kind: 'run_failed', errorCode: 'X', error: 'bad' }))
  assert.deepEqual([legacy.source, legacy.errorCode, legacy.key, legacy.messageId], ['message', 'X', 'msg:f', 'f'])
  assert.equal(L.getTopicErrorState(tail({ kind: 'run_failed' })).errorCode, 'run_failed')
  assert.equal(L.getTopicErrorState(tail({ kind: 'queue_launch_failed' })).errorCode, 'queue_launch_failed')
  assert.equal(L.getTopicErrorState(tail({ kind: 'topic.stall.healed' })).errorCode, 'topic.stall.healed')
  assert.equal(L.getTopicErrorState(tail({ kind: 'topic.stall.healed', failover: true })), null, 'automatic model switch is not a fault')
  assert.equal(L.getTopicErrorState(tail({ kind: 'context.compacted' })), null)
  assert.equal(L.getTopicErrorState({ id: 't', messages: [msg('f', 'system', 2, { kind: 'run_failed' }), msg('u', 'user', 3)] }), null, 'a newer message ends the fallback fault')
  assert.equal(L.getTopicErrorState({ id: 't', queuePaused: true, messages: [] }), null, 'a paused queue alone (user stop) is no fault')

  const failed = tail({ kind: 'run_failed', error: 'bad' })
  assert.equal(L.showsTopicErrorMark(failed, { running: false }), true)
  assert.equal(L.showsTopicErrorMark({ ...failed, running: true }), false, 'running keeps the pulse dot')
  assert.equal(L.showsTopicErrorMark(failed, { running: true }), false)
  assert.equal(L.showsTopicErrorMark({ ...failed, archived: true }), false)
  assert.equal(L.showsTopicErrorMark({ id: 't', title: 'ok' }), false)

  const long = L.summarizeTopicError('x'.repeat(500), 20)
  assert.equal(Array.from(long).length, 20)
  assert.ok(long.endsWith('…'))
  assert.equal(L.summarizeTopicError('  first  line \n second'), 'first line')
})

test('A5 排障信息：[T-xx] 标题 | topicId | errorCode | runId | sessionId | 时间 | 摘要；消息字段优先，lastError 补齐同一消息，缺号省前缀，空位写 -', () => {
  const id = tid('0000cccc')
  const topic = { id, title: '构建话题', number: 3, sessionId: 'sess-chief', lastError: { messageId: 'm1', runId: 'run-le', sessionId: 'sess-le', errorCode: 'code-le', error: 'le' } }
  const own = msg('m1', 'system', 1, { kind: 'run_failed', errorCode: 'provider_http_500', error: 'HTTP 500 upstream\nmore', runId: 'run-1', sessionId: 'sess-1' }, '执行失败：HTTP 500 upstream')
  assert.equal(L.buildTopicDiagnostic({ topic, message: own, timeText: '2026-12-17 10:00:00' }),
    `[T-03] 构建话题 | topicId=${id} | errorCode=provider_http_500 | runId=run-1 | sessionId=sess-1 | 2026-12-17 10:00:00 | HTTP 500 upstream`)
  // This kernel's run_failed meta has no runId / sessionId: the same message's lastError fills them.
  const bare = msg('m1', 'system', 1, { kind: 'run_failed', errorCode: 'provider_http_500', error: 'HTTP 500 upstream' })
  assert.match(L.buildTopicDiagnostic({ topic, message: bare }), /errorCode=provider_http_500 \| runId=run-le \| sessionId=sess-le \| - \| HTTP 500 upstream$/)
  // A different message never borrows another fault's ids.
  assert.match(L.buildTopicDiagnostic({ topic, message: { ...bare, id: 'm2' } }), /runId=- \| sessionId=sess-chief \|/)
  const legacy = L.buildTopicDiagnostic({ topic: { id, title: '旧话题' }, message: msg('m3', 'system', 1, { kind: 'run_failed', error: 'boom' }) })
  assert.equal(legacy, `旧话题 | topicId=${id} | errorCode=run_failed | runId=- | sessionId=- | - | boom`)
  assert.doesNotMatch(legacy, NO_PLACEHOLDER)
})

test('A6 地址：withTopicParam 只改 topic 参数，保留其它参数与 hash；空 id 删除参数；无法解析返回空串', () => {
  assert.equal(L.withTopicParam('http://h:1/?todo=td-1&x=1#frag', 'topic-a'), '/?todo=td-1&x=1&topic=topic-a#frag')
  assert.equal(L.withTopicParam('http://h:1/?topic=old&todo=td-1', 'topic-b'), '/?topic=topic-b&todo=td-1')
  assert.equal(L.withTopicParam('http://h:1/?topic=old', ''), '/')
  assert.equal(L.withTopicParam('not a url', 'x'), '')
})

// ---------------------------------------------------------------- B. notifications, ⌘K, inbox, schedules

test('B1 通知：话题新故障发 topic-error（有号标题带 T-xx、缺号不带占位），同一故障只报一次，点击直达话题；归档话题、基线快照与精简行转本页不报', () => {
  const base = { id: 'topic-a', title: '话题A', updatedAt: 1, messages: [msg('u', 'user', 1)] }
  const topicErrors = (a, b) => notifications.collectCompletionEvents(a, b).filter(e => e.kind === 'topic-error')

  const withField = { ...base, number: 5, updatedAt: 2, lastError: { error: 'HTTP 500', errorCode: 'provider_http_500', messageId: 'f1', at: 2 },
    messages: [msg('f1', 'system', 2, { kind: 'run_failed', errorCode: 'provider_http_500' })] }
  const ev = topicErrors({ topics: [{ ...base, number: 5 }] }, { topics: [withField] })
  assert.equal(ev.length, 1)
  assert.deepEqual([ev[0].tone, ev[0].topicId, ev[0].title], ['error', 'topic-a', '话题运行失败：T-05 话题A'])
  assert.match(ev[0].body, /provider_http_500 · HTTP 500/)
  assert.equal(topicErrors({ topics: [withField] }, { topics: [{ ...withField, updatedAt: 3, messages: [...withField.messages, msg('u2', 'user', 3)] }] }).length, 0,
    'the same lastError never repeats, even after a new message')

  const legacyFailed = { ...base, updatedAt: 2, messages: [msg('f2', 'system', 2, { kind: 'run_failed', error: 'boom' })] }
  const lev = topicErrors({ topics: [base] }, { topics: [legacyFailed] })
  assert.equal(lev.length, 1)
  assert.equal(lev[0].title, '话题运行失败：话题A')
  assert.doesNotMatch(JSON.stringify(lev), /T-|undefined/)
  assert.equal(topicErrors({ topics: [legacyFailed] }, { topics: [{ ...legacyFailed, updatedAt: 3 }] }).length, 0)
  assert.equal(notifications.collectCompletionEvents({ topics: [{ ...base, archived: true }] }, { topics: [{ ...legacyFailed, archived: true }] }).length, 0)
  assert.equal(topicErrors({ topics: [base] }, { topics: [{ ...base, updatedAt: 2, queuePaused: true }] }).length, 0, 'a user stop that pauses the queue is no fault')

  // A slim row (messagesWindow 'none': the 「show archived」 page, out-of-page references) has no messages and, without
  // lastError, no fault state. Turning into a page row whose tail is a failure (an archived failed topic restored, a
  // referenced topic entering the page) is no new fault; a real new fault after that still fires exactly once.
  const slim = { id: 'topic-a', title: '话题A', updatedAt: 2, messages: [], messagesOmitted: 0, messagesWindow: 'none' }
  const restored = { ...legacyFailed, messagesWindow: 'tail' }
  assert.equal(topicErrors({ topics: [{ ...slim, archived: true }] }, { topics: [restored] }).length, 0, 'restoring an archived failed topic replays no fault')
  assert.equal(topicErrors({ topics: [{ ...slim, outOfPage: true }] }, { topics: [restored] }).length, 0, 'a referenced topic entering the page replays no fault')
  assert.equal(topicErrors({ topics: [{ ...slim, lastError: null }] }, { topics: [restored] }).length, 0, 'a fault recorded before lastError existed is not replayed')
  const refailed = { ...restored, updatedAt: 3, messages: [msg('f3', 'system', 3, { kind: 'run_failed', error: 'again' })] }
  const slimFlow = notifications.createNotificationCenter()
  slimFlow.ingest({ topics: [{ ...slim, archived: true }], settings: {} })
  assert.deepEqual(slimFlow.ingest({ topics: [restored], settings: {} }).events, [], 'slim -> tail with a failed tail notifies nothing')
  assert.deepEqual(slimFlow.ingest({ topics: [refailed], settings: {} }).events.map(e => e.id), ['topic-error:topic-a:msg:f3'], 'a real new fault fires once')
  assert.deepEqual(slimFlow.ingest({ topics: [{ ...refailed, updatedAt: 4 }], settings: {} }).events, [])
  // With lastError on the slim row (the kernel side) the comparison still runs: the same fault stays quiet, a new one fires.
  const slimWithField = { ...slim, number: 5, lastError: withField.lastError }
  assert.equal(topicErrors({ topics: [slimWithField] }, { topics: [{ ...withField, messagesWindow: 'tail' }] }).length, 0)
  const newer = { ...withField, updatedAt: 3, messagesWindow: 'tail', lastError: { ...withField.lastError, messageId: 'f4', at: 3 } }
  assert.deepEqual(topicErrors({ topics: [slimWithField] }, { topics: [newer] }).map(e => e.id), ['topic-error:topic-a:le:f4:3'])

  const center = notifications.createNotificationCenter()
  assert.deepEqual(center.ingest({ topics: [legacyFailed], settings: {} }).events, [], 'the first snapshot is a baseline')
  center.reset()
  center.ingest({ topics: [base], settings: { notifyBrowser: true } })
  const plan = center.ingest({ topics: [legacyFailed], settings: { notifyBrowser: true } })
  const opened = []
  const toasts = []
  notifications.executeNotificationPlan(plan, {
    notify: (message, tone, event) => toasts.push({ message, tone, kind: event?.kind, topicId: event?.topicId }),
    chime: () => true,
    desktop: ({ onClick }) => { onClick(); return true },
    onOpen: e => opened.push(e.topicId),
  })
  assert.deepEqual(opened, ['topic-a'])
  assert.deepEqual(toasts.map(x => [x.tone, x.kind, x.topicId]), [['error', 'topic-error', 'topic-a']])
})

test('B2 ⌘K：副标题露出 T-xx；T-70 / 70 / #70 / ID 片段把目标话题排第一；缺号时按 ID 仍可直达且无 T- 占位', () => {
  const topics = [
    { id: tid('aaaa0001'), title: '一个包含 70 的标题', number: 1 },
    { id: tid('aaaa0170'), title: '一百七十', number: 170 },
    { id: tid('bbbb0070'), title: '目标', number: 70 },
    { id: tid('cccc0000'), title: '旧话题' },
  ]
  const actions = palette.buildPaletteCommands({ topics, activeTopic: topics[0] })
  const item = id => actions.find(a => a.id === `topic:${id}`)
  assert.equal(item(tid('bbbb0070')).subtitle, 'T-70')
  assert.match(item(tid('aaaa0001')).subtitle, /^T-01 · /)
  assert.equal(item(tid('cccc0000')).subtitle, '')
  for (const q of ['T-70', 't70', '#70', '70', 'topic-bbbb', 'bbbb0070']) {
    assert.equal(palette.filterPaletteCommands(actions, q)[0]?.topicId, tid('bbbb0070'), q)
  }
  assert.equal(palette.filterPaletteCommands(actions, 'cccc0000')[0]?.topicId, tid('cccc0000'), 'id search without a number')
  const legacy = palette.buildPaletteCommands({ topics: topics.map(({ number, ...t }) => t) })
  assert.ok(legacy.filter(a => a.kind === 'select-topic').every(a => !/T-/.test(`${a.subtitle} ${a.keywords}`)))
  assert.equal(palette.filterPaletteCommands(legacy, 'bbbb0070')[0]?.topicId, tid('bbbb0070'))
  assert.equal(palette.filterPaletteCommands(legacy, '首页').length, 0)
})

test('B3 收件箱与定时目标带 T-xx；缺号退回原标题，不重复加前缀', () => {
  const items = collectPendingApprovals({ topics: [
    { id: 't1', title: '要拍板', number: 3, waiting: { title: 'q' } },
    { id: 't2', title: '旧话题', waiting: { title: 'q' } },
    { id: 't3', title: '', number: 4, waiting: { title: 'q' } },
  ] })
  assert.deepEqual(items.map(i => i.title).sort(), ['T-03 要拍板', 'T-04 未命名话题', '旧话题'])
  const topics = [{ id: 'tp', title: '唤醒话题', number: 12 }, { id: 'tq', title: '无号' }]
  assert.equal(scheduleTargetView({ target: 'topic', topicId: 'tp', targetName: '唤醒话题' }, { topics }).name, 'T-12 唤醒话题')
  assert.equal(scheduleTargetView({ target: 'topic', topicId: 'tp', targetName: 'T-12 唤醒话题' }, { topics }).name, 'T-12 唤醒话题')
  assert.equal(scheduleTargetView({ target: 'topic', topicId: 'tp' }, { topics }).name, 'T-12 唤醒话题')
  assert.equal(scheduleTargetView({ target: 'topic', topicId: 'tq', targetName: '无号' }, { topics }).name, '无号')
  assert.equal(scheduleTargetView({ target: 'topic', topicId: 'gone', targetName: '' }, { topics }).name, 'gone')
  assert.equal(scheduleTargetView({ target: 'card', todoId: 'td', targetName: '#7 卡' }, { topics }).name, '#7 卡')
})

// ---------------------------------------------------------------- C. wiring guards

function sliceBetween(source, start, end) {
  const a = source.indexOf(start)
  assert.ok(a >= 0, `missing ${start}`)
  const b = source.indexOf(end, a + start.length)
  assert.ok(b > a, `missing ${end} after ${start}`)
  return source.slice(a, b)
}

test('C1 接线：编号徽标在聊天头 .ic-chat-header、全局顶栏零编号；?topic= 同步只 replaceState 不改 view；命令面板沿用三参 actionIcon', () => {
  const app = read('frontend/src/App.jsx')
  const topbar = sliceBetween(app, '<header className="ic-topbar">', '</header>')
  assert.doesNotMatch(topbar, /topicCode|ic-topic-code|chat-topic-code|topic-locator/, 'no topic number in the global top bar')
  const sync = sliceBetween(app, 'const urlTopicId = activeTopic?.id', '}, [urlTopicId])')
  assert.match(sync, /window\.history\.replaceState\(window\.history\.state, '', next\)/)
  assert.match(sync, /withTopicParam\(window\.location\.href, urlTopicId\)/)
  assert.doesNotMatch(sync, /setView|setActiveView|pushState|setActiveTopicId/, 'the address sync never switches views or topics')
  assert.match(app, /data-testid="toast-open-topic"/)

  const wb = read('frontend/src/components/WorkbenchView.jsx')
  const header = sliceBetween(wb, '<div className="ic-chat-header" data-testid="chat-header">', '<div className="ic-chat-header-actions">')
  assert.match(header, /data-testid="chat-topic-code"/, 'number chip inside the chat header title area')
  assert.match(wb, /data-testid="topic-error-copy-diagnostic"/)

  const cp = read('frontend/src/components/CommandPalette.jsx')
  assert.match(cp, /function actionIcon\(item, resolvedTheme, projectsById\)/)
  assert.match(cp, /actionIcon\(item, resolvedTheme, projectsById\)\}/)
  assert.match(cp, /NoSearchIllustration/)
  assert.match(cp, /data-testid=\{`cmd-topic-hit-\$\{tp\.id\}`\}/)

  const sb = read('frontend/src/components/Sidebar.jsx')
  assert.match(sb, /data-testid="topic-ctx-copy-locator"/)
  assert.match(sb, /const height = 248 \/\/ 6 items/)
  assert.match(sb, /data-topic-error=\{errMark \? 'true' : undefined\}/)
  assert.match(read('frontend/src/components/SchedulesView.jsx'), /className="[^"]*\bic-empty-state\b[^"]*" data-testid="schedules-empty"/, 'schedules empty state untouched')
  assert.match(read('frontend/src/components/SchedulesView.jsx'), /t\.optionLabel \|\| topicDisplayTitle\(t\)/, 'schedules topic select preserves optionLabel and formats number')
  assert.match(read('frontend/src/lib/notifications.js'), /kind: 'topic-error'/)
})

test('C2 样式：整块位于 k170 之后、移动端触控目标块之前的顶层（不嵌进任何 @media）；只用语义变量，字号 >= 12px', () => {
  const css = read('frontend/src/styles/app.css')
  const start = css.indexOf(' * Topic numbers (T-xx) and the failed-topic locator')
  const k170 = css.indexOf(' * k170 Project custom avatar')
  const k81 = css.indexOf(' * #81 Mobile touch targets')
  assert.ok(k170 > 0 && start > k170 && k81 > start, 'k170 < this block < #81')
  const head = css.lastIndexOf('/* ====', start)
  let depth = 0
  for (const ch of css.slice(0, head)) depth += ch === '{' ? 1 : ch === '}' ? -1 : 0
  assert.equal(depth, 0, 'the block starts at the top level, outside every @media')
  const block = css.slice(head, css.lastIndexOf('/* ====', k81))
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'tokens only, comments included')
  assert.doesNotMatch(block, /transition\s*:\s*all\b|@keyframes|!important/)
  for (const m of block.matchAll(/font-size:\s*([^;]+);/g)) assert.match(m[1], /^var\(--fs-(xs|sm|base)\)$/, m[0])
  for (const sel of ['.ic-topic-code', '.ic-topic-err-mark', '.ic-chat-header .ic-topic-code-badge', '.ic-msg-meta .ic-copy-diagnostic', '.ic-toast > .ic-toast-open']) {
    assert.ok(block.includes(sel), sel)
  }
  assert.doesNotMatch(block, /\.ic-topbar/, 'nothing styled into the global top bar')
  assert.match(read('web/dist/app.css'), /\.ic-topic-code-badge/, 'shipped in web/dist')
})

test('C3 i18n：topicLocator.* 中英成对、参数一致、英文无中文', () => {
  const keys = Object.keys(zh).filter(k => k.startsWith('topicLocator.')).sort()
  assert.deepEqual(keys, Object.keys(en).filter(k => k.startsWith('topicLocator.')).sort())
  assert.equal(keys.length, 15)
  const params = s => (s.match(/\{\w+\}/g) || []).sort()
  for (const k of keys) {
    assert.deepEqual(params(zh[k]), params(en[k]), k)
    assert.doesNotMatch(en[k], /\p{Script=Han}/u, k)
  }
})

// ---------------------------------------------------------------- D. real Chromium

// An engine that never answers: no turn ever completes, so the fixtures below stay as written.
const silentAdapter = () => ({
  onUpdate() { return () => {} },
  async createSession({ sessionId }) { return { sessionId } },
  prompt() { return new Promise(() => {}) },
  async cancel() {},
})

function pageHooks() {
  window.__copied = []
  window.__errors = []
  try {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async t => { window.__copied.push(String(t)) } } })
  } catch {}
  addEventListener('error', e => window.__errors.push(String(e.message || e)))
  addEventListener('unhandledrejection', e => window.__errors.push(String(e.reason?.message || e.reason)))
  const original = console.error.bind(console)
  console.error = (...args) => { window.__errors.push(args.map(String).join(' ')); original(...args) }
  if (!localStorage.getItem('infinite-code:locale')) localStorage.setItem('infinite-code:locale', 'zh')
  localStorage.setItem('infinite-code:welcome-seen', '1')
  sessionStorage.setItem('infinite-code:welcome-seen', '1')
}

async function sidebarProbe() {
  await document.fonts.ready
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
  const aside = document.querySelector('.ic-sidebar')?.getBoundingClientRect()
  return [...document.querySelectorAll('.ic-sidebar .ic-topic-row')].map(row => {
    const code = row.querySelector('.ic-topic-code')
    const label = row.querySelector('.ic-nav-item-label')?.getBoundingClientRect()
    const mark = row.querySelector('.ic-topic-err-mark')
    const slot = row.querySelector('.ic-sb-icon')?.getBoundingClientRect()
    const m = mark?.getBoundingClientRect()
    const c = code?.getBoundingClientRect()
    const rr = row.getBoundingClientRect()
    const line = row.querySelector('.ic-topic-row-line')
    return {
      id: row.getAttribute('data-testid')?.replace('topic-row-', ''),
      code: code?.textContent || '',
      codeFont: code ? parseFloat(getComputedStyle(code).fontSize) : 0,
      codeBeforeLabel: !c || !label || c.right <= label.left + 0.5,
      error: row.getAttribute('data-topic-error') === 'true',
      markTitle: mark?.getAttribute('title') || '',
      markShown: !!(m && m.width >= 6 && m.height >= 6),
      markInSlot: !!(m && slot && slot.width > 0 && m.left + m.width / 2 >= slot.left - 0.5 && m.left + m.width / 2 <= slot.right + 0.5
        && Math.abs((m.top + m.height / 2) - (slot.top + slot.height / 2)) <= 1),
      markColor: mark ? getComputedStyle(mark).backgroundColor : '',
      rightInside: !aside || rr.right <= aside.right + 0.5,
      overflow: row.scrollWidth > row.clientWidth + 0.5 || (line ? line.scrollWidth > line.clientWidth + 0.5 : false),
    }
  })
}

// Error bubble meta row: every item on one line (no per-character wrap), nothing clipped.
const META_ROW = `(() => { const row = document.querySelector('[data-testid="topic-error-message"] .ic-msg-meta'); const kids = [...row.children]
  return kids.map(k => ({ tag: k.tagName + '.' + k.className, rects: k.getClientRects().length, h: Math.round(k.getBoundingClientRect().height),
    lh: parseFloat(getComputedStyle(k).lineHeight) || 18, clip: k.scrollWidth > k.clientWidth + 0.5 })) })()`
const metaOk = list => ({ oneLine: list.every(k => k.rects === 1 && (k.tag.startsWith('BUTTON') || k.h <= k.lh * 1.5)), clipped: list.filter(k => k.clip).length })

renderTest('D 真渲染：与 #201 真实内核联调（编号 / 红点 / 轨道浮层 / 聊天头徽标 / 排障复制 / 右键分享 / ⌘K 按号直跳归档话题 / 故障弹窗查看 / ?topic= 同步）；缺字段降级（零编号零报错、红点与排障照常）；360/390 移动端 40px 热区与零溢出', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 110000,
}, async (signal, t) => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-topic-locator-')
  let web, browser, page, core, runtime
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  const report = { capturedAt: new Date().toISOString(), scenarios: {} }
  try {
    runtime = createSessionRuntime({ dataDir: root, log: {}, adapter: silentAdapter() })
    core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
    await core.startupRecovery
    core.db.updateSettings({ onboardingCompleted: true })
    const ids = []
    for (const title of ['第一个话题', '出错的话题', '第三个话题']) {
      const created = (await core.dispatchRpc('create-topic', { title })).topic
      ids.push(created.id)
    }
    // Verify real #201 kernel assigned permanent sequential numbers 1, 2, 3.
    assert.deepEqual(ids.map(id => core.db.getTopic(id)?.number), [1, 2, 3], 'real #201 kernel topic numbers')
    // Record a failed turn + real #201 lastError snapshot on topic 2.
    const failMsg = core.db.appendTopicMessage(ids[1], { role: 'system', content: '执行失败：HTTP 500 upstream',
      meta: { kind: 'run_failed', error: 'HTTP 500 upstream', errorCode: 'provider_http_500' } })
    core.db.setTopicLastError(ids[1], {
      error: 'HTTP 500 upstream', errorCode: 'provider_http_500',
      runId: 'run-locator', sessionId: 'sess-locator', messageId: failMsg.id, at: failMsg.createdAt,
    })

    // withFields = true: real #201 kernel untouched (number, lastError, search-workspace number hits).
    // withFields = false: RPC boundary strips topic.number & topic.lastError to test legacy-kernel degradation.
    const topicIdSet = new Set(ids)
    let withFields = true
    const stripTopicFields = value => {
      if (Array.isArray(value)) { value.forEach(stripTopicFields); return }
      if (!value || typeof value !== 'object') return
      if (typeof value.id === 'string' && topicIdSet.has(value.id)) {
        delete value.number
        delete value.lastError
      }
      for (const v of Object.values(value)) stripTopicFields(v)
    }
    const kernelSide = Object.create(core)
    kernelSide.dispatchRpc = async (name, input, opts) => {
      const out = await core.dispatchRpc(name, input, opts)
      if (withFields || !out || typeof out !== 'object') return out
      const copy = JSON.parse(JSON.stringify(out))
      stripTopicFields(copy)
      return copy
    }
    web = createStandaloneServer({ core: kernelSide, runtime })
    const { port } = await web.listen(0)
    const base = `http://127.0.0.1:${port}`

    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    const wait = (expr, what = expr) => waitFor(() => evaluate(expr), what)
    const sel = s => JSON.stringify(s)
    const urlTopic = `new URLSearchParams(location.search).get('topic')`
    const shot = async (name, data) => {
      if (data !== undefined) report.scenarios[name] = data
      if (!evidenceDir) return
      mkdirSync(evidenceDir, { recursive: true })
      const { data: b64 } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidenceDir, `${name}.png`), Buffer.from(b64, 'base64'))
    }
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageHooks})();` })
    const desktop = () => send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    const open = async query => {
      await send('Page.navigate', { url: `${base}/?${query}` })
      await wait(`!!document.querySelector('.ic-shell[data-ic-ready="true"] .ic-sidebar .ic-topic-row')`, `ready ${query}`)
    }
    const openPalette = async text => {
      await evaluate(`document.querySelector('[data-testid="topbar-search-trigger"]').click()`)
      await wait(`document.activeElement?.tagName === 'INPUT' && !!document.activeElement.closest('[data-testid="command-palette"]')`, 'palette input')
      await send('Input.insertText', { text })
    }
    const closePalette = async () => {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await wait(`!document.querySelector('[data-testid="command-palette"]')`, 'palette closed')
    }
    const errorsSoFar = () => evaluate('window.__errors.slice()')

    // ---------- 1. with real #201 fields
    await desktop()
    await open(`theme=light&keep=1&topic=${ids[0]}`)
    await wait(`!!document.querySelector('[data-testid="topic-error-${ids[1]}"]')`, 'red mark')
    let rows = await evaluate(`(${sidebarProbe})()`)
    const row = id => rows.find(r => r.id === id)
    assert.deepEqual(ids.map(id => row(id)?.code), ['T-01', 'T-02', 'T-03'], JSON.stringify(rows))
    assert.ok(rows.every(r => r.codeFont >= 12 && r.codeBeforeLabel && r.rightInside), JSON.stringify(rows))
    assert.equal(row(ids[1]).error, true)
    assert.ok(row(ids[1]).markShown && row(ids[1]).markInSlot, JSON.stringify(row(ids[1])))
    assert.match(row(ids[1]).markTitle, /provider_http_500 · HTTP 500 upstream/)
    assert.notEqual(row(ids[1]).markColor, 'rgba(0, 0, 0, 0)')
    assert.equal(row(ids[0]).error, false)
    assert.ok(rows.every(r => !r.overflow), 'no row overflow at 252px ' + JSON.stringify(rows))
    const topbarCodeCount = await evaluate(`document.querySelectorAll('.ic-topbar .ic-topic-code, .ic-topbar .ic-topic-code-badge, .ic-topbar [data-testid="chat-topic-code"]').length`)
    assert.equal(topbarCodeCount, 0, 'never in the global top bar')

    // ?topic= follows the active topic through replaceState: other parameters kept, no history entry, same view panel
    await wait(`${urlTopic} === ${sel(ids[0])}`, 'initial url')
    const histLen = await evaluate('history.length')
    await evaluate(`window.__panel = document.querySelector('.ic-view-panel'); true`)
    await evaluate(`document.querySelector('[data-testid="topic-row-${ids[1]}"]').click()`)
    await wait(`${urlTopic} === ${sel(ids[1])}`, 'url follows the click')
    assert.equal(await evaluate(`new URLSearchParams(location.search).get('keep') + '|' + new URLSearchParams(location.search).get('theme')`), '1|light')
    assert.equal(await evaluate('history.length'), histLen, 'replaceState, not pushState')
    assert.equal(await evaluate(`document.querySelector('.ic-view-panel') === window.__panel && window.__panel.dataset.viewPanel === 'workbench'`), true, 'view untouched, panel not remounted')

    // chat header chip (never the top bar): copies 「T-02 (id)」
    await wait(`document.querySelector('.ic-chat-header [data-testid="chat-topic-code"]')?.textContent === 'T-02'`, 'header chip')
    assert.ok(await evaluate(`document.querySelector('[data-testid="chat-topic-code"]').title.includes(${sel(ids[1])})`))
    assert.ok(await evaluate(`parseFloat(getComputedStyle(document.querySelector('[data-testid="chat-topic-code"]')).fontSize) >= 12`))
    await evaluate(`document.querySelector('[data-testid="chat-topic-code"]').click()`)
    await wait(`window.__copied.includes(${sel(`T-02 (${ids[1]})`)})`, 'chip copied')

    // error bubble: copy diagnostics (runId / sessionId come from real #201 lastError of the same message)
    await wait(`!!document.querySelector('[data-testid="topic-error-message"] [data-testid="topic-error-copy-diagnostic"]')`, 'diagnostics button')
    await evaluate(`document.querySelector('[data-testid="topic-error-copy-diagnostic"]').click()`)
    const diagHead = `[T-02] 出错的话题 | topicId=${ids[1]} | errorCode=provider_http_500 | runId=run-locator | sessionId=sess-locator | `
    await wait(`window.__copied.some(x => x.startsWith(${sel(diagHead)}) && x.endsWith('| HTTP 500 upstream'))`, 'diagnostics copied')
    const deskMeta = await evaluate(META_ROW)
    assert.deepEqual(metaOk(deskMeta), { oneLine: true, clipped: 0 }, JSON.stringify(deskMeta))
    await shot('01-desktop-1440-light-zh-fault', { rows, topbarCodeCount, deskMeta, copiedCount: await evaluate('window.__copied.length') })

    // collapsed rail flyout: topic numbers and red dot replace topic icon
    await evaluate(`document.querySelector('.ic-sb-toggle').click()`)
    await wait(`!!document.querySelector('.ic-sidebar.is-rail')`, 'rail mode')
    await evaluate(`document.querySelector('.ic-sidebar.is-rail [data-rail-menu="topics"]').click()`)
    await wait(`!!document.querySelector('[data-testid="rail-topic-${ids[1]}"] [data-testid="rail-topic-error-${ids[1]}"]')`, 'rail flyout error dot')
    const railRow = await evaluate(`(() => {
      const el = document.querySelector('[data-testid="rail-topic-${ids[1]}"]')
      const dot = el.querySelector('[data-testid="rail-topic-error-${ids[1]}"]')
      const code = el.querySelector('.ic-topic-code')?.textContent || ''
      const dr = dot.getBoundingClientRect()
      return { code, dotW: Math.round(dr.width), dotH: Math.round(dr.height), title: dot.getAttribute('title') || '' }
    })()`)
    assert.equal(railRow.code, 'T-02')
    assert.ok(railRow.dotW >= 6 && railRow.dotH >= 6)
    assert.match(railRow.title, /provider_http_500/)
    await shot('02-desktop-1440-rail-flyout', railRow)
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await evaluate(`document.querySelector('.ic-sb-toggle').click()`)
    await wait(`!document.querySelector('.ic-sidebar.is-rail')`, 'expanded again')

    // right-click near the bottom edge: the menu stays inside the viewport and copies number + link
    await evaluate(`(() => { const el = document.querySelector('[data-testid="topic-row-${ids[2]}"]'); const r = el.getBoundingClientRect()
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 30, clientY: innerHeight - 20 })) })()`)
    await wait(`!!document.querySelector('[data-testid="topic-ctx-copy-locator"]')`, 'context menu')
    const menu = await evaluate(`(() => { const r = document.querySelector('[data-testid="topic-ctx-menu"]').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, h: innerHeight } })()`)
    assert.ok(menu.top >= 0 && menu.bottom <= menu.h, JSON.stringify(menu))
    assert.equal(await evaluate(`document.querySelector('[data-testid="topic-ctx-copy-locator"] .ic-topic-code')?.textContent`), 'T-03')
    await shot('03-desktop-1440-ctx-menu', menu)
    await evaluate(`document.querySelector('[data-testid="topic-ctx-copy-locator"]').click()`)
    await wait(`window.__copied.includes(${sel(`T-03 第三个话题 (${ids[2]})\n${base}/?topic=${ids[2]}`)})`, 'share copied')

    // ⌘K: a local topic by number comes first; an archived topic is reached by number through real #201 workspace search
    await openPalette('T-03')
    await wait(`(() => { const first = document.querySelector('[data-testid="command-palette"] .ic-cmd-item'); return !!first && first.textContent.includes('第三个话题') && first.textContent.includes('T-03') })()`, 'local number hit first')
    await closePalette()
    await core.dispatchRpc('archive-topic', { topicId: ids[0], archived: true })
    await wait(`!document.querySelector('[data-testid="topic-row-${ids[0]}"]')`, 'archived row leaves the list')
    await openPalette('T-01')
    await wait(`!!document.querySelector('[data-testid="cmd-topic-hit-${ids[0]}"] .ic-topic-code')`, 'archived hit')
    const hit = await evaluate(`document.querySelector('[data-testid="cmd-topic-hit-${ids[0]}"]').textContent`)
    assert.match(hit, /T-01.*第一个话题.*已归档/)
    await shot('04-desktop-1440-palette-archived', { hit })
    await evaluate(`document.querySelector('[data-testid="cmd-topic-hit-${ids[0]}"]').click()`)
    await wait(`${urlTopic} === ${sel(ids[0])} && document.querySelector('[data-testid="chat-topic-code"]')?.textContent === 'T-01'`, 'jumped to archived T-01')

    // a new fault while the page is open (real #201 lastError + #188 delta sync): error toast 「T-03 title」 + 「查看」
    const fail3 = core.db.appendTopicMessage(ids[2], { role: 'system', content: '执行失败：quota exceeded',
      meta: { kind: 'run_failed', error: 'quota exceeded', errorCode: 'provider_quota_exceeded' } })
    core.db.setTopicLastError(ids[2], {
      error: 'quota exceeded', errorCode: 'provider_quota_exceeded',
      runId: 'run-3', sessionId: 'sess-3', messageId: fail3.id, at: fail3.createdAt,
    })
    web.broadcast({ type: 'core.topic.message', data: { topicId: ids[2] } })
    const toastSel = `[...document.querySelectorAll('.ic-toast.error')].find(x => x.textContent.includes('T-03 第三个话题') && x.querySelector('[data-testid="toast-open-topic"]'))`
    await wait(`!!${toastSel}`, 'failure toast')
    const toastText = await evaluate(`${toastSel}.textContent`)
    assert.match(toastText, /话题运行失败：T-03 第三个话题 · provider_quota_exceeded · quota exceeded/)
    await shot('05-desktop-1440-fault-toast', { toastText })
    await evaluate(`${toastSel}.querySelector('[data-testid="toast-open-topic"]').click()`)
    await wait(`${urlTopic} === ${sel(ids[2])} && document.querySelector('[data-testid="chat-topic-code"]')?.textContent === 'T-03'`, 'toast opened T-03')
    await wait(`!!document.querySelector('[data-testid="topic-error-${ids[2]}"]') && !!document.querySelector('[data-testid="topic-error-${ids[1]}"]')`, 'both faults marked')
    assert.deepEqual(await errorsSoFar(), [], 'no page errors with the fields')

    // opened without ?topic=: the default topic leaves the address untouched until the user switches
    await open('theme=light&plain=1')
    await wait(`!!document.querySelector('[data-testid="chat-topic-code"]')`, 'plain url chip')
    await new Promise(r => setTimeout(r, 300))
    assert.equal(await evaluate('location.search'), '?theme=light&plain=1', 'default topic does not rewrite the URL')
    const other = await evaluate(`[...document.querySelectorAll('.ic-sidebar .ic-topic-row:not(.active)')][0]?.getAttribute('data-testid')?.replace('topic-row-', '')`)
    assert.ok(other)
    await evaluate(`document.querySelector('[data-testid="topic-row-${other}"]').click()`)
    await wait(`location.search === ${sel(`?theme=light&plain=1&topic=${other}`)}`, 'switch writes ?topic=')

    // 1440 dark + English locale check (evidence + i18n render verification)
    if (evidenceDir) {
      await open(`theme=dark&topic=${ids[1]}`)
      await evaluate(`localStorage.setItem('infinite-code:locale', 'en')`)
      await open(`theme=dark&topic=${ids[1]}`)
      await wait(`document.querySelector('[data-testid="topic-error-copy-diagnostic"]')?.textContent?.includes('Copy diagnostics')`, 'en diagnostics button')
      await shot('06-desktop-1440-dark-en', {
        diagBtn: await evaluate(`document.querySelector('[data-testid="topic-error-copy-diagnostic"]').textContent`),
        chipTitle: await evaluate(`document.querySelector('[data-testid="chat-topic-code"]').title`),
      })
      await evaluate(`localStorage.setItem('infinite-code:locale', 'zh')`)
    }

    // 360px phone: zero horizontal overflow on page, chat header and drawer rows; 40px ::after hit area on badge; mark keeps its slot
    await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 2, mobile: true })
    await open(`theme=light&topic=${ids[1]}`)
    await wait(`document.querySelector('[data-testid="chat-topic-code"]')?.textContent === 'T-02' && !!document.querySelector('[data-testid="topic-error-copy-diagnostic"]')`, 'phone chat')
    await new Promise(r => setTimeout(r, 300))
    const phone = await evaluate(`(() => {
      const h = document.querySelector('.ic-chat-header')
      const el = document.querySelector('[data-testid="chat-topic-code"]')
      const b = el.getBoundingClientRect()
      const hit = getComputedStyle(el, '::after')
      return {
        doc: document.documentElement.scrollWidth - innerWidth,
        header: h.scrollWidth - h.clientWidth,
        chipInside: b.left >= 0 && b.right <= innerWidth,
        hitWidth: parseFloat(hit.width) || 0,
        hitHeight: parseFloat(hit.height) || 0,
      }
    })()`)
    assert.deepEqual(phone, { doc: 0, header: 0, chipInside: true, hitWidth: 40, hitHeight: 40 })
    const phoneMeta = await evaluate(META_ROW)
    assert.deepEqual(metaOk(phoneMeta), { oneLine: true, clipped: 0 }, JSON.stringify(phoneMeta))
    await shot('07-phone-360-light-zh-chat', { phone, phoneMeta })
    await evaluate(`document.querySelector('.ic-mobile-menu-btn').click()`)
    await wait(`(() => { const r = document.querySelector('[data-testid="topic-row-${ids[1]}"]')?.getBoundingClientRect(); return !!r && r.left >= 0 && r.right <= innerWidth })()`, 'drawer open')
    await new Promise(r => setTimeout(r, 400))
    rows = await evaluate(`(${sidebarProbe})()`)
    assert.ok(rows.every(r => !r.overflow && r.rightInside), 'phone rows ' + JSON.stringify(rows))
    const phoneRow = rows.find(r => r.id === ids[1])
    assert.ok(phoneRow?.markShown && phoneRow.markInSlot && phoneRow.code === 'T-02', JSON.stringify(phoneRow))
    await shot('08-phone-360-light-zh-drawer', { phoneRow })
    assert.deepEqual(await errorsSoFar(), [], 'no page errors on the phone')

    // 390px phone dark English evidence
    if (evidenceDir) {
      await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
      await evaluate(`localStorage.setItem('infinite-code:locale', 'en')`)
      await open(`theme=dark&topic=${ids[1]}`)
      await wait(`document.querySelector('[data-testid="chat-topic-code"]')?.textContent === 'T-02'`, '390 dark en')
      const phone390 = await evaluate(`(() => {
        const h = document.querySelector('.ic-chat-header')
        const el = document.querySelector('[data-testid="chat-topic-code"]')
        const b = el.getBoundingClientRect()
        const hit = getComputedStyle(el, '::after')
        return { doc: document.documentElement.scrollWidth - innerWidth, header: h.scrollWidth - h.clientWidth,
          chipInside: b.left >= 0 && b.right <= innerWidth, hitWidth: parseFloat(hit.width) || 0, hitHeight: parseFloat(hit.height) || 0 }
      })()`)
      assert.deepEqual(phone390, { doc: 0, header: 0, chipInside: true, hitWidth: 40, hitHeight: 40 })
      await shot('09-phone-390-dark-en-chat', phone390)
      await evaluate(`localStorage.setItem('infinite-code:locale', 'zh')`)
    }

    // ---------- 2. without the fields (older kernel without #201)
    withFields = false
    await desktop()
    await open(`theme=light&topic=${ids[1]}`)
    await wait(`!!document.querySelector('[data-testid="topic-error-${ids[1]}"]')`, 'legacy red mark from the tail message')
    rows = await evaluate(`(${sidebarProbe})()`)
    assert.ok(rows.every(r => r.code === '' && !r.overflow), JSON.stringify(rows))
    assert.match(rows.find(r => r.id === ids[1]).markTitle, /provider_http_500 · HTTP 500 upstream/)
    assert.ok(rows.find(r => r.id === ids[1]).markShown)
    assert.equal(await evaluate(`document.querySelectorAll('.ic-topic-code, .ic-topic-code-badge').length`), 0, 'no number anywhere')
    assert.doesNotMatch(await evaluate('document.body.innerText'), /T-undefined|T-00|T-NaN/)
    await wait(`!!document.querySelector('[data-testid="topic-error-copy-diagnostic"]')`, 'legacy diagnostics button')
    await evaluate(`document.querySelector('[data-testid="topic-error-copy-diagnostic"]').click()`)
    const legacyHead = `出错的话题 | topicId=${ids[1]} | errorCode=provider_http_500 | runId=- | sessionId=`
    await wait(`window.__copied.some(x => x.startsWith(${sel(legacyHead)}) && x.endsWith('| HTTP 500 upstream'))`, 'legacy diagnostics copied')
    await shot('10-desktop-1440-legacy-degraded', { rows, codeCount: 0 })
    await evaluate(`(() => { const el = document.querySelector('[data-testid="topic-row-${ids[2]}"]'); const r = el.getBoundingClientRect()
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 30, clientY: r.top + 10 })) })()`)
    await wait(`!!document.querySelector('[data-testid="topic-ctx-copy-locator"]')`, 'legacy context menu')
    assert.equal(await evaluate(`!!document.querySelector('[data-testid="topic-ctx-copy-locator"] .ic-topic-code')`), false)
    await evaluate(`document.querySelector('[data-testid="topic-ctx-copy-locator"]').click()`)
    await wait(`window.__copied.includes(${sel(`第三个话题 (${ids[2]})\n${base}/?topic=${ids[2]}`)})`, 'legacy share copied')
    await evaluate(`document.querySelector('[data-testid="topic-row-${ids[2]}"]').click()`)
    await wait(`${urlTopic} === ${sel(ids[2])}`, 'legacy url sync')
    // ⌘K by id fragment still works without numbers
    const hex = ids[1].replace(/^topic-/, '')
    await openPalette(hex)
    await wait(`(() => { const first = document.querySelector('[data-testid="command-palette"] .ic-cmd-item'); return !!first && first.textContent.includes('出错的话题') && !/T-/.test(first.textContent) })()`, 'legacy id hit first')
    await closePalette()
    // a new fault toast without a number
    core.db.appendTopicMessage(ids[1], { role: 'system', content: '执行失败：again', meta: { kind: 'run_failed', error: 'again', errorCode: 'provider_http_502' } })
    web.broadcast({ type: 'core.topic.message', data: { topicId: ids[1] } })
    const legacyToast = `[...document.querySelectorAll('.ic-toast.error')].find(x => x.textContent.includes('话题运行失败：出错的话题') && x.querySelector('[data-testid="toast-open-topic"]'))`
    await wait(`!!${legacyToast}`, 'legacy failure toast')
    assert.doesNotMatch(await evaluate(`${legacyToast}.textContent`), /T-/)
    await evaluate(`${legacyToast}.querySelector('[data-testid="toast-open-topic"]').click()`)
    await wait(`${urlTopic} === ${sel(ids[1])}`, 'legacy toast opened the topic')
    assert.deepEqual(await errorsSoFar(), [], 'zero page errors without the fields')

    if (evidenceDir) {
      report.pageErrors = await errorsSoFar()
      writeFileSync(join(evidenceDir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    }
  } catch (err) {
    if (page) t.diagnostic(await page.evaluate('document.body.innerText.slice(0, 650)').catch(() => ''))
    throw err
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
