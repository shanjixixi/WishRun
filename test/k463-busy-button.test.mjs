// @tier render @area todos server settings shell
// #463 A button that waits for an answer keeps its width and the focus, refuses every further press, and can be pressed
// again after a failure: new card, sign in, both saves of the settings and the question before a card is deleted, in
// Chinese and English. Keys and clicks are real CDP input. Fixture data is fictional.
import assert from 'node:assert/strict'
import { waitCssSettled } from './helpers/deterministic.mjs'
import { WORDS, busyPage, buttonMarkup } from './helpers/k463-busy-button.mjs'
import { seedFocus } from './helpers/k457-focus-ring.mjs'
import { withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const skip = !findChromium() && 'no Chromium/Chrome binary found'
const q = JSON.stringify
const busyTest = (name, body) => renderTest(name, { skip, timeout: 110_000 }, signal => withPhonePage(signal, seedFocus, async page => {
  await page.size(1280, 800)
  await body(await busyPage(page))
}))
const close = (a, b, what) => assert.ok(Math.abs(a - b) <= 0.5, `${what}: ${a} → ${b}`)

for (const locale of ['zh', 'en']) {
  busyTest(`#463 five buttons, ${locale}: busy keeps width, focus and place; click, Enter and Space send once; a failure can be tried again`, async page => {
    const { evaluate, wait, sites, read, tabTo, click, enter, space, send, asked, answer, settle } = page
    for (const [id, { rpc, words, icon, button, open }] of Object.entries(sites)) {
      const what = `${locale} ${id}`
      const [label, busyLabel] = words.map(key => WORDS[locale][key])
      await open(locale)
      await tabTo(button)
      const idle = await read(button)
      assert.deepEqual([idle.text, idle.name, idle.busy, idle.ariaDisabled, idle.disabled, idle.spinner], [label, label, 'false', null, false, false], what)

      // ── On its way.
      await answer.hold(rpc)
      await enter()
      await wait(`${button}.getAttribute('aria-busy') === 'true'`, `${what} is busy`)
      const busy = await read(button)
      close(idle.width, busy.width, `${what} width`)
      close(idle.height, busy.height, `${what} height`)
      assert.deepEqual([busy.ariaDisabled, busy.disabled, busy.focus], ['true', false, 'button'], what)
      // With an icon the spinner stands where it stood and the label stays; without one the label says it.
      assert.deepEqual([busy.text, busy.name, busy.spinner, busy.icon], [icon ? label : busyLabel, busyLabel, Boolean(icon), idle.icon], what)

      // Opening Diagnostics widens the settings pane, even with reduced motion. The old centre can land on Undo.
      if (id === 'settings') await waitCssSettled(evaluate, '[data-testid="btn-save-settings"]')
      for (let i = 0; i < 3; i++) {
        const at = await evaluate(`(el => {
          const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
          return el.contains(document.elementFromPoint(x, y)) && { x, y }
        })(${button})`)
        assert.ok(at, `${what} click ${i + 1} hits the busy button`)
        for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 })
      }
      await enter()
      await space()
      await evaluate(`${button}.form?.requestSubmit()`)
      await settle()
      assert.equal(await asked(rpc), 1, `${what} is sent once`)
      assert.equal((await read(button)).focus, 'button', `${what} keeps the focus`)

      // ── Refused: the button is itself again. The login puts the focus on the password, as it always meant to.
      await answer.refuse(rpc, true)
      await answer.release()
      await wait(`${button}.getAttribute('aria-busy') === 'false'`, `${what} can be tried again`)
      const failed = await read(button)
      assert.deepEqual({ ...failed, focus: '' }, { ...idle, focus: '' }, what)
      assert.equal(failed.focus, id === 'login' ? 'login-password' : 'button', what)

      // ── Again, three times within one tick: no render in between, one request.
      if (id === 'login') {
        await send('Input.insertText', { text: 'correct horse' })
        await wait("document.querySelector('[data-testid=login-password]').value === 'correct horse'")
      }
      await answer.refuse(rpc, false)
      await answer.hold(rpc)
      await evaluate(`(el => { for (let i = 0; i < 3; i++) { el.click(); el.form?.requestSubmit() } })(${button})`)
      await wait(`${button}.getAttribute('aria-busy') === 'true'`, `${what} is busy again`)
      await settle()
      assert.equal(await asked(rpc), 2, `${what} is sent once more`)
      await answer.release()
      await wait(`!${button}`, `${what} is done`)
      assert.equal(await asked(rpc), 2, what)
      if (id === 'create') await wait("document.activeElement?.dataset.testid === 'btn-board-new'", 'focus is back on the button that opened the form')
      if (id === 'login') await wait(`!!document.querySelector('.ic-shell[data-ic-ready="true"]')`, 'signed in')
    }

    // Enter in the password field sends the login too. The field keeps the focus, and cannot be changed meanwhile.
    const { open, button } = sites.login
    await open(locale)
    await answer.hold('login')
    await enter()
    await wait(`${button}.getAttribute('aria-busy') === 'true'`)
    await enter()
    await send('Input.insertText', { text: 'x' })
    await settle()
    assert.deepEqual(await evaluate("[document.activeElement.dataset.testid, document.activeElement.value]"), ['login-password', 'correct horse'])
    assert.equal(await asked('login'), 1)

    // Esc, the backdrop and the other buttons leave a question alone whose answer is on its way.
    if (locale === 'en') return
    await sites.remove.open(locale, 'td-legend')
    await tabTo(sites.remove.button)
    await answer.hold('todo-action')
    await enter()
    await wait(`${sites.remove.button}.getAttribute('aria-busy') === 'true'`)
    await page.esc()
    await click("document.querySelector('.ic-confirm-backdrop')")
    await page.tab()
    await page.tab()
    await settle()
    assert.equal((await read(sites.remove.button)).focus, 'button', 'Tab goes round: close and the busy button')
    await answer.release()
    await wait("!document.querySelector('.ic-drawer')")
  })
}

busyTest('#463 the room both labels need, no highlight while busy, and a spinner that stands still with reduced motion', async page => {
  const { evaluate, go, send, wait } = page
  const markup = await buttonMarkup()
  await go('&welcome=0')
  await evaluate("document.body.append(Object.assign(document.createElement('div'), { id: 'k463', style: 'position:fixed;inset:0;z-index:999;display:flex;gap:8px;align-items:center;background:var(--surface-base)' })); true")
  const show = html => evaluate(`document.getElementById('k463').innerHTML = ${q(html)}; [...document.getElementById('k463').children].map(el => el.getBoundingClientRect().width)`)

  const pairs = [['newCard.createCard', 'newCard.creating'], ['card.deleteCard', 'confirmDialog.working'], ['guide.openWorkbench', 'guide.finishing'], ['common.save', 'common.saving']]
  for (const [locale, words] of Object.entries(WORDS)) {
    for (const [label, busyLabel] of pairs.map(pair => pair.map(key => words[key]))) {
      const [idle, busy, plain, plainBusy, iconIdle, iconBusy, plainIcon] = await show([
        { label, busyLabel }, { label, busyLabel, busy: true }, { label }, { label: busyLabel },
        { label, busyLabel, icon: true }, { label, busyLabel, icon: true, busy: true }, { label, icon: true },
      ].map(props => markup({ className: 'primary', ...props })).join(''))
      close(idle, busy, `${locale} ${label}`)
      const middles = await evaluate("[...document.querySelectorAll('#k463 button:nth-child(-n+2), #k463 .ic-busy-slot > *')].map(el => (r => r.y + r.height / 2)(el.getBoundingClientRect()))")
      assert.ok(middles.length === 6 && Math.max(...middles) - Math.min(...middles) <= 0.5, `${locale} ${label}: both labels stand in the middle of the button ${q(middles)}`)
      close(idle, Math.max(plain, plainBusy), `${locale} ${label} takes the room of the longer label and no more`)
      close(iconIdle, iconBusy, `${locale} ${label} with an icon`)
      close(iconIdle, plainIcon, `${locale} ${label} with an icon needs no extra room`)
    }
  }

  // The pointer lights up a button that can be pressed, and no other. The Wish Desk has a colour of its own.
  // Reduced motion shortens transitions but does not remove them. Sample each state after its transition.
  const settle = () => waitCssSettled(evaluate, '#k463 button')
  const look = "(s => [s.backgroundColor, s.borderColor, s.color, s.transform].join(' '))(getComputedStyle(document.querySelector('#k463 button')))"
  const mouse = (type, x, y) => send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 })
  for (const className of ['', 'primary', 'danger', 'ghost', 'ic-deck-btn-critique']) {
    for (const busy of [false, true]) {
      await mouse('mouseMoved', 1000, 700)
      await show(markup({ className, label: '保存', busy }))
      await settle()
      const rest = await evaluate(look)
      const at = await evaluate("(r => [r.x + 5, r.y + 5])(document.querySelector('#k463 button').getBoundingClientRect())")
      await mouse('mouseMoved', ...at)
      await wait("document.querySelector('#k463 button').matches(':hover')")
      await settle()
      const hover = await evaluate(look)
      await mouse('mousePressed', ...at)
      await wait("document.querySelector('#k463 button').matches(':active')")
      await settle()
      const down = await evaluate(look)
      await mouse('mouseReleased', ...at)
      const name = `${className || 'plain'} ${busy ? 'busy' : 'idle'}`
      if (busy) assert.deepEqual([hover, down], [rest, rest], name)
      else assert.ok(hover !== rest && down !== hover, `${name}: ${q({ rest, hover, down })}`)
    }
  }

  // Turning is one lap of no length with reduced motion; the ring itself and the words for a screen reader stay.
  await show(markup({ className: 'primary', icon: true, label: '保存', busyLabel: '保存中…', busy: true }))
  const spin = "(s => [s.animationName, s.animationIterationCount, s.opacity, s.visibility])(getComputedStyle(document.querySelector('#k463 svg')))"
  assert.deepEqual(await evaluate(spin), ['ic-spin-slow', '1', '1', 'visible'])
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  assert.deepEqual(await evaluate(spin), ['ic-spin-slow', 'infinite', '1', 'visible'])
})
