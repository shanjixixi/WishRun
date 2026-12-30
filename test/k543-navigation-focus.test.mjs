// @tier render @area settings board
// Closing one layer should leave a keyboard user at an actionable control.
import assert from 'node:assert/strict'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { seedFonts } from './helpers/k460-font-scale.mjs'
import { openPhonePage, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const id = name => '[data-testid="' + name + '"]'
const options = { skip: !findChromium() && 'Chromium unavailable' }

renderTest('#543 任务深链、建卡、预估、进入和退出高级设置都保留操作焦点', options, signal =>
  withPhonePage(signal, seedFonts, async page => {
    const { size, go, tap, evaluate, wait, key } = page
    const visible = sel => waitCssSettled(evaluate, sel, { signal })
    const activate = async sel => {
      await visible(sel)
      await evaluate(`document.querySelector('${sel}').focus()`)
      await key(' ', 32)
    }
    const focused = async sel => {
      await visible(sel)
      await settleFrames(evaluate, 2)
      assert.equal(await evaluate(`document.activeElement.matches('${sel}')`), true, sel)
    }
    for (const phone of [false, true]) {
      await size(phone ? 390 : 1440, phone ? 844 : 900)
      for (const theme of ['light', 'dark']) {
        await go('&welcome=0&todo=td-review')
        if (theme === 'dark') await evaluate("document.documentElement.dataset.scheme = document.documentElement.dataset.theme = 'dark'")
        await wait("document.activeElement.dataset.testid === 'drawer-close' && !!document.querySelector('.ic-drawer-note-actions')")
        await key('Escape')
        await wait("!document.querySelector('.ic-drawer')")
        await focused(phone ? '.ic-tabbar [aria-current="page"]' : id('todo-card-td-review'))

        const start = id(phone ? 'mobile-tab-more' : 'sidebar-new-btn')
        await tap(start)
        await activate(id(phone ? 'more-new-todo' : 'new-menu-todo'))
        await focused('#ic-card-project')
        await key('Escape')
        await wait("!document.querySelector('#ic-card-project')")
        await focused(start)

        if (phone) await openPhonePage(page, 'settings')
        else await tap('.ic-sidebar [aria-label="设置"]')
        await activate(id('settings-tab-security'))
        await activate(id('preview-maintenance'))
        const space = id('maintenance-space')
        await wait(`document.querySelector('${space}').innerText.includes('仅按已保存')`)
        await focused(space + ' button')
        await key(' ', 32)
        await focused(id('preview-maintenance'))

        for (const entry of ['settings-tab-diagnostics', 'settings-open-diagnostics']) {
          if (entry === 'settings-open-diagnostics') await activate(id('settings-tab-general'))
          await activate(id(entry))
          await focused(id('btn-settings-back-from-advanced'))
          await key(' ', 32)
          await focused(id(entry))
          const tab = entry === 'settings-open-diagnostics' ? 'general' : 'security'
          assert.equal(await evaluate(`document.querySelector('${id('settings-tab-' + tab)}').ariaSelected`), 'true')
        }
        assert.deepEqual(await evaluate('pageErrors'), [])
      }
    }
  }))
