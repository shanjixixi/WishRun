// @tier render @area cards topics
// The decision summary above the chat folds into one bar, per topic + decision version. It arrives expanded, only the
// user folds it, and a new or revised decision expands it again. Pure helpers, wiring, CSS placement, and one real
// Chromium render. waiting-card.js is imported dynamically, so each check fails on its own on a tree without it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
const BANNER = 'Decision summary fold (DecisionNotice above the chat)'
const memStore = (init = {}) => {
  const m = new Map(Object.entries(init))
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)) }, removeItem: k => { m.delete(k) } }
}

/** The style block of this feature: from its banner to the next top-level banner. */
function styleBlock() {
  const at = css.indexOf(BANNER)
  assert.ok(at > 0, 'app.css carries the block')
  const start = css.lastIndexOf('/* ====', at)
  const end = css.indexOf('/* ====', at)
  assert.ok(start > 0 && end > at, 'block bounds')
  return { start, end, body: css.slice(start, end) }
}

test('one fold key per topic + decision instance, remembered per tab, bounded, with a memory fallback', async () => {
  const { WAITING_FOLD_KEY, isWaitingFolded, waitingInstanceKey, writeWaitingFolded } = await import('../frontend/src/lib/waiting-card.js')
  assert.equal(WAITING_FOLD_KEY, 'infinite-code:waiting-folded')
  const q = { title: '迁移收藏？', why: '旧索引不兼容', options: [{ id: 'a', label: '迁移' }, { id: 'b', label: '稍后' }], askedAt: 1797500000000 }
  const key = waitingInstanceKey('tp-1', q)
  assert.match(key, /^tp-1:[0-9a-z]+$/)
  assert.equal(waitingInstanceKey('tp-1', { ...q, options: [...q.options] }), key, 'stable for the same decision')
  for (const next of [{ ...q, askedAt: q.askedAt + 1 }, { ...q, title: '另一个问题' }, { ...q, why: '新原因' }, { ...q, options: q.options.slice(1) }, { ...q, offerId: 'ofr-2' }]) {
    assert.notEqual(waitingInstanceKey('tp-1', next), key, 'a new or revised decision has a new key, so it arrives expanded')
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

test('i18n: new keys in both languages, English without Han', () => {
  for (const key of ['decision.collapse', 'decision.collapseHint', 'decision.expand', 'decision.expandHint']) {
    for (const [lang, dict] of [['zh', zh], ['en', en]]) assert.ok(typeof dict[key] === 'string' && dict[key] && !/\{\w+\}/.test(dict[key]), `${lang} ${key}`)
    assert.doesNotMatch(en[key], /\p{Script=Han}/u, key)
  }
})

test('wiring: only the chat summary folds, and folding is view-only', () => {
  const wb = read('frontend/src/components/WorkbenchView.jsx')
  assert.match(wb, /import \{ isWaitingFolded, waitingInstanceKey, writeWaitingFolded \} from '\.\.\/lib\/waiting-card\.js'/)
  assert.match(wb, /const waitingKey = waitingInstanceKey\(activeTopic\?\.id, waiting\)/)
  const toggle = /const toggleWaitingFold = useCallback\(\(\) => \{([\s\S]*?)\}, \[waitingKey\]\)/.exec(wb)
  assert.ok(toggle, 'fold toggle')
  assert.doesNotMatch(toggle[1], /clear|rpc\(|waiting\s*=/i, 'folding never clears or edits the wait')
  assert.match(wb, /<DecisionNotice[^>]*?folded=\{waitingFolded\}\s*onToggleFold=\{toggleWaitingFold\}\s*\/>/)
  assert.doesNotMatch(read('frontend/src/components/TodoDetailDrawer.jsx'), /onToggleFold/, 'the task drawer keeps the plain summary')
  assert.doesNotMatch(read('frontend/src/components/DecisionNotice.jsx'), /rpc\(/)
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
  // font sizes are type tokens only
  for (const m of body.matchAll(/font-size:\s*([^;]+);/g)) assert.match(m[1], /^var\(--fs-(xs|sm|base)\)$/, m[0])
  assert.match(body, /\n\.ic-decision-notice\.is-folded \{[^}]*container: ic-decision-fold \/ inline-size;[^}]*overflow: hidden;/)
  assert.match(body, /\n\.ic-decision-fold-main \{[^}]*flex: 1 1 auto;[^}]*align-self: stretch;[^}]*cursor: pointer;/)
  assert.match(body, /@media \(max-width: 860px\) \{[^@]*?\.ic-decision-fold-main \{\s*min-height: 40px;/)
  assert.match(body, /@container ic-decision-fold \(max-width: 479px\) \{\s*\.ic-decision-fold-main > \.ic-badge \{\s*display: none;/)
})

// ---------------------------------------------------------------- real Chromium, isolated kernel

const binary = findChromium()
const DECISION_1 = '旧版星图里收藏的观测位置、历史记录和备注，要不要随新版离线地图一起迁移到手机和桌面两端？'
const DECISION_2 = '离线索引已重建完成，是否现在切换到新版地图？'
const OPTIONS_1 = ['先迁移观测位置，备注稍后', '全部迁移', '稍后决定', '取消迁移']

async function seedWorkbench(root) {
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws') })
  try {
    await core.startupRecovery
    core.db.updateSettings({ onboardingCompleted: true })
    core.db.createProject({ id: 'atlas', name: '星图工坊', autoDispatch: false })
    core.db.createTopic({ id: 'tp-dec', projectId: 'atlas', title: '星图收藏迁移', autopilot: false })
    core.db.appendTopicMessage('tp-dec', { role: 'user', content: '帮我把收藏的星图迁移到新版离线地图。' })
    core.db.appendTopicMessage('tp-dec', { role: 'assistant', content: '迁移方案已整理好，等你拍板。' })
    await core.orchestrator.askUser({
      topicId: 'tp-dec', title: DECISION_1, why: '旧版索引与新版格式不兼容，迁移后不能回退。',
      options: [{ label: OPTIONS_1[0], recommended: true }, ...OPTIONS_1.slice(1)],
    })
    core.db.updateTopic('tp-dec', { queuePaused: true })
  } finally {
    core.dispose()
  }
}

/** Page-side: the decision summary as plain numbers. */
function probeWaiting() {
  const card = document.querySelector('.ic-chat-pane [data-testid="decision-notice"]')
  if (!card) return null
  const box = el => el?.getBoundingClientRect()
  const toggle = card.querySelector('[data-testid="decision-fold-toggle"]')
  const main = card.querySelector('[data-testid="decision-fold-main"]')
  const count = card.querySelector('.ic-badge')
  const buttons = [...card.querySelectorAll('button')].filter(b => b.offsetParent)
  const parts = [...card.children].map(box)
  const strong = card.querySelector('strong')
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
    brief: card.querySelector('.ic-decision-notice-brief')?.textContent || '',
    desk: Boolean(card.querySelector('[data-testid="decision-open-desk"]')?.offsetParent),
    title: card.querySelector('strong')?.textContent || '',
    // sizes are compared with each other, never with pixels of one platform's fonts
    titleEm: box(strong).width / parseFloat(getComputedStyle(strong).fontSize),
    oneRow: Math.max(...parts.map(r => r.top)) < Math.min(...parts.map(r => r.bottom)),
    mainHeight: main ? Math.round(box(main).height) : 0,
    width: Math.round(card.clientWidth),
    countShown: Boolean(count && count.offsetWidth > 0),
    minButtonHeight: Math.min(...buttons.map(b => Math.round(box(b).height))),
    buttons: buttons.length,
    reachable,
  }
}

renderTest('真渲染：聊天区待决策摘要默认展开，只在点收起后折叠，刷新保持；新决策与修订自动展开，等待与待拍板数不受影响', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 140000,
}, async signal => {
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-decision-fold-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  const withDb = fn => {
    const db = openCoreDb({ dataDir: kernel.dataDir })
    try { return fn(db) } finally { db.close() }
  }
  try {
    await seedWorkbench(root)
    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    // record every RPC the page makes: folding must not make one that writes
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
      await waitFor(() => evaluate(`document.querySelector('.ic-chat-pane [data-testid="decision-notice"]')?.dataset.folded === '${folded}'`), `summary folded=${folded}`)
      return probe()
    }
    const clickAt = async selector => {
      const r = await evaluate(`(() => { const e = document.querySelector('.ic-chat-pane ' + ${JSON.stringify(selector)}); if (!e) return null
        const b = e.getBoundingClientRect(); return { x: b.left + Math.min(b.width / 2, 40), y: b.top + b.height / 2 } })()`)
      assert.ok(r, `click target ${selector}`)
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 })
      }
    }
    const readsOnly = async at => {
      const writes = (await evaluate('window.__rpcLog')).filter(name => !/^(get|list|search|check|preflight)-/.test(name))
      assert.deepEqual(writes, [], `no writing request (${at})`)
    }
    const TOGGLE = '[data-testid="decision-fold-toggle"]'

    // ---- desktop split view: arrives expanded, folds to one bar
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await send('Page.navigate', { url: `${kernel.base}/?topic=tp-dec&theme=light` })
    const open1 = await card('false')
    assert.equal(open1.expanded, 'true', JSON.stringify(open1))
    assert.match(open1.brief, /旧版索引与新版格式不兼容/, 'arrives expanded')
    assert.ok(open1.overflowX <= 0 && open1.reachable && open1.buttons === 2, JSON.stringify(open1))
    await clickAt(TOGGLE)
    const fold1 = await card('true')
    const where1 = JSON.stringify({ open1, fold1 })
    assert.equal(fold1.brief, '', where1)
    assert.equal(open1.oneRow, false, where1)
    assert.ok(fold1.oneRow && fold1.height < open1.height / 2, 'one compact bar: ' + where1)
    assert.ok(fold1.overflowX <= 0 && fold1.docOverflow <= 0 && fold1.reachable && fold1.desk, where1)
    assert.ok(fold1.titleEm >= 5, 'at least five characters of the title stay readable: ' + where1)
    assert.equal(fold1.expanded, 'false', where1)
    assert.equal(fold1.countShown, fold1.width - 20 >= 480, 'the question count shows only when the bar has room: ' + where1)
    assert.ok(fold1.title.endsWith(DECISION_1), 'the bar keeps the full title (ellipsis is CSS only)')
    // the count is a container query on the bar: give it room and it appears
    const wide = await evaluate(`(() => {
      const card = document.querySelector('.ic-chat-pane [data-testid="decision-notice"]'), count = card.querySelector('.ic-badge')
      const saved = [card.style.width, card.style.maxWidth]
      Object.assign(card.style, { maxWidth: 'none', width: '720px' })
      const out = { shown: count.offsetWidth > 0, height: Math.round(card.getBoundingClientRect().height) }
      ;[card.style.width, card.style.maxWidth] = saved
      return out
    })()`)
    assert.ok(wide.shown && wide.height === fold1.height, 'a roomy bar shows the question count, on the same row: ' + JSON.stringify({ wide, fold1 }))
    assert.match(await evaluate(`sessionStorage.getItem('infinite-code:waiting-folded') || ''`), /"tp-dec:[0-9a-z]+"/)
    assert.equal(await evaluate("document.querySelector('.ic-inbox-pill-count').innerText"), '1', 'still counted as pending')
    await readsOnly('fold')

    // ---- a reload keeps it folded (same tab); the whole bar body expands it, not just the chevron
    await send('Page.reload', {})
    await card('true')
    await clickAt('[data-testid="decision-fold-main"] strong')
    assert.match((await card('false')).brief, /不兼容/)
    await clickAt(TOGGLE)
    await card('true')
    await readsOnly('expand / fold again')
    const { cardId } = withDb(db => {
      const w = db.getTopic('tp-dec').waiting
      assert.ok(w && w.title === DECISION_1 && !w.answeredAt, 'the wait itself is untouched: ' + JSON.stringify(w))
      assert.equal(db.getCard(w.cardId).status, 'open')
      return w
    })

    // ---- the folded bar still leads to its card, and the drawer / desk are unaffected
    await clickAt('[data-testid="decision-open-desk"]')
    await waitFor(() => evaluate(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${JSON.stringify(cardId)}`), 'the desk shows the card')

    // ---- the same decision revised: it arrives expanded in this tab
    withDb(db => db.updateTopic('tp-dec', { waiting: { ...db.getTopic('tp-dec').waiting, offerId: 'ofr-revised' } }))
    await send('Page.navigate', { url: `${kernel.base}/?topic=tp-dec&theme=dark` })
    await card('false')
    await clickAt(TOGGLE)
    await card('true')
    // ---- a new decision reaches the open page while the old summary is folded: it expands without a reload
    await evaluate('window.__sameDocument = true')
    withDb(db => db.updateTopic('tp-dec', { waiting: {
      title: DECISION_2, why: '重建日志无报错。', recommendation: '',
      options: [{ id: 'now', label: '现在切换' }, { id: 'later', label: '明天再说' }],
      askedAt: Date.now(), answeredAt: 0, answeredOptionId: '', answeredText: '',
    } }))
    const pushed = await fetchBounded(kernel.base + '/api/rpc/update-topic', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: { topicId: 'tp-dec', title: '星图收藏迁移（二）' } }),
    })
    assert.equal(pushed.status, 200)
    await waitFor(() => evaluate(`(document.querySelector('.ic-chat-pane [data-testid="decision-notice"] strong')?.textContent || '').includes(${JSON.stringify(DECISION_2)})`), 'new decision')
    assert.equal((await card('false')).brief, '重建日志无报错。')
    assert.equal(await evaluate('window.__sameDocument'), true, 'the page was not reloaded')

    // ---- phone: the folded bar keeps the 40px tap floor and never spills sideways
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await send('Page.navigate', { url: `${kernel.base}/?topic=tp-dec&theme=light` })
    const openP = await card('false')
    assert.ok(openP.overflowX <= 0 && openP.docOverflow <= 0 && openP.reachable && openP.minButtonHeight >= 40, JSON.stringify(openP))
    await clickAt(TOGGLE)
    const phone = await card('true')
    const whereP = JSON.stringify(phone)
    assert.ok(phone.oneRow && phone.height >= 40 && phone.height < openP.height / 2, 'one bar on a phone too: ' + whereP)
    assert.ok(phone.mainHeight >= 40 && phone.minButtonHeight >= 40 && phone.reachable, '40px tap targets: ' + whereP)
    assert.ok(phone.overflowX <= 0 && phone.docOverflow <= 0 && phone.titleEm >= 5, whereP)
    assert.equal(phone.countShown, false, 'no room for the count on a phone: ' + whereP)
    await readsOnly('phone')
    assert.deepEqual(await evaluate('window.__pageErrors || []'), [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})
