// @tier render @area todos board
// #459 Closing a card asks first, a phone's card drawer keeps only the title and the tabs in place, and a phone's board
// starts with what waits for the user. Real kernel and Chromium, real taps and keys; the desktop is checked alongside.
import test from 'node:test'
import assert from 'node:assert/strict'
import { KANBAN_COLUMNS } from '../frontend/src/lib/api.js'
import { lanesInOrder } from '../frontend/src/lib/board-view.js'
import en from '../frontend/src/lib/i18n/en.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { NOTE, drawerFacts, seedAskFirst, startRuns } from './helpers/k459-askfirst.mjs'
import { gone, shows, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest, rpc } from './helpers/real-render.mjs'

const skip = !findChromium() && 'no Chromium/Chrome binary found'
const words = { zh, en }
const byId = id => `document.querySelector('[data-testid="${id}"]')`
const sel = id => `[data-testid=${id}]`
const focused = 'document.activeElement?.dataset.testid'
const drawerShown = "!!document.querySelector('.ic-drawer .ic-drawer-note-actions')"
const depth = 'history.state?.icDepth'
const DESKTOP = ['todo', 'active', 'review', 'done']
const PHONE = ['review', 'todo', 'active', 'done']

test('#459 lanesInOrder: a phone puts the lane that waits for the user first, everything else keeps its order', () => {
  const lanes = KANBAN_COLUMNS.map(col => ({ col, items: [] }))
  const ids = list => list.map(lane => lane.col.id)
  assert.deepEqual(ids(lanes), DESKTOP, 'the shared column list itself is not reordered')
  assert.equal(lanesInOrder(lanes), lanes)
  assert.equal(lanesInOrder(lanes, false), lanes)
  assert.deepEqual(ids(lanesInOrder(lanes, true)), PHONE)
  assert.deepEqual(ids(lanes), DESKTOP, 'the input is left alone')
})

test('#459 the question before closing names the lane a reopened card goes to, in both languages', () => {
  for (const [dict, name] of [[zh, '关闭任务卡'], [en, 'Close card']]) {
    assert.equal(dict['card.closeCard'], name)
    assert.ok(dict['card.closeCardTitle'].startsWith(name) && dict['card.closeCardTitle'].includes('{number}'))
    assert.ok(dict['card.closeCardMessage'].includes(dict['board.lane.todo']) && dict['card.closeCardMessage'].includes('{phase}'))
  }
})

/** The page helpers plus what every test here needs: a card's drawer, a key with text, and the card as the kernel has it. */
const withCards = (signal, body) => withPhonePage(signal, seedAskFirst, async page => {
  const { send, evaluate, wait, size, go, kernel } = page
  await body({
    ...page,
    open: async (id, width, height, locale = 'zh') => {
      await size(width, height)
      await go(`&welcome=0&todo=${id}`, locale)
      await wait(drawerShown, id)
    },
    press: async (key, code, text) => {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: code, ...(text && { text }) })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code })
      await settleFrames(evaluate, 2)
    },
    phase: async id => (await rpc(kernel.base, 'get-todo-detail', { todoId: id })).result.todo.phase,
  })
})

renderTest('#459 closing: a card that got further is asked about with the focus on cancel, a card at the start closes at once', { skip, timeout: 110_000 },
  signal => withCards(signal, async ({ evaluate, wait, tap, press, open, phase }) => {
    const asked = shows('confirm-close-todo')
    for (const [width, height, locale, id, label] of [
      [1280, 800, 'zh', 'td-review', 'phase.review'],
      [390, 844, 'zh', 'td-review', 'phase.review'],
      [320, 568, 'en', 'td-failed', 'phase.failed'],
      [390, 844, 'zh', 'td-sync', 'phase.queued'],
    ]) {
      const at = `${width} ${locale} ${id}`, dict = words[locale], before = await phase(id)
      await open(id, width, height, locale)
      assert.equal(await evaluate(`${byId('btn-close-todo')}.textContent`), dict['card.closeCard'], at)
      const ask = async () => {
        await tap(sel('btn-close-todo'))
        await wait(`${asked} && ${focused} === 'confirm-close-todo-cancel'`, `asked, focus on cancel: ${at}`)
      }
      await ask()
      const box = await evaluate(`(el => ({ message: el.querySelector('.ic-confirm-message').textContent, go: ${byId('confirm-close-todo-confirm')}.textContent }))(${byId('confirm-close-todo')})`)
      const badge = await evaluate("document.querySelector('.ic-drawer .ic-badge:nth-child(2)').textContent")
      assert.deepEqual(box, { message: dict['card.closeCardMessage'].replace('{phase}', badge), go: dict['card.closeCard'] }, at)
      if (dict[label]) assert.equal(badge, dict[label], at)

      // Escape, Enter on the focused button, and the cancel button: the question goes, the drawer and the card stay.
      for (const [name, leave] of [['Escape', () => press('Escape', 27)], ['Enter', () => press('Enter', 13, '\r')], ['cancel', () => tap(sel('confirm-close-todo-cancel'))]]) {
        if (!await evaluate(asked)) await ask()
        await leave()
        await wait(`${gone('confirm-close-todo')} && ${focused} === 'btn-close-todo'`, `${name}: focus back on the button, ${at}`)
        await settleFrames(evaluate, 3)
        assert.ok(await evaluate(drawerShown), `${name} leaves the drawer open: ${at}`)
        assert.equal(await phase(id), before, `${name} closes nothing: ${at}`)
      }
      if (width <= 860) {
        // The back key takes the question first, the drawer second.
        const under = await evaluate(depth)
        await ask()
        await wait(`${depth} === ${under + 1}`)
        await evaluate('history.back()')
        await wait(`${gone('confirm-close-todo')} && ${depth} === ${under}`)
        assert.ok(await evaluate(drawerShown), at)
      }
    }
    assert.equal(await phase('td-review'), 'review')

    // Agreed: closed. Reopened: at the start, as the question said.
    for (const [width, height, id] of [[1280, 800, 'td-review'], [390, 844, 'td-failed']]) {
      await open(id, width, height)
      await tap(sel('btn-close-todo'))
      await tap(sel('confirm-close-todo-confirm'))
      await wait(`${gone('confirm-close-todo')} && ${gone('btn-close-todo')}`)
      assert.equal(await phase(id), 'closed')
      await evaluate(`[...document.querySelectorAll('.ic-drawer .ic-btn')].find(el => el.textContent.trim() === ${JSON.stringify(zh['card.reopen'])}).click()`)
      await wait(shows('btn-close-todo'))
      assert.equal(await phase(id), 'todo')
    }

    // At the start there is nothing to lose: no question.
    for (const [width, height, id] of [[1280, 800, 'td-plan'], [390, 844, 'td-legend']]) {
      await open(id, width, height)
      await evaluate(`(window.asked = 0, new MutationObserver(() => { if (${asked}) window.asked++ }).observe(document.body, { childList: true, subtree: true }))`)
      await tap(sel('btn-close-todo'))
      await wait(gone('btn-close-todo'))
      assert.deepEqual([await phase(id), await evaluate('window.asked')], ['closed', 0], id)
    }
  }))

renderTest('#459 phone drawer: only the title and the tabs stay in place, the actions scroll away, and none is lost', { skip, timeout: 110_000 },
  signal => withCards(signal, async ({ evaluate, wait, size, tap, open }) => {
    const names = scope => evaluate(`[...document.querySelectorAll('.ic-drawer :is(.ic-modal-head, .ic-subtabs, ${scope}) button')]
      .filter(el => el.getClientRects().length && !el.closest('[role=tablist]') && !el.matches('.ic-drawer-title-btn, ${sel('btn-drawer-more')}'))
      .map(el => el.getAttribute('aria-label') || el.textContent.trim()).sort()`)
    const place = () => evaluate(`(() => {
      const box = el => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: r.left, right: r.right, height: r.height } }
      const hit = el => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }
      const drawer = document.querySelector('.ic-drawer'), body = drawer.querySelector('.ic-drawer-tab-body')
      const tabs = [...drawer.querySelectorAll('.ic-subtabs .ic-tab-btn')]
      return {
        fixed: [...drawer.children].filter(el => el.getClientRects().length && el.getBoundingClientRect().bottom <= body.getBoundingClientRect().top + 1).map(el => el.classList[0]),
        head: [...drawer.querySelectorAll('.ic-modal-head button')].map(el => el.dataset.testid),
        tabs: tabs.map(el => ({ ...box(el), hit: hit(el) })), body: box(body), flow: box(${byId('drawer-flow')}),
        title: (el => ({ ...box(el), cut: el.scrollWidth > el.clientWidth }))(drawer.querySelector('.ic-drawer-title-text')),
        small: [...drawer.querySelectorAll('.ic-modal-head .ic-btn, .ic-subtabs button, .ic-drawer-flow button')].filter(el => el.getBoundingClientRect().height < 40 || (el.matches('.icon') && el.getBoundingClientRect().width < 40)).map(el => el.textContent || el.getAttribute('aria-label')),
        overflow: [document.documentElement, drawer, body].some(el => el.scrollWidth > el.clientWidth),
      }
    })()`)

    for (const [width, height, limit, locale, id] of [
      [390, 844, 211, 'zh', 'td-review'], [390, 844, 211, 'en', 'td-review-en'],
      [375, 667, 166, 'zh', 'td-review'], [375, 667, 166, 'en', 'td-review-en'],
      [320, 568, 140, 'zh', 'td-review'], [320, 568, 140, 'en', 'td-review-en'],
    ]) {
      const at = `${width}×${height} ${locale}`
      await open(id, 1280, 800, locale)
      assert.ok(await evaluate(`!${byId('drawer-flow')} && !${byId('btn-drawer-more')} && ${shows('btn-delete-todo')}`), `the desktop keeps its delete button: ${at}`)
      const all = await names('.ic-subtabs')
      await size(width, height)
      await wait(shows('drawer-flow'))
      await settleFrames(evaluate, 3)

      const { fixed, share } = await evaluate(drawerFacts)
      assert.ok(fixed <= limit && share <= 25, `fixed ${fixed}px of ${limit}px, ${share}%: ${at}`)
      const top = await place()
      assert.deepEqual([top.fixed, top.small, top.overflow], [['ic-modal-head', 'ic-subtabs'], [], false], at)
      assert.deepEqual(top.head, ['drawer-title-toggle', 'drawer-close'], `nothing else in the head: ${at}`)
      assert.ok(top.tabs.length === 4 && top.tabs.every(tab => tab.hit && tab.left >= 0 && tab.right <= width), `all tabs in sight: ${at} ${JSON.stringify(top.tabs)}`)
      assert.ok(top.title.height <= 48 && !top.title.cut, JSON.stringify(top.title))

      // Everything the desktop has is there, with deletion one tap further away.
      await tap(sel('btn-drawer-more'))
      await wait(shows('drawer-more-menu'))
      assert.deepEqual(await names('.ic-drawer-flow'), all, at)
      await tap(sel('btn-drawer-more'))
      await wait(gone('drawer-more-menu'))

      await evaluate("document.querySelector('.ic-drawer-tab-body').scrollTo({ top: 1e6, behavior: 'instant' })")
      await settleFrames(evaluate, 3)
      const down = await place()
      assert.deepEqual([down.tabs, down.body.top], [top.tabs, top.body.top], `the tabs stay: ${at}`)
      assert.ok(down.flow.bottom < down.body.top, `the actions are gone from the screen: ${at} ${JSON.stringify(down.flow)}`)
    }

    // Run and diff disclose the same actions on demand. Other tabs restore them immediately.
    for (const tab of [1, 2, 3, 0]) {
      await evaluate(`document.querySelectorAll('.ic-drawer .ic-subtabs .ic-tab-btn')[${tab}].click()`)
      await wait(`document.querySelectorAll('.ic-drawer .ic-subtabs .ic-tab-btn')[${tab}].classList.contains('active')`, 'tab ' + tab)
      if (tab === 1 || tab === 2) {
        assert.equal(await evaluate(shows('btn-close-todo')), false)
        await tap('.ic-drawer-flow > button[aria-expanded="false"]')
      }
      await wait(shows('btn-close-todo'), 'actions on tab ' + tab)
    }

    // A tap on the title shows all of it, a second one puts it back; a short title is no button.
    const lines = `(el => ({ open: ${byId('drawer-title-toggle')}?.getAttribute('aria-expanded'), all: el.scrollHeight <= el.clientHeight + 1, drawer: !!document.querySelector('.ic-drawer') }))(document.querySelector('.ic-drawer-title-text'))`
    assert.deepEqual(await evaluate(lines), { open: 'false', all: false, drawer: true })
    await tap(sel('drawer-title-toggle'))
    await wait(`${lines}.open === 'true'`)
    assert.deepEqual(await evaluate(lines), { open: 'true', all: true, drawer: true })
    assert.ok(await evaluate("(b => b.getBoundingClientRect().height > innerHeight / 3)(document.querySelector('.ic-drawer-tab-body'))"))
    await tap(sel('drawer-title-toggle'))
    await wait(`${lines}.open === 'false'`)
    await open('td-plan', 390, 844)
    assert.deepEqual(await evaluate(`[${byId('drawer-title-toggle')}, document.querySelector('.ic-drawer .ic-modal-title').textContent]`), [null, '星座连线在低倍率下合并'])
  }))

renderTest('#459 the more menu works by key, by tap and by the back key, and deleting still asks', { skip, timeout: 110_000 },
  signal => withCards(signal, async ({ send, evaluate, wait, tap, press, open, phase }) => {
    const more = byId('btn-drawer-more')
    const menu = `${shows('drawer-more-menu')} && ${more}.getAttribute('aria-expanded') === 'true'`
    const shut = `${gone('drawer-more-menu')} && ${more}.getAttribute('aria-expanded') === 'false'`
    for (const [motion, width, height, locale] of [['reduce', 390, 844, 'zh'], ['no-preference', 320, 568, 'en']]) {
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: motion }] })
      await open('td-review', width, height, locale)
      const dict = words[locale]
      assert.deepEqual(await evaluate(`[${more}.getAttribute('aria-label'), ${more}.getAttribute('aria-haspopup'), ${byId('btn-delete-todo')}]`), [dict['card.moreActions'], 'menu', null])
      const under = await evaluate(depth)
      const byKey = async () => {
        await evaluate(`${more}.focus()`)
        await press('Enter', 13, '\r')
        await wait(`${menu} && ${focused} === 'btn-delete-todo'`, 'opened by key, focus on the item')
        await waitCssSettled(evaluate, sel('btn-delete-todo'), { signal })
      }

      await byKey()
      const item = await evaluate(`(el => { const r = el.getBoundingClientRect(); return { role: el.getAttribute('role'), text: el.textContent, menu: el.closest('[role=menu]').getAttribute('aria-label'), tall: r.height >= 40, inside: r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight } })(${byId('btn-delete-todo')})`)
      assert.deepEqual(item, { role: 'menuitem', text: dict['card.deleteCard'], menu: dict['card.moreActions'], tall: true, inside: true })
      for (const [name, code] of [['ArrowDown', 40], ['ArrowUp', 38]]) {
        await press(name, code)
        assert.equal(await evaluate(focused), 'btn-delete-todo', name)
      }
      // Escape and the back key: the menu only, and the focus is on its button again.
      await press('Escape', 27)
      await wait(`${shut} && ${focused} === 'btn-drawer-more'`, 'Escape')
      await settleFrames(evaluate, 3)
      assert.ok(await evaluate(drawerShown), 'the drawer stays')
      await byKey()
      await wait(`${depth} === ${under + 1}`)
      await evaluate('history.back()')
      await wait(`${shut} && ${depth} === ${under} && ${focused} === 'btn-drawer-more'`, 'back key')
      assert.ok(await evaluate(drawerShown), 'the drawer stays')
      // Tab leaves the menu for what comes after it, inside the drawer.
      await byKey()
      await press('Tab', 9)
      await wait(`${shut} && document.querySelector('.ic-drawer').contains(document.activeElement) && document.activeElement !== document.querySelector('.ic-drawer')`, 'Tab')
      // A tap beside it closes it.
      await tap(sel('btn-drawer-more'))
      await wait(menu)
      const beside = await evaluate("(r => ({ x: r.x + 40, y: r.y + 12 }))(document.querySelector('.ic-drawer-flow').getBoundingClientRect())")
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...beside, button: 'left', clickCount: 1 })
      await wait(shut, 'a tap beside the menu')
      assert.ok(await evaluate(drawerShown))

      // Deleting asks as before; saying no leads back to the button that is still there.
      await byKey()
      await press('Enter', 13, '\r')
      await wait(`${shut} && document.activeElement?.closest('[role=alertdialog]') && document.activeElement.textContent === ${JSON.stringify(dict['common.cancel'])}`, 'asked, focus on cancel')
      assert.ok(await evaluate(`document.querySelector('[role=alertdialog] .ic-confirm-title').textContent === ${JSON.stringify(dict['card.deleteCard2'])}.replace('{number}', 8)`))
      await press('Escape', 27)
      await wait(`!document.querySelector('[role=alertdialog]') && ${focused} === 'btn-drawer-more'`, 'not deleted')
      assert.ok(await evaluate(drawerShown))
      assert.equal(await phase('td-review'), 'review')
    }
  }))

renderTest('#459 phone board: what waits for the user comes first; the desktop keeps its order', { skip, timeout: 110_000 },
  signal => withCards(signal, async ({ evaluate, wait, size, go, tap, dataDir }) => {
    startRuns(dataDir)
    const lanes = "[...document.querySelectorAll('[data-testid=kanban-grid] > [data-testid^=lane-]')].map(el => ({ id: el.dataset.testid.slice(5), top: el.getBoundingClientRect().top, cards: +el.querySelector('[data-testid^=lane-count-]').textContent }))"
    for (const [width, height, locale] of [[390, 844, 'zh'], [375, 667, 'zh'], [320, 568, 'en']]) {
      await size(width, height)
      await go('', locale)
      await tap(sel('mobile-tab-board'))
      await wait(shows('lane-review'))
      const seen = await evaluate(lanes)
      const tabs = await evaluate("[...document.querySelectorAll('.ic-lane-switch-btn')].map(el => el.dataset.testid.slice(12))")
      assert.deepEqual(tabs, PHONE, `${width} ${locale}`)
      assert.deepEqual(seen.map(lane => lane.id), ['review'])
      assert.ok(seen[0].top < height / 2 && seen[0].cards === 3, JSON.stringify(seen[0]))
    }
    for (const [width, height] of [[1440, 900], [1024, 768]]) {
      await size(width, height)
      await go('&welcome=0&topic=tp-atlas')
      await wait(shows('kanban-grid'))
      const order = await evaluate(`(switcher => switcher ? [...switcher.querySelectorAll('[data-testid^=lane-switch-]')].map(el => el.dataset.testid.slice(12)) : ${lanes}.map(lane => lane.id))(document.querySelector('.ic-lane-switch'))`)
      assert.deepEqual(order, DESKTOP, String(width))
    }
  }))

renderTest('#459 with the keyboard up, the note field is in sight between the tabs and the keyboard', { skip, timeout: 110_000 },
  signal => withCards(signal, async ({ send, evaluate, wait, size, open }) => {
    const field = `(() => {
      const el = ${NOTE}, r = el.getBoundingClientRect(), body = document.querySelector('.ic-drawer-tab-body').getBoundingClientRect(), drawer = document.querySelector('.ic-drawer').getBoundingClientRect()
      return { above: Math.round(r.top - body.top), below: Math.round(visualViewport.height - r.bottom), drawer: Math.round(drawer.bottom),
        hit: [r.top + 4, r.bottom - 4].every(y => el === document.elementFromPoint(r.x + r.width / 2, y)), font: parseFloat(getComputedStyle(el).fontSize) }
    })()`
    const inSight = async (height, at) => {
      await settleFrames(evaluate, 3)
      const seen = await evaluate(field)
      assert.ok(seen.above >= 0 && seen.below >= 0 && seen.hit && seen.drawer === height && seen.font >= 16, `${at} ${JSON.stringify(seen)}`)
    }
    for (const [width, height, left, locale, id] of [[390, 844, 500, 'zh', 'td-review'], [375, 667, 407, 'zh', 'td-review'], [320, 568, 352, 'en', 'td-review-en']]) {
      // Android with a resizing layout: the page itself gets shorter.
      await open(id, width, height, locale)
      await size(width, left)
      await evaluate(`${NOTE}.focus()`)
      await inSight(left, `shorter page ${width}`)

      // iOS: the page keeps its height and the keyboard lies on top of it.
      await open(id, width, height, locale)
      await evaluate(`${NOTE}.focus({ preventScroll: true })`)
      const keyboard = up => evaluate(`(() => {
        if (${up}) Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => ${left} })
        else delete visualViewport.height
        visualViewport.dispatchEvent(new Event('resize'))
      })()`)
      await keyboard(true)
      await inSight(left, `keyboard on top ${width}`)
      await send('Input.insertText', { text: '补一句' })
      await wait(`${NOTE}.value === '补一句'`)
      await inSight(left, `typing ${width}`)
      await keyboard(false)
      await wait(`Math.round(document.querySelector('.ic-drawer').getBoundingClientRect().height) === ${height}`, 'full height again')
    }
  }))
