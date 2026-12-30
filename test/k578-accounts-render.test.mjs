// @tier render @area shell settings
// #578 Real Chromium: two people take turns at one computer. The administrator adds the second one in the settings,
// each signs in with an own password and finds only the own work, a tab left open follows whoever signed in last, and
// with the second account gone the workbench looks as it did before.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setPasswordInDb } from '../src/auth.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const ADMIN = ['wufan', 'k578-admin-Pass-01']
const LIN = ['Lin', 'k578-lin-Pass-02']
const at = id => `document.querySelector('[data-testid="${id}"]')`

renderTest('#578 two people share one browser: each sees the own work, and one person sees nothing of accounts', {
  skip: binary ? false : 'no Chromium/Chrome binary found (set INFINITE_CODE_CHROMIUM)', timeout: 90_000,
}, async signal => {
  const root = makeTempRoot('ic-k578-render-')
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace') })
  const web = createStandaloneServer({ core })
  let browser
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    await core.dispatchRpc('save-settings', { onboardingCompleted: true })
    setPasswordInDb(core.db, { username: ADMIN[0], password: ADMIN[1], enable: true })
    const { project } = await core.dispatchRpc('add-project', { name: 'Trading desk' })
    await core.dispatchRpc('create-topic', { title: 'Quote delays', projectId: project.id })
    const url = `http://127.0.0.1:${(await web.listen(0)).port}/`
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })

    const tab = async options => {
      const page = await openPage(browser, options)
      const { send, evaluate } = page
      await send('Page.enable')
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
      await send('Page.addScriptToEvaluateOnNewDocument', { source: `if (!localStorage['infinite-code:locale']) {
        localStorage['infinite-code:locale'] = 'en'; localStorage['infinite-code:welcome-seen'] = '1' }
        window.__errors = []
        addEventListener('error', e => window.__errors.push(String(e.message || e)))
        addEventListener('unhandledrejection', e => window.__errors.push(String(e.reason?.message || e.reason)))` })
      const wait = (js, what = js) => waitFor(() => evaluate(js), undefined, what, signal)
      const click = async id => {
        await wait(`!!${at(id)} && !${at(id)}.disabled`, id)
        await evaluate(`${at(id)}.click()`)
      }
      const type = async (id, text) => {
        await wait(`!!${at(id)}`, id)
        await evaluate(`(() => { const el = ${at(id)}
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(text)})
          el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      }
      return {
        send, evaluate, wait, click, type,
        ready: () => wait(`!!document.querySelector('.ic-shell[data-ic-ready="true"] .ic-topbar')`, 'workbench'),
        open: label => evaluate(`document.querySelector('.ic-rail-btn[aria-label="${label}"]').click()`),
        text: () => evaluate('document.body.innerText'),
        async signIn([name, password]) {
          await type('login-username', name)
          await type('login-password', password)
          await click('login-submit')
          await this.ready()
        },
        noErrors: async () => assert.deepEqual(await evaluate('window.__errors'), []),
      }
    }

    // One person: the name is nowhere, only the settings offer to add somebody.
    const page = await tab()
    await page.send('Page.navigate', { url })
    await page.signIn(ADMIN)
    await page.wait(`document.body.innerText.includes('Trading desk')`)
    assert.deepEqual(await page.evaluate(`[!!${at('quota-strip-empty')}, !!${at('topbar-account')}]`), [true, false])
    await page.open('Agent team')
    await page.wait(`!!${at('btn-new-agent')}`)
    assert.equal(await page.evaluate(`!!${at('agents-team')}`), false)

    // Two passwords that differ are refused, then Lin is added. Now the workbench says whose it is.
    await page.open('Settings')
    await page.click('settings-tab-security')
    await page.click('account-add')
    await page.type('account-username', LIN[0])
    await page.type('account-newPassword', LIN[1])
    await page.type('account-confirmPassword', 'something else')
    await page.click('account-save')
    await page.wait(`!!${at('account-error')}`)
    assert.equal(core.db.accounts.list().length, 0)
    await page.type('account-confirmPassword', LIN[1])
    await page.click('account-save')
    await page.wait(`${at('topbar-account')}?.innerText.trim() === 'wufan'`)
    const [lin] = core.db.accounts.list()
    await page.wait(`!!${at(`account-${lin.id}`)}`)
    await page.open('Agent team')
    await page.wait(`${at('agents-team')}?.options.length === 2`)
    await page.noErrors()

    // The administrator leaves a second tab open and hands the first one over.
    const left = await tab({ newTab: true })
    await left.send('Page.navigate', { url })
    await left.ready()
    await left.wait(`document.body.innerText.includes('Trading desk')`)
    await page.click('topbar-logout')
    await page.wait(`!!${at('login-page')}`)
    await page.signIn(LIN)
    await page.wait(`${at('topbar-account')}?.innerText.trim() === 'Lin'`)
    assert.doesNotMatch(await page.text(), /Trading desk|Quote delays|wufan/)
    await left.wait(`${at('topbar-account')}?.innerText.trim() === 'Lin' && !document.body.innerText.includes('Trading desk')`, 'the other tab follows')

    // Setting up a quota monitor is the administrator's business, so Lin is not asked to.
    assert.deepEqual(await page.evaluate(`[!!document.querySelector('.ic-shell'), !!${at('quota-strip-empty')}]`), [true, false])

    // Lin reads the own team and changes only the own password.
    await page.open('Agent team')
    await page.wait(`!!document.querySelector('.ic-agent-chief-tile')`)
    await page.evaluate(`document.querySelector('.ic-agent-chief-tile').click()`)
    await page.wait(`!!${at('agent-readonly')}`)
    assert.deepEqual(await page.evaluate(`({ add: !!${at('btn-new-agent')}, team: !!${at('agents-team')},
      open: [...${at('agent-readonly')}.querySelectorAll('input, select, textarea, button')].filter(el => !el.matches(':disabled')).length })`),
    { add: false, team: false, open: 0 })
    await page.open('Settings')
    await page.click('settings-tab-security')
    await page.wait(`!!${at('account-current')}`)
    assert.equal(await page.evaluate(`document.querySelectorAll('[data-testid^="settings-tab-"]').length`), 3)
    assert.equal(await page.evaluate(`!!${at('settings-accounts')}`), false)

    // Lin's work reaches Lin's page, the administrator's does not.
    const mine = core.db.createProject({ name: 'Thesis', accountId: lin.id })
    await core.dispatchRpc('create-topic', { title: 'Quotes again', projectId: project.id })
    await page.send('Page.reload')
    await page.ready()
    await page.wait(`document.body.innerText.includes('Thesis')`)
    assert.doesNotMatch(await page.text(), /Trading desk|Quote/)
    await page.noErrors()

    // Back to the administrator, who removes Lin: Lin's project is the administrator's now, the name disappears.
    await page.click('topbar-logout')
    await page.wait(`!!${at('login-page')}`)
    await page.signIn(ADMIN)
    await page.wait(`document.body.innerText.includes('Trading desk')`)
    assert.doesNotMatch(await page.text(), /Thesis/)
    await page.open('Settings')
    await page.click('settings-tab-security')
    await page.click(`account-delete-${lin.id}`)
    await page.click('confirm-delete-account-confirm')
    await page.wait(`!${at('topbar-account')} && !${at(`account-${lin.id}`)}`, 'one person again')
    assert.equal(core.db.accounts.list().length, 0)
    assert.equal(core.db.getProject(mine.id).accountId, '')
    await page.wait(`document.body.innerText.includes('Thesis')`)
    await page.noErrors()
  } finally {
    unwatch()
    await stop(browser?.proc)
    web.server.closeAllConnections()
    await web.close()
    await core.dispose?.()
    removeTempRoot(root)
  }
})
