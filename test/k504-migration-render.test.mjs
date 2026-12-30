// @tier render @area settings
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { issueCode } from '../src/core/migration/restore.mjs'
import { exportBundle } from '../src/core/migration/bundle.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { openWithPreferences } from './helpers/render-matrix.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const capture = process.env.IC_K504_EVIDENCE
const before = capture === 'before'
const dir = capture ? evidenceOut('k504-visual') : ''

renderTest('#504 storage and first launch reach the migration assistant', {
  timeout: 120_000, skip: binary ? false : 'Chromium required',
}, async signal => {
  const root = makeTempRoot('ic-k504-render-')
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace') })
  const web = createStandaloneServer({ core, webDistDir:before ? process.env.IC_K504_BASELINE : undefined })
  let browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    const origin = 'http://127.0.0.1:' + (await web.listen(0)).port
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__errors = []
      addEventListener('error', e => window.__errors.push(String(e.message || e)))
      addEventListener('unhandledrejection', e => window.__errors.push(String(e.reason?.message || e.reason)))` })
    const wait = (js, why) => waitFor(() => evaluate(js), 12000, why, signal)
    const visible = sel => wait(`!!document.querySelector(${JSON.stringify(sel)})?.getClientRects().length`, sel)
    const click = async sel => {
      await visible(sel)
      await evaluate(`document.querySelector(${JSON.stringify(sel)}).click(); true`)
    }
    const shot = async (name, sel) => {
      await visible(sel)
      await waitCssSettled(evaluate, sel)
      await settleFrames(evaluate, 3)
      assert.deepEqual(await evaluate('window.__errors'), [])
      assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth + 1'))
      if (!dir || capture === 'before-scrim' && !name.startsWith('wizard-') ||
          capture === 'after-scrim' && !/^(wizard|import|preflight)-/.test(name)) return
      mkdirSync(dir, { recursive: true })
      // The outline is an evidence annotation only.
      await evaluate(`document.querySelector(${JSON.stringify(sel)}).style.outline='2px dashed #d89229'; true`)
      await settleFrames(evaluate, 2)
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(dir, (capture === 'after-scrim' ? 'after' : capture) + '-' + name + '.png'), Buffer.from(data, 'base64'))
      await evaluate(`document.querySelector(${JSON.stringify(sel)}).style.removeProperty('outline'); true`)
    }
    for (const [width, height, theme, locale] of [[1312, 818, 'light', 'zh'], [390, 844, 'dark', 'zh'], [1120, 760, 'dark', 'en']]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 })
      if (width === 1312) {
        await openWithPreferences(page, origin + '/?theme=light', { locale }, signal)
        await visible('[data-testid=guide-engine-count]')
        await visible('[data-testid=guide-step-0] .ic-break-url')
        // Conceal the absolute diagnostic path in both evidence captures.
        await evaluate('document.querySelector("[data-testid=guide-step-0] .ic-break-url").style.visibility="hidden";true')
        await shot('startup-1312',before ? '[data-testid=guide-step-0]' : '[data-testid=migration-start]')
        if (!before) {
          await click('[data-testid=migration-start]')
          await visible('[data-testid=migration-file]')
          await click('[data-testid=migration-close]')
        }
      }
      await core.dispatchRpc('save-settings', { onboardingCompleted: true })
      await openWithPreferences(page, origin + '/?theme=' + theme + '&welcome=0', { locale, 'welcome-seen': '1' }, signal)
      if (width < 600) await click('.ic-topbar button[aria-label="打开导航"]')
      await click('.ic-sb-foot button[aria-label="' + (locale === 'zh' ? '设置' : 'Settings') + '"]')
      await click('.ic-settings-adv-tab')
      await click('[data-testid=adv-nav-storage]')
      await visible('[data-testid=storage-table]')
      await wait('document.querySelector("[data-testid=adv-section-storage]").getBoundingClientRect().top < innerHeight / 2', 'storage anchor')
      const entry = '[data-testid=migration-open]'
      if (locale === 'zh') await shot('storage-' + width, before ? '[data-testid=btn-storage-refresh]' : entry)
      if (!before) {
        await click(entry)
        await shot('wizard-' + width, '[data-testid=migration-dialog]')
        const [actual, expected] = await evaluate(`(() => {
          const dialog = document.querySelector('[data-testid=migration-dialog]')
          const sample = document.createElement('span')
          sample.style.backgroundColor = 'var(--scrim)'
          dialog.append(sample)
          const colors = [getComputedStyle(dialog, '::backdrop').backgroundColor, getComputedStyle(sample).backgroundColor]
          sample.remove()
          return colors
        })()`)
        assert.equal(actual, expected, 'migration backdrop follows the active theme')
        assert.ok(await evaluate('document.querySelector("[data-testid=migration-dialog]").scrollWidth <= document.querySelector("[data-testid=migration-dialog]").clientWidth + 1'))
        if (locale === 'en') assert.doesNotMatch(await evaluate('document.querySelector("[data-testid=migration-dialog]").innerText'), /\p{Script=Han}/u)
        await click('[data-testid=migration-import]')
        await visible('[data-testid=migration-file]')
        if (width===1312) {
          await shot('import-1312','[data-testid=migration-dialog]')
          // Isolated single-instance browser preflight. Never confirm or switch here.
          const dataDir = join(root,'data')
          createSessionRuntime({dataDir,adapters:{}}).close()
          const demo = core.db.saveAgent({name:'Example',harness:'hermes-acp',model:'example-model',baseUrl:'http://127.0.0.1:8844',authMode:'custom'})
          const password = randomUUID()
          await exportBundle({dataDir,dir:root,password})
          const {root:dom} = await send('DOM.getDocument')
          const {nodeId} = await send('DOM.querySelector',{nodeId:dom.nodeId,selector:'[data-testid=migration-file]'})
          await send('DOM.setFileInputFiles',{nodeId,files:[join(root,'backup.wrbackup')]})
          await evaluate(`[...document.querySelectorAll('.ic-mig input[type=password]')].forEach((el,i)=>{
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify([password,issueCode(dataDir)])}[i])
            el.dispatchEvent(new Event('input',{bubbles:true}))
          });true`)
          await click('[data-testid=migration-submit]:enabled')
          await visible('[data-testid=migration-cancel]')
          await evaluate(`document.querySelectorAll('.ic-mig details').forEach(el=>{el.open=el.querySelector('summary').innerText.includes('Example')});true`)
          await shot('preflight-1312','[data-testid=migration-dialog]')
          assert.ok((await evaluate('document.querySelector(".ic-mig").innerText')).includes('本地网关'))
          await click('[data-testid=migration-cancel]')
          await visible('[data-testid=migration-file]')
          assert.equal(core.db.getAgent(demo.id).model,'example-model')
        }
        await click('[data-testid=migration-close]')
      }
    }
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    web.server.closeAllConnections?.()
    await web.close()
    await core.dispose()
    removeTempRoot(root)
  }
})
