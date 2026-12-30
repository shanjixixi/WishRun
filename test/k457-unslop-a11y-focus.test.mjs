// @tier render @area shell cards todos board topics projects
// #457 The keyboard reaches everything and always shows where it is: one focus ring of at least 3:1, layers that keep the
// focus until they close and then give it back, a closed phone sidebar nobody can tab into, real buttons and labelled
// fields, and states that read without their colour. Keys and clicks are real CDP input. Fixture data is fictional.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_PALETTE, PALETTES } from '../frontend/src/lib/theme.js'
import en from '../frontend/src/lib/i18n/en.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import { openCoreDb } from '../src/core/db.mjs'
import { settleFrames } from './helpers/deterministic.mjs'
import { REPO_ROOT } from './helpers/evidence-out.mjs'
import { FOCUS_SURFACES, focusRingMatrix } from './helpers/k49-palette-contrast.mjs'
import { installIntercept } from './helpers/k456-truth.mjs'
import { RING_CONTROLS, measureRing, seedFocus } from './helpers/k457-focus-ring.mjs'
import { LOOKS, wearLook } from './helpers/palette-looks.mjs'
import { drawerOpen, withPhonePage } from './helpers/phone-page.mjs'
import { DESKTOP_MOUSE_ARGS, findChromium, renderTest } from './helpers/real-render.mjs'

const read = rel => readFileSync(join(REPO_ROOT, rel), 'utf8')
const skip = !findChromium() && 'no Chromium/Chrome binary found'
const options = { skip, timeout: 110_000 }

const byId = id => `document.querySelector('[data-testid="${id}"]')`
const withText = (sel, label) => `[...document.querySelectorAll('${sel}')].find(el => el.textContent.includes('${label}'))`
const HOME = '&welcome=0&topic=tp-harbor'
const CARD = byId('todo-card-td-layer')
const TABBABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

const focusTest = (name, body, browser) => renderTest(name, options, signal => withPhonePage(signal, seedFocus, async page => {
  await installIntercept(page.send)
  const { send, evaluate, wait } = page
  const click = async expr => { await wait(`!!(${expr})`, expr); await evaluate(`(${expr}).click()`) }
  const press = async (key, code, { shift = false, text } = {}) => {
    const event = { key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: code, modifiers: shift ? 8 : 0 }
    await send('Input.dispatchKeyEvent', { type: 'keyDown', ...event, ...(text && { text }) })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event })
  }
  await body({
    ...page,
    click,
    tab: shift => press('Tab', 9, { shift }),
    enter: () => press('Enter', 13, { text: '\r' }),
    space: () => press(' ', 32, { text: ' ' }),
    esc: () => press('Escape', 27),
    focus: expr => evaluate(`(${expr}).focus()`),
    /** What has the focus: whether it lies in `sel`, and a name for the failure message. */
    at: sel => evaluate(`(el => ({ inside: !!el.closest('${sel}'), name: el.dataset.testid || el.getAttribute('aria-label') || el.textContent.slice(0, 30) || el.tagName }))(document.activeElement)`),
  })
}, browser))

test('#457 one focus ring for everything: an outline in --text-accent, >= 3:1 on every surface, never taken away', () => {
  const rows = focusRingMatrix(read('frontend/src/styles/tokens.css'))
  assert.equal(rows.length, PALETTES.length * 2 * FOCUS_SURFACES.length)
  assert.deepEqual(rows.filter(r => r.ratio < 3), [])

  const css = read('frontend/src/styles/app.css').replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ sel: m[1].trim().replace(/\s+/g, ' '), body: m[2] }))
  assert.doesNotMatch(css + read('frontend/src/styles/tokens.css'), /focus-ring/, 'the shadow ring is gone')
  const ring = rules.find(r => /^:where\(button, a, input, textarea, select, summary, \[tabindex\]\):focus-visible$/.test(r.sel))
  assert.match(ring?.body || '', /outline: 2px solid var\(--text-accent\);\s*outline-offset: 2px;/)
  // Whoever takes the outline off a field shows the focus on the frame around it; the rest is focused by script only.
  assert.deepEqual(rules.filter(r => /outline:\s*(none|0)\b/.test(r.body)).map(r => r.sel).sort(), [
    '.ic-cmd-modal .ic-modal-head input', // line under the head
    '.ic-composer-textarea', // border of the composer
    '.ic-deck-empty-title:focus, .ic-deck-card-title:focus', // headings, not in the Tab order
    '.ic-deck-stage:focus', // the dialog itself
    '.ic-filter-search-input',
    '.ic-kb-search input',
    '.ic-model-select .ic-model-picker-search input[type="search"]',
    '.ic-more-sheet', // the dialog itself
    '.ic-num-input',
    '.ic-phone-filter :is(input, select)',
  ].sort())
  for (const r of rules.filter(r => /outline:\s*\d/.test(r.body) && /focus/.test(r.sel))) {
    assert.match(r.body, /outline: 2px solid var\(--text-accent\)/, r.sel)
    assert.match(r.sel, /:focus-visible/, 'no ring for a mouse click: ' + r.sel)
  }
})

focusTest('#457 on screen the ring reaches 3:1 around every kind of control, in 5 palettes, light and dark', async page => {
  const { evaluate, wait, size, go, click } = page
  const low = []
  // Every control in the standard palette, the ones named here in all of them: the matrix above has the rest.
  const measure = async (where, everywhere = []) => {
    for (const look of LOOKS) {
      const controls = RING_CONTROLS[where].filter(([label]) => look.palette === DEFAULT_PALETTE || everywhere.includes(label))
      if (!controls.length) continue
      await evaluate(wearLook(look))
      const still = new Map()
      for (const [label, expr] of controls) {
        await wait(`!!(${expr})`, `${where} ${label}`)
        const { ratio, name } = await measureRing(page, expr, { still })
        assert.ok(name !== false, `${label} takes the keyboard focus`)
        if (ratio < 3) low.push(`${look.palette} ${look.theme} ${where} ${label} ${ratio}`)
      }
    }
  }
  await size(1280, 800)
  await go(HOME)
  await measure('workbench')
  // The same measurement sees a ring as faint as the one before #457 (1.7:1 to 2.1:1), one that is cut off, and none.
  // Seen in the last look, where it was at its faintest.
  await evaluate(wearLook(LOOKS.at(-1)))
  const still = new Map()
  const spoiled = async css => {
    await evaluate(`document.head.append(Object.assign(document.createElement('style'), { id: 'k457-spoil', textContent: ${JSON.stringify(css)} }))`)
    const { ratio } = await measureRing(page, RING_CONTROLS.workbench[0][1], { still })
    await evaluate("document.getElementById('k457-spoil').remove()")
    return ratio
  }
  const faint = await spoiled('*:focus-visible { outline: none !important; box-shadow: 0 0 0 3px color-mix(in srgb, var(--text-accent) 30%, transparent) !important }')
  assert.ok(faint > 1.2 && faint < 3, `faint ring measures ${faint}`)
  assert.equal(await spoiled('*:focus-visible { outline-color: transparent !important }'), 1)

  await click(byId('btn-board-filter'))
  await measure('filter')
  await go(`${HOME}&todo=td-layer`)
  await measure('drawer', ['问总管', '主按钮'])
  await size(390, 844)
  await go(HOME)
  await measure('phone', ['手机返回键'])
  assert.deepEqual(low, [])
})

focusTest('#457 the card drawer keeps the focus: the page behind is inert, Tab goes round, Esc closes one layer and gives it back', async page => {
  const { evaluate, wait, size, go, click, tab, enter, esc, focus, at } = page
  await size(1280, 800)
  await go(HOME)
  const open = `!!document.querySelector('.ic-drawer:not(.is-closing)')`
  const inert = "[...document.querySelectorAll('.ic-shell > :is(.ic-topbar, .ic-body)')].map(el => el.inert)"
  await wait(`!!${CARD}`)
  assert.deepEqual(await evaluate(inert), [false, false])
  await focus(CARD)
  await enter()
  await wait(`document.activeElement === ${byId('drawer-close')}`, 'focus moves into the drawer')
  assert.deepEqual(await evaluate(inert), [true, true])

  await wait(`!!document.querySelector('.ic-drawer [aria-label="${zh['card.deleteCard']}"]')`, 'details are in')
  const stops = await evaluate(`[...document.querySelector('.ic-drawer').querySelectorAll('${TABBABLE}')].filter(el => el.tabIndex >= 0 && el.getClientRects().length).length`)
  assert.ok(stops > 8, `${stops} controls in the drawer`)
  for (const shift of [false, true]) {
    const seen = new Set()
    for (let i = 0; i < stops + 3; i++) {
      await tab(shift)
      const { inside, name } = await at('.ic-drawer')
      assert.ok(inside, `${shift ? 'Shift+Tab' : 'Tab'} ${i + 1} left the drawer for ${name}`)
      seen.add(name)
    }
    assert.ok(seen.size > 6, 'and it really moves')
  }

  // A question on top of the drawer: Esc answers that one only.
  const remove = `document.querySelector('.ic-drawer [aria-label="${zh['card.deleteCard']}"]')`
  await focus(remove)
  await enter()
  await wait("!!document.querySelector('[role=alertdialog]')?.contains(document.activeElement)", 'focus moves into the question')
  for (let i = 0; i < 5; i++) {
    await tab()
    assert.ok((await at('[role=alertdialog]')).inside, 'Tab stays in the question')
  }
  await esc()
  await wait("!document.querySelector('[role=alertdialog]:not(.is-closing)')")
  assert.equal(await evaluate(open), true, 'the drawer is still open')
  await wait(`document.activeElement === ${remove}`, 'focus is back on the button that asked')

  // A document opened from the drawer is a layer of its own as well.
  await focus(`document.querySelector('.ic-drawer [data-testid="doc-ref-card"]')`)
  await enter()
  await wait(`!!${byId('doc-ref-drawer')}?.contains(document.activeElement)`, 'focus moves into the document')
  await esc()
  await wait(`!document.querySelector('[data-testid="doc-ref-drawer"][data-presence="open"]')`)
  assert.equal(await evaluate(open), true, 'the drawer is still open')
  await wait(`document.activeElement?.dataset.testid === 'doc-ref-card'`, 'focus is back on the document link')

  await esc()
  await wait(`!(${open})`)
  await wait(`document.activeElement === ${CARD}`, 'focus is back on the card')
  assert.deepEqual(await evaluate(inert), [false, false])

  // The card left the board while the drawer was open: the board takes the focus, not the top of the page.
  await enter()
  await wait(`document.activeElement === ${byId('drawer-close')}`)
  await click(withText('.ic-board-pane .ic-tab-btn', '已归档'))
  await wait(`!${CARD}`)
  await esc()
  await wait("document.activeElement === document.getElementById('ic-board')", 'focus falls back to the board')

  // Leaving for the Wish Desk closes the drawer first, so Esc has one layer to close.
  await go(`${HOME}&todo=td-layer`)
  await wait(open)
  await click(byId('approval-inbox-btn'))
  await wait(`!!${byId('card-deck-stage')} && !(${open})`, 'the desk replaces the drawer')
  await wait(`${byId('card-deck-stage')}.contains(document.activeElement)`)
  assert.deepEqual(await evaluate(inert), [false, false])
  await esc()
  await wait(`!document.querySelector('[data-testid="card-deck-stage"][data-presence="open"]')`)
})

focusTest('#457 a closed phone sidebar takes no focus; the open one and the desktop one do', async page => {
  const { evaluate, wait, size, go, tab, esc, at } = page
  const sidebar = "document.querySelector('.ic-sidebar')"
  const reachable = `(${sidebar}.closest('[inert]') ? [] : [...${sidebar}.querySelectorAll('${TABBABLE}')].filter(el => el.tabIndex >= 0 && el.getClientRects().length)).length`
  await size(390, 844)
  await go('&welcome=0')
  await wait("!!document.querySelector('.ic-phone-row')")
  assert.equal(await evaluate(reachable), 0)
  for (let i = 0; i < 25; i++) {
    await tab()
    const { inside, name } = await at('.ic-sidebar')
    assert.ok(!inside, `Tab ${i + 1} went into the closed sidebar: ${name}`)
  }
  const menu = "document.querySelector('.ic-phone-head .ic-mobile-menu-btn')"
  await evaluate(`${menu}.focus(); ${menu}.click()`)
  await wait(drawerOpen, 'sidebar open')
  assert.ok(await evaluate(reachable) > 5)
  await wait(`${sidebar}.contains(document.activeElement)`, 'focus moves into the sidebar')
  await esc()
  await wait(`${sidebar}.inert`, 'closed again')
  await wait(`document.activeElement === ${menu}`, 'focus is back on the menu button')
  assert.equal(await evaluate(reachable), 0)

  await size(1280, 800)
  await go(HOME)
  assert.equal(await evaluate(`${sidebar}.inert`), false)
  assert.ok(await evaluate(reachable) > 10)
})

focusTest('#457 archive rows and changed files are real buttons for Enter and Space, and the files say whether they are open', async page => {
  const { evaluate, wait, size, go, click, enter, space, esc, focus } = page
  await size(1280, 800)
  await go(HOME)
  await click(withText('.ic-board-pane .ic-tab-btn', '已归档'))
  const title = withText('.ic-table td button', '旧版潮汐表')
  await wait(`!!(${title})`)
  assert.deepEqual(await evaluate(`(el => { const [a, b] = [el, el.closest('td')].map(e => getComputedStyle(e)); return ['fontSize', 'fontWeight', 'color', 'lineHeight'].map(k => a[k] === b[k]) })(${title})`), [true, true, true, true], 'it looks like the text it was')
  for (const key of [enter, space]) {
    await focus(title)
    await key()
    await wait("document.querySelector('.ic-drawer')?.innerText.includes('旧版潮汐表')", 'the card opens')
    await esc()
    await wait("!document.querySelector('.ic-drawer')")
    await wait(`document.activeElement === ${title}`, 'focus is back on the row')
  }

  await go(`${HOME}&todo=td-layer`)
  await click(withText('.ic-drawer .ic-tab-btn', '差异'))
  const file = "document.querySelector('.ic-drawer .ic-diff-file button[aria-expanded]')"
  await wait(`!!${file}`)
  const state = () => evaluate(`({ expanded: ${file}.getAttribute('aria-expanded'), lines: !!${file}.closest('.ic-diff-file').querySelector('.ic-diff-row') })`)
  assert.deepEqual(await state(), { expanded: 'true', lines: true })
  await focus(file)
  for (const [key, expanded] of [[enter, false], [space, true], [enter, false]]) {
    await key()
    await wait(`${file}.getAttribute('aria-expanded') === '${expanded}'`)
    await settleFrames(evaluate, 2)
    assert.deepEqual(await state(), { expanded: String(expanded), lines: expanded })
  }
})

focusTest('#457 every field of the forms has a name, and a click on its label lands in it', async page => {
  const { evaluate, wait, size, go, click, esc, tap } = page
  const seen = new Set()
  /** All fields in `root`: named, and focused by a real click on their label. */
  const check = async (root, ids) => {
    await wait(`!!document.querySelector('${root}')`)
    const nameless = await evaluate(`[...document.querySelector('${root}').querySelectorAll('input, select, textarea')].filter(el => !el.labels?.length && !el.getAttribute('aria-label')).map(el => el.outerHTML.slice(0, 120))`)
    assert.deepEqual(nameless, [], root)
    for (const id of ids) {
      await tap(`${root} label[for="${id}"]`)
      assert.equal(await evaluate('document.activeElement.id'), id)
      seen.add(id)
    }
  }
  const newItem = async label => { await click(byId('sidebar-new-btn')); await click(withText('[data-testid=sidebar-new-menu] [role=menuitem]', label)) }
  await size(1280, 900)
  await go(HOME)
  assert.equal(await evaluate("document.querySelector('.ic-composer-textarea').getAttribute('aria-label')"), zh['workbench.messageExecutor'].replace('{name}', '大总管'))
  await newItem('任务卡')
  await check('.ic-modal', ['ic-card-project', 'ic-card-kind', 'ic-card-title', 'ic-card-spec', 'ic-card-agent', 'ic-card-reviewer', 'ic-card-tags'])
  await click(withText('.ic-modal button', zh['newCard.addCriterion']))
  await wait(`!!document.querySelector('.ic-modal [aria-label="${zh['newCard.criterionNumber'].replace('{number}', 1)}"]')`, 'a criterion has a name')

  // The list of the machine's own GitHub account is never read here.
  await go(HOME + '&fail=list-github-repos')
  await newItem('项目')
  await check('.ic-modal', ['ic-gh-search', 'ic-project-clone-dir'])
  await click(byId('source-local'))
  await check('.ic-modal', ['ic-project-path', 'ic-project-name', 'ic-project-display-name', 'ic-project-branch', 'ic-project-test', 'ic-project-test-timeout', 'ic-project-developer', 'ic-project-reviewer', 'ic-project-description'])
  await click(withText('.ic-modal button', zh['project.chooseDirectory']))
  await check('[data-testid="directory-picker-modal"]', [])
  await esc()
  await click(byId('source-github'))
  await check('.ic-modal', ['ic-project-github'])

  await go(HOME)
  await click(`document.querySelector('.ic-sidebar [aria-label="设置"]')`)
  await click(byId('settings-reopen-onboarding'))
  await click(byId('guide-next-0'))
  await check('[data-testid="onboarding-guide"]', ['ic-guide-repo', 'ic-guide-project', 'ic-guide-branch', 'ic-guide-test'])
  assert.equal(seen.size, 23)
})

focusTest('#457 states read without their colour, the pin keeps the focus, and the topic list can be skipped', async page => {
  const { evaluate, wait, size, go, tab, enter, focus, click, dataDir } = page
  const db = openCoreDb({ dataDir })
  try { db.updateTopic('tp-aurora', { running: true }) } finally { db.close() }
  await size(1280, 800)
  // Use a full-width skip label even on hosts without CJK fonts.
  await go(HOME, 'en')
  await wait(`!!${byId('topic-running-tp-aurora')} && !!${byId('topic-error-tp-fault')}`)
  assert.deepEqual(await evaluate(`[${byId('topic-error-tp-fault')}, ${byId('topic-running-tp-aurora')}].map(el => ({
    icon: !!el.querySelector('svg'), round: getComputedStyle(el).borderRadius !== '0px', painted: getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)' }))`),
  [{ icon: true, round: false, painted: false }, { icon: false, round: true, painted: true }])
  assert.match(await evaluate(`${byId('topic-error-tp-fault')}.getAttribute('aria-label')`), /\S/)

  // Only a desktop with a mouse has these two buttons. Touch devices have a single menu.
  assert.ok(await evaluate("matchMedia('(hover: hover) and (pointer: fine)').matches"))
  await focus(byId('topic-row-tp-plain'))
  await tab()
  assert.equal(await evaluate('document.activeElement.dataset.testid'), 'topic-delete-tp-plain')
  await tab()
  assert.equal(await evaluate('document.activeElement.dataset.testid'), 'topic-pin-tp-plain')
  await settleFrames(evaluate, 3)
  assert.equal(await evaluate('document.activeElement.dataset.testid'), 'topic-pin-tp-plain', 'the focus stays')
  await wait(`getComputedStyle(${byId('topic-acts-tp-plain')}).opacity === '1'`, 'and it is visible')
  await enter()
  await wait(`${byId('topic-row-tp-plain')}.dataset.topicPinned === 'true'`, 'Enter pins the topic')

  const link = byId('skip-to-board')
  const box = () => evaluate(`(r => [r.width, r.height].map(Math.round))(${link}.getBoundingClientRect())`)
  assert.deepEqual(await box(), [1, 1], 'out of sight')
  await focus("document.querySelector('.ic-sb-toggle')")
  await tab(true)
  assert.equal(await evaluate('document.activeElement.dataset.testid'), 'skip-to-board', 'the first stop of the sidebar')
  await wait(`(r => r.width > 60 && r.height > 24)(${link}.getBoundingClientRect())`, 'in sight with the focus')
  await enter()
  assert.equal(await evaluate('document.activeElement.id'), 'ic-board')
  await tab()
  assert.ok(await evaluate("document.activeElement.closest('.ic-board-pane') !== null"), 'the next stop is on the board')
  assert.equal(await evaluate('location.hash'), '')

  // The stream breaks: words and a hollow dot, once.
  const live = "document.querySelector('.ic-topbar [data-sse-status]')"
  const dot = `getComputedStyle(${live}.querySelector('.ic-sse-dot')).backgroundColor`
  const words = en['stream.reconnecting']
  const before = await evaluate(dot)
  assert.ok(!(await evaluate(`${live}.innerText`)).includes(words))
  await evaluate('k456.cut()')
  await wait(`${live}.innerText.includes('${words}')`)
  assert.equal(await evaluate(`document.body.innerText.split('${words}').length - 1`), 1, 'said once')
  assert.notEqual(before, 'rgba(0, 0, 0, 0)')
  await wait(`${dot} === 'rgba(0, 0, 0, 0)'`, 'the dot is a ring now')
  await click(`document.querySelector('.ic-sidebar [aria-label="${en['nav.settings']}"]')`)
  await wait("!document.querySelector('.ic-board-pane')")
  assert.equal(await evaluate(`${link}.getClientRects().length`), 0, 'no board, no link to it')
}, { extraArgs: DESKTOP_MOUSE_ARGS })
