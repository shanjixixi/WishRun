// @tier render @area cards topics
// PR #49: only the chat can fold an open decision. The Wish Desk still owns the answer.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { en } from '../frontend/src/lib/i18n/en.js'
import { zh } from '../frontend/src/lib/i18n/zh.js'
import { WAITING_FOLD_KEY, isWaitingFolded, waitingInstanceKey, writeWaitingFolded } from '../frontend/src/lib/waiting-card.js'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { waitCssSettled } from './helpers/deterministic.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { openWithPreferences, useWideFont } from './helpers/render-matrix.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const read = path => readFileSync(new URL('../frontend/src/' + path, import.meta.url), 'utf8')
const QUESTIONS = [
  { prompt: '是否保留观测记录？', options: ['保留', '删除'] },
  { prompt: '何时迁移？', options: [{ id: 'later', label: '稍后' }, '现在'] },
]

function store() {
  const entries = new Map()
  return { getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value) }
}

test('同话题的同一版决策才复用收起状态，逐项改动和只改第二题都产生新键', () => {
  const waiting = {
    askedAt: 123, offerId: 'v1', revision: 1, title: '迁移收藏？', why: '旧版索引不兼容',
    options: [{ id: 'move', label: '迁移' }], questions: QUESTIONS,
  }
  const key = waitingInstanceKey('tp-1', waiting)
  const storage = store()
  assert.match(key, /^tp-1:[0-9a-z]+$/)
  assert.equal(isWaitingFolded(key, storage), false)
  assert.equal(writeWaitingFolded(key, true, storage), true)
  assert.equal(isWaitingFolded(key, storage), true)
  assert.deepEqual(JSON.parse(storage.getItem(WAITING_FOLD_KEY)), [key], 'no question text stored')
  assert.equal(waitingInstanceKey('tp-1', {
    ...waiting, options: [{ label: '迁移', id: 'move' }],
    questions: QUESTIONS.map(q => ({ options: q.options, prompt: q.prompt })),
  }), key)
  for (const change of [
    { askedAt: 124 }, { offerId: 'v2' }, { revision: 2 }, { title: '新问题' }, { why: '新理由' },
    { summary: '新摘要' }, { options: ['保留'] },
    { questions: [QUESTIONS[0], { ...QUESTIONS[1], prompt: '何时上线？' }] },
    { questions: [QUESTIONS[0], { ...QUESTIONS[1], options: [{ id: 'later', label: '明天' }, '现在'] }] },
  ]) {
    const revised = waitingInstanceKey('tp-1', { ...waiting, ...change })
    assert.notEqual(revised, key, JSON.stringify(change))
    assert.equal(isWaitingFolded(revised, storage), false)
  }
  assert.notEqual(waitingInstanceKey('tp-2', waiting), key)
  for (const [id, q] of [['', waiting], [undefined, waiting], ['tp-1', null], ['tp-1', 'text']]) {
    assert.equal(waitingInstanceKey(id, q), '')
  }
  assert.equal(writeWaitingFolded('', true, storage), false)
  assert.equal(writeWaitingFolded(key, false, storage), false)
  assert.equal(isWaitingFolded(key, storage), false)
})

test('每个标签页最多保留 50 项，重复收起不改变淘汰顺序', () => {
  assert.equal(WAITING_FOLD_KEY, 'infinite-code:waiting-folded')
  const storage = store()
  for (let i = 0; i < 50; i++) writeWaitingFolded('tp:' + i, true, storage)
  writeWaitingFolded('tp:0', true, storage)
  writeWaitingFolded('tp:50', true, storage)
  assert.deepEqual(JSON.parse(storage.getItem(WAITING_FOLD_KEY)), Array.from({ length: 50 }, (_, i) => 'tp:' + (i + 1)))
  assert.equal(isWaitingFolded('tp:50', store()), false, 'another tab')
})

test('坏 JSON、隐私限制和写入超额时仍能切换，写失败后不再回读过期数据', () => {
  const storage = store()
  writeWaitingFolded('one', true, storage)
  for (const bad of ['{', '{}']) {
    storage.setItem(WAITING_FOLD_KEY, bad)
    assert.equal(isWaitingFolded('one', storage), true)
    assert.equal(isWaitingFolded('other', storage), false)
  }
  for (const blocked of [null, { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') } }]) {
    writeWaitingFolded('blocked', true, blocked)
    assert.equal(isWaitingFolded('blocked', blocked), true)
    writeWaitingFolded('blocked', false, blocked)
    assert.equal(isWaitingFolded('blocked', blocked), false)
  }
  let reads = 0
  const quota = {
    getItem() { reads++; return '["old"]' },
    setItem() { throw new DOMException('full', 'QuotaExceededError') },
  }
  writeWaitingFolded('new', true, quota)
  assert.equal(isWaitingFolded('new', quota), true)
  writeWaitingFolded('old', false, quota)
  assert.equal(isWaitingFolded('old', quota), false)
  assert.equal(isWaitingFolded('new', quota), true)
  assert.equal(reads, 1)
})

test('中英文收放文案成对，任务抽屉不传收放回调', () => {
  for (const key of ['decision.collapse', 'decision.collapseHint', 'decision.expand', 'decision.expandHint']) {
    assert.ok(zh[key] && en[key], key)
    assert.doesNotMatch(en[key], /\p{Script=Han}/u, key)
  }
  assert.doesNotMatch(read('components/TodoDetailDrawer.jsx'), /onToggleFold/)
  assert.doesNotMatch(read('components/DecisionNotice.jsx'), /rpc\(/)
  assert.match(read('components/WorkbenchView.jsx'), /<DecisionNotice\s[^>]*folded=\{waitingFolded\}\s+onToggleFold=\{toggleWaitingFold\}/)
})

test('折叠样式是触控区之前的独立顶层块，括号配平，颜色和字号用设计令牌', () => {
  const css = read('styles/app.css')
  const at = css.indexOf(' * Decision summary fold (DecisionNotice above the chat)')
  const touch = css.indexOf(' * #81 Mobile touch targets')
  const start = css.lastIndexOf('/* ====', at)
  const end = css.indexOf('/* ====', at)
  assert.ok(start > 0 && start < at && at < end && end <= css.lastIndexOf('/* ====', touch))
  const block = css.slice(start, end)
  const balanced = source => {
    let depth = 0
    for (const brace of source.replace(/\/\*[\s\S]*?\*\//g, '').match(/[{}]/g) || []) {
      depth += brace === '{' ? 1 : -1
      assert.ok(depth >= 0, 'unexpected closing brace')
    }
    assert.equal(depth, 0, 'top-level boundary')
  }
  balanced(css.slice(0, start))
  balanced(block)
  balanced(block.slice(0, block.indexOf('.ic-decision-notice.is-folded {')))
  assert.doesNotMatch(block, /#[\da-f]{3,8}\b|rgba?\(|hsla?\(|!important|@keyframes|transition\s*:\s*all|position\s*:\s*fixed/i)
  for (const [, size] of block.matchAll(/font-size:\s*([^;]+);/g)) assert.match(size, /^var\(--fs-(xs|sm|md|lg|xl|2xl)\)$/)
  assert.match(block, /^\.ic-decision-notice\.is-folded \{[^}]*container: ic-decision-fold \/ inline-size;/m)
  assert.match(block, /@media \(max-width: 860px\)[^@]*?\.ic-decision-fold-main \{\s*min-height: 40px;/)
  assert.match(block, /@container ic-decision-fold \(max-width: 479px\) \{\s*\.ic-decision-fold-main > \.ic-badge[^{]*\{\s*display: none;/)
})

const binary = findChromium()
const CARD = '.ic-chat-pane .ic-waiting-card'
const TOGGLE = '[data-testid="decision-fold-toggle"]'
const MAIN = '[data-testid="decision-fold-main"]'
const DESK = '[data-testid="decision-open-desk"]'
const TITLE = '旧版星图里收藏的观测位置、历史记录和备注，要不要随新版离线地图一起迁移到手机和桌面两端？'

function measure(card) {
  const box = el => el.getBoundingClientRect()
  const hit = el => {
    const { x, y, width, height } = box(el)
    return document.elementFromPoint(x + width / 2, y + height / 2) === el
  }
  const title = card.querySelector('strong')
  const buttons = [...card.querySelectorAll('button')]
  const row = buttons.map(box)
  const style = getComputedStyle(card)
  const input = document.querySelector('.ic-composer-textarea')
  return {
    height: box(card).height,
    width: card.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
    expanded: card.querySelector('.ic-decision-fold').getAttribute('aria-expanded'),
    brief: card.querySelector('.ic-decision-notice-brief')?.textContent || '',
    title: title.textContent,
    titleEm: box(title).width / parseFloat(getComputedStyle(title).fontSize),
    ellipsis: getComputedStyle(title).textOverflow,
    count: !!card.querySelector('.ic-badge').offsetWidth,
    oneRow: Math.max(...row.map(r => r.top)) < Math.min(...row.map(r => r.bottom)),
    reachable: buttons.every(hit),
    buttons: buttons.map(b => b.dataset.testid),
    minTarget: Math.min(...row.map(r => Math.min(r.width, r.height))),
    overflow: Math.max(...[card, card.closest('.ic-chat-pane'), document.scrollingElement].map(e => e.scrollWidth - e.clientWidth)),
    clear: box(document.querySelector('.ic-chat-header')).bottom <= box(card).top && box(card).bottom < box(input).top && hit(input),
  }
}

renderTest('聊天摘要手动收起、刷新、原页推送和窄屏操作都保留待拍板状态', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 120_000,
}, async signal => {
  const root = makeTempRoot('ic-k488-fold-')
  let web, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  const core = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), log: {},
    emitEvent(type, data) { web?.broadcast({ type, data }) },
  })
  try {
    await core.startupRecovery
    const { db } = core
    db.updateSettings({ onboardingCompleted: true })
    const { id: topicId } = db.createTopic({ id: 'tp-dec', title: '星图收藏迁移', autopilot: false })
    const { card } = await core.orchestrator.askUser({ topicId, title: TITLE, questions: QUESTIONS })
    const current = () => db.getTopic(topicId).waiting
    const original = current()
    const calls = []
    const dispatch = core.dispatchRpc
    core.dispatchRpc = (name, ...args) => {
      calls.push(name)
      return dispatch(name, ...args)
    }
    web = createStandaloneServer({ core })
    const { port } = await web.listen(0)
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.pageErrors = []
      addEventListener('error', e => pageErrors.push(String(e.message)))
      addEventListener('unhandledrejection', e => pageErrors.push(String(e.reason)))
      const report = console.error
      console.error = (...args) => { pageErrors.push(String(args[0])); report(...args) }
    ` })
    const checkPage = async () => {
      assert.deepEqual(await evaluate('window.pageErrors'), [])
      assert.ok(calls.includes('get-state'))
      assert.deepEqual(calls.filter(name => !/^(get|list|search|check|preflight)-/.test(name)), [], 'no writing RPC')
      assert.equal(db.getCard(card.id).status, 'open')
      assert.equal(await evaluate("document.querySelector('.ic-inbox-pill-count').textContent"), '1')
    }
    const open = async (width, height, locale = 'zh', theme = 'light') => {
      await send('Emulation.setDeviceMetricsOverride', { width, height, mobile: width <= 860, deviceScaleFactor: 1 })
      await openWithPreferences(page, `http://127.0.0.1:${port}/?topic=${topicId}&theme=${theme}`, { locale }, signal)
    }
    const summary = async folded => {
      await waitCssSettled(evaluate, `${CARD}[data-folded="${folded}"]`, { signal })
      const snap = await evaluate(`(${measure})(document.querySelector('${CARD}'))`)
      const note = JSON.stringify(snap)
      assert.equal(snap.expanded, String(!folded), note)
      assert.equal(snap.overflow, 0, note)
      assert.ok(snap.reachable && snap.clear, note)
      assert.deepEqual(snap.buttons, [...(folded ? ['decision-fold-main'] : []), 'decision-fold-toggle', 'decision-open-desk'])
      if (folded) {
        assert.ok(snap.oneRow && !snap.brief && snap.titleEm >= 5, note)
        assert.equal(snap.ellipsis, 'ellipsis')
        assert.equal(snap.count, snap.width >= 480, note)
      }
      return snap
    }
    const click = async selector => {
      const at = await evaluate(`(() => {
        const el = document.querySelector('${CARD} ${selector}')
        const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
        return document.elementFromPoint(x, y) === el && { x, y }
      })()`)
      assert.ok(at, selector)
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { ...at, type, button: 'left', clickCount: 1 })
      }
    }
    const fold = async () => { await click(TOGGLE); return summary(true) }

    await open(1440, 900)
    const initial = await summary(false)
    assert.equal(initial.brief, QUESTIONS[0].prompt)
    const bar = await fold()
    assert.ok(bar.height < initial.height / 2 && bar.title.endsWith(TITLE))
    assert.equal(bar.count, false, 'narrow desktop pane')
    assert.match(await evaluate(`sessionStorage.getItem('${WAITING_FOLD_KEY}')`), /"tp-dec:[0-9a-z]+"/)
    await checkPage()
    await evaluate('window.beforeReload = true')
    await send('Page.reload')
    await waitFor(() => evaluate('!window.beforeReload && !!document.querySelector(".ic-waiting-card")'), 'new document')
    await summary(true)
    await click(MAIN)
    assert.equal((await summary(false)).brief, QUESTIONS[0].prompt)
    await fold()
    await click(TOGGLE)
    await summary(false)
    await fold()
    await checkPage()
    assert.deepEqual(current(), original)
    await click(DESK)
    await waitFor(() => evaluate(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === '${card.id}'`), 'same card')
    await evaluate(`document.querySelector('[data-testid="deck-close-btn"]').click()`)
    await waitFor(() => evaluate(`!document.querySelector('[data-testid="card-deck-stage"]')`), 'desk closed')

    // Change one field at a time in the isolated projection. The same page receives each change over SSE.
    await evaluate('window.sameDocument = true')
    const second = { ...original.questions[1], prompt: '改在哪天迁移？' }
    for (const change of [
      { revision: original.revision + 1 },
      { questions: [original.questions[0], second] },
      { questions: [original.questions[0], { ...second, options: second.options.map(o => ({ ...o, label: o.label + '迁移' })) }] },
      { offerId: 'ofr-revised' },
      { askedAt: original.askedAt + 1 },
      { title: '需要一起迁移星图里的全部备注吗？' },
    ]) {
      const revised = { ...current(), ...change }
      db.updateTopic(topicId, { waiting: revised })
      web.broadcast({ type: 'core.topic.updated', data: { topicId } })
      await summary(false)
      await fold()
      assert.deepEqual(current(), revised)
    }
    const nextTitle = '离线索引已重建完成，是否现在切换到新版地图？'
    await core.orchestrator.askUser({ topicId, title: nextTitle, why: '重建日志无报错。', options: ['现在', '明天'] })
    const next = await summary(false)
    assert.ok(next.title.endsWith(nextTitle))
    assert.equal(next.brief, '重建日志无报错。')
    assert.equal(await evaluate('window.sameDocument'), true)
    await checkPage()

    // Same viewport, different chat pane widths. Only the wide bar gets the count.
    await evaluate("localStorage.setItem('infinite-code:workbench-split', '610')")
    await open(1440, 900, 'zh', 'dark')
    await summary(false)
    assert.equal((await fold()).count, true)
    await click(MAIN)
    await summary(false)
    await checkPage()

    const pending = current()
    for (const [width, height, locale, theme] of [
      [390, 844, 'zh', 'light'], [320, 740, 'zh', 'dark'], [390, 844, 'en', 'dark'], [320, 740, 'en', 'light'],
    ]) {
      await open(width, height, locale, theme)
      if (locale === 'en') await useWideFont(evaluate)
      const expanded = await summary(false)
      const compact = await fold()
      const note = JSON.stringify({ width, locale, expanded, compact })
      assert.ok(expanded.minTarget >= 40 && compact.minTarget >= 40, note)
      assert.ok(compact.height < expanded.height / 2 && !compact.count, note)
      await click(TOGGLE)
      await summary(false)
      await checkPage()
      assert.deepEqual(current(), pending)
    }
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    if (web) { web.server.closeAllConnections(); await web.close() }
    await core.dispose()
    removeTempRoot(root)
  }
})
