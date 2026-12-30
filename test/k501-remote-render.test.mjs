// @tier render @area settings
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { goPage } from '../src/core/remote-access/lan.mjs'
import { fakeProvider, forwarder } from './helpers/k501.mjs'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { renderTest, launchChromium, findChromium, openPage, waitFor, stop, killOnAbort } from './helpers/real-render.mjs'
import { openWithPreferences } from './helpers/render-matrix.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'

const before = process.env.IC_K501_BEFORE === '1'
const capture = before || process.env.IC_K501_EVIDENCE === '1'
renderTest('#501 remote access, existing settings and navigation', {
  skip: !findChromium() && 'Chromium required', timeout: 120_000,
}, async signal => {
  const root = makeTempRoot('ic-k501-render-')
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace') })
  const api = await fakeProvider()
  let port
  const web = createStandaloneServer({ core, remoteOptions: {
    ...api.options, network: forwarder(() => port), interfaces: () => ['::1'],
  } })
  let browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    await core.dispatchRpc('save-settings', { onboardingCompleted: true, allowedHosts: 'desk.example.org' })
    port = (await web.listen(0)).port
    const base = 'http://127.0.0.1:' + port
    browser = await launchChromium({ binary: findChromium(), userDataDir: join(root, 'profile'), extraArgs: [
      '--no-proxy-server', '--host-resolver-rules=MAP home.example.org 127.0.0.1',
      '--ip-address-space-overrides=127.0.0.1:' + port + '=public',
    ] })
    page = await openPage(browser.debugPort)
    const { send, evaluate: ev } = page
    await send('Page.enable')
    if (capture) console.log('Browser', (await send('Browser.getVersion')).product)
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.errs = []; window.q = s => document.querySelector(s);
      addEventListener('error',e=>errs.push(e.message)); addEventListener('unhandledrejection',e=>errs.push(String(e.reason)))` })
    const wait = expr => waitFor(() => ev(expr), 10000, expr, signal)
    const click = async sel => {
      await waitCssSettled(ev, sel, { signal })
      await ev(`q('${sel}').click();true`)
    }
    const tab = name => click('[data-testid=settings-tab-' + name + ']')
    const open = async (width = 1360, theme = 'light', locale = 'zh') => {
      await send('Emulation.setDeviceMetricsOverride', { width, height: width < 600 ? 844 : 960, deviceScaleFactor: 1, mobile: width < 600 })
      await openWithPreferences(page, base + '/?welcome=0&theme=' + theme, { locale, 'welcome-seen': '1' }, signal)
      if (width < 600) {
        await click('[data-testid=mobile-tab-more]')
        return click('[data-testid=more-settings]')
      }
      await click('.ic-sb-foot button[aria-label="' + (locale === 'zh' ? '设置' : 'Settings') + '"]')
    }
    const shoot = async (name, sel) => {
      await waitCssSettled(ev, sel, { signal })
      await ev(`q('${sel}').scrollIntoView({block:'center'});true`)
      await ev(`document.querySelectorAll('.ic-toast .ic-btn.icon').forEach(b=>b.click());true`)
      await wait("!q('.ic-toast')")
      await settleFrames(ev, 3)
      assert.deepEqual(await ev('errs'), [])
      assert.equal(await ev('document.documentElement.scrollWidth - innerWidth'), 0)
      if (capture) {
        const file = join(evidenceOut('k501-visual'), (before ? 'before-' : 'after-') + name + '.png')
        writeFileSync(file, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
      }
    }
    await open()
    await tab('security')
    await shoot('security', before ? '[data-testid=input-allowed-hosts]' : '[data-testid=remote-link]')
    await tab('notifications')
    await shoot('notify', before ? '.ic-push-options input[type=url]' : '[data-testid=board-origin]')
    if (before) return
    const input = async (sel, value) => {
      await wait(`q('${sel}') && !q('${sel}').disabled`)
      await ev(`q('${sel}').focus(); q('${sel}').select();true`)
      await send('Input.insertText', { text: value })
    }
    const change = async (sel, value) => {
      // Status refreshes can remount the select between separate CDP calls.
      await wait(`(() => {
        const field = q('${sel}')
        if (!field || field.disabled) return false
        field.value = '${value}'
        field.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      })()`)
    }
    const id = name => '[data-testid=remote-' + name + ']'
    const phase = state => wait(`q('[data-testid=remote-phase]')?.dataset.phase==='${state}'`)
    await tab('remote')
    await phase('disconnected')
    await shoot('disabled', id('cloud'))
    assert.equal(await ev("q('#ra-credential').disabled && q('[data-testid=remote-connect]').disabled"), true)
    await click(id('login'))
    await input('[data-testid=input-auth-username]', 'demo')
    await input('[data-testid=input-auth-new-password]', 'isolated-password')
    await input('[data-testid=input-auth-confirm-password]', 'isolated-password')
    await click('[data-testid=switch-auth-enabled]')
    await wait("q('[data-testid=switch-auth-enabled]')?.ariaChecked==='true'")
    await tab('remote')
    await input('#ra-credential', api.token)
    await click(id('validate'))
    await change(id('zone'), 'zone1')
    await input(id('prefix'), 'studio')
    await wait("q('[data-testid=remote-preview]')?.textContent === 'https://studio.example.com' && !q('[data-testid=remote-connect]').disabled")
    assert.equal(await ev("q('#ra-credential').value"), '')
    await click(id('connect'))
    await phase('connected')
    const qr = '[data-testid=remote-cloud] .ic-ra-address button[aria-expanded]'
    await click(qr)
    await wait("!!q('[data-testid=remote-cloud] svg[role=img]')")
    await shoot('connected', id('cloud'))
    await click(qr)
    await click('[data-testid=remote-cloud] .ic-ra-address button')
    await wait("!!q('[data-testid=remote-cloud] .lucide-check')")
    for (const [name, color] of [['home', 'green'], ['slow', 'yellow'], ['other', 'red']]) {
      const origin = 'https://' + name + '.example.org' + (name === 'home' ? ':' + port : '')
      await input(id('url'), origin)
      await click(id('detect'))
      await wait(`!!q('[data-health=${color}]')`)
    }
    assert.equal(await ev("document.querySelectorAll('[data-health=red] a').length"), 0)
    await shoot('external', '[data-health=green]')
    await input('[data-testid=input-allowed-hosts]', 'extra.example.org')
    await click('[data-testid=btn-save-settings]')
    await wait("q('[data-testid=allowed-hosts-active]')?.textContent.includes('extra.example.org')")
    await click(id('lan'))
    await wait("q('[data-testid=remote-lan]')?.ariaChecked==='true'")
    await shoot('rules', id('rules'))
    await tab('notifications')
    await wait("q('[data-testid=board-origin]')?.textContent==='https://studio.example.com'")
    assert.equal(await ev("q('[data-testid=push-serverchan-signup]').getAttribute('href')"), 'https://sct.ftqq.com/r/1000083')
    // Keep an unsaved channel edit open across changes to the origin.
    await input('[data-testid=push-url-feishu]', 'https://hooks.example.org/webhook')
    await wait("!!q('[data-testid=push-save]')")
    await tab('remote')
    await change(id('mode'), 'manual')
    await input(id('manual'), 'https://manual.example.org')
    await click(id('apply'))
    await wait("q('[data-testid=remote-origin]')?.textContent==='https://manual.example.org'")
    await tab('notifications')
    await wait("q('[data-testid=board-origin]')?.textContent==='https://manual.example.org'")
    assert.equal(await ev("q('[data-testid=push-url-feishu]').value"), 'https://hooks.example.org/webhook')
    await click('[data-testid=push-save]')
    await wait("!q('[data-testid=push-save]')")
    assert.equal((await core.dispatchRpc('get-notifications')).settings.boardOrigin, 'https://manual.example.org')
    await tab('remote')
    await click('[data-health=green] [data-testid=remote-pin]')
    await wait("q('[data-testid=remote-origin]')?.textContent.startsWith('https://home.example.org')")
    await change(id('mode'), 'follow')
    await click(id('apply'))
    await wait("q('[data-testid=remote-origin]')?.textContent==='https://studio.example.com'")
    const checkZone = async () => {
      const fields = await ev(`(() => {
        const select = q('[data-testid=remote-zone]')
        return [select.value, select.selectedOptions[0].textContent, q('[data-testid=remote-prefix]').value,
          q('[data-testid=remote-preview]')?.textContent]
      })()`)
      assert.deepEqual(fields, ['zone1', 'example.com', 'studio', 'https://studio.example.com'])
    }
    for (const [width, theme] of [[1360, 'light'], [390, 'dark']]) {
      const calls = api.calls.length
      await open(width, theme)
      await tab('remote')
      await phase('connected')
      await wait("q('[data-testid=remote-prefix]').value === 'studio'")
      if (width === 390) await shoot('phone', id('phase'))
      await checkZone()
      assert.equal(api.calls.length, calls, 'reopening must not contact Cloudflare')
      await click(id('zones'))
      await wait("!q('[data-testid=remote-zone]').disabled")
      assert.ok(api.calls.slice(calls).some(c => c.path === '/zones'))
      await checkZone()
    }
    await input(id('prefix'), 'lab')
    await wait("q('[data-testid=remote-preview]')?.textContent === 'https://lab.example.com' && !q('[data-testid=remote-connect]').disabled")
    await input(id('prefix'), 'studio')
    api.deny = '/zones'
    await click(id('zones'))
    await wait("!!q('.ic-ra-alert')")
    await checkZone()
    api.deny = null
    await change(id('zone'), '')
    assert.equal(await ev("q('[data-testid=remote-zone]').value"), '')
    await change(id('zone'), 'zone1')
    await wait("!q('[data-testid=remote-zone]').disabled")
    await checkZone()
    const checkLayout = async () => {
      assert.deepEqual(await ev(`[...document.querySelectorAll('.ic-remote, .ic-ra-line, .ic-ra-group, .ic-ra-address, .ic-ra-grid')]
        .filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>[e.className,e.scrollWidth,e.clientWidth,e.textContent.slice(0,50),[...e.children].map(c=>[c.nodeName,c.offsetWidth,c.scrollWidth,c.clientWidth])])`), [])
      assert.equal(await ev(`[...document.querySelectorAll('.ic-remote :is(small,p,a,label,input,button,select,h2)')].every(e=>parseFloat(getComputedStyle(e).fontSize)>=12)`), true)
    }
    await checkLayout()
    await open(320, 'dark', 'en')
    await tab('remote')
    await phase('connected')
    await checkLayout()
    await open(1360, 'light', 'en')
    await tab('remote')
    await phase('connected')
    await checkLayout()
    await shoot('english', id('external'))
    await click(id('disconnect'))
    await phase('disconnected')
    await open()
    await tab('remote')
    await phase('disconnected')
    await wait("q('[data-testid=remote-prefix]').value === 'studio'")
    await checkZone()
    // Public hostname mapped to this isolated server. Keep browser security defaults, including LAN restrictions.
    const target = 'http://home.example.org:' + port
    const [session] = (await send('Network.getCookies', { urls: [base] })).cookies.filter(c => c.name === 'ic_session')
    assert.ok(session)
    await send('Network.setCookie', { url: target, name: session.name, value: session.value, httpOnly: true, sameSite: 'Strict' })
    await send('Page.navigate', { url: target + '/up' })
    await wait(`location.origin==='${target}' && document.readyState==='complete'`)
    const subrequest = await ev(`fetch('http://[::1]:${port}/up',{mode:'no-cors'}).then(r=>r.type, e=>e.name)`)
    if (capture) console.log('Chromium public to loopback fetch', subrequest)
    await send('Page.navigate', { url: target + '/go' })
    await wait(`location.origin==='http://[::1]:${port}' && location.pathname==='/'`)
    if (capture) console.log('Top-level /go committed the LAN fixture')
    await testFallback(page, signal)
    assert.deepEqual(await ev('errs'), [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await web.close()
    await api.close()
    await core.dispose()
    removeTempRoot(root)
  }
})

// One destination deliberately never commits a document. The original timer must still be able to navigate.
async function testFallback({ send, evaluate }, signal) {
  let publicVisits = 0, attempts = 0, preference = 'lan_first'
  const srv = createServer((req, res) => {
    const publicUrl = 'http://home.example.org:' + srv.address().port
    const lan = 'http://127.0.0.1:' + srv.address().port
    if (req.url === '/go') return goPage(res, publicUrl, lan, preference, false)
    if (req.url !== '/') return res.end()
    if (req.headers.host.startsWith('127.')) { attempts++; return }
    res.setHeader('content-type', 'text/html')
    res.end('<p id="arrived">' + (++publicVisits) + '</p>')
  })
  try {
    srv.listen(0, '127.0.0.1')
    await once(srv, 'listening')
    for (const n of [1, 2]) {
      await send('Page.navigate', { url: 'http://home.example.org:' + srv.address().port + '/go' })
      if (n === 1) {
        await waitFor(() => evaluate(`!!document.querySelector('#lan') && !!document.querySelector('#public')`), 10000, 'two direct links', signal)
        if (capture) writeFileSync(join(evidenceOut('k501-visual'), 'after-fallback.png'),
          Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
      }
      await waitFor(() => evaluate(`document.querySelector('#arrived')?.textContent==='${n}'`), 10000, 'public root', signal)
      assert.equal(attempts, 1)
      preference = 'always_public'
    }
    assert.equal(publicVisits, 2)
  } finally {
    await new Promise(resolve => { srv.close(resolve); srv.closeAllConnections() })
  }
}
