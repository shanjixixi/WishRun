// @tier render @area settings
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ENGINE_LOGO_SPECS } from '../frontend/src/lib/engine-logos.js'
import { createCoreEngine } from '../src/core/index.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { waitCssSettled } from './helpers/deterministic.mjs'
import { evidenceOut, REPO_ROOT } from './helpers/evidence-out.mjs'
import { decodePng } from './helpers/png.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop } from './helpers/real-render.mjs'
import { openWithPreferences } from './helpers/render-matrix.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidence = process.env.IC_K545_EVIDENCE && evidenceOut('k545-visual')
const installed = ['claude-acp', 'codex-acp', 'cursor-cli', 'dsh-acp', 'antigravity-cli', 'hermes-acp', 'kimi-acp', 'grok-acp', 'pi-rpc']

// Runs in Chromium. Decode the actual CSS image, including rows below the fold.
async function inspect(selector) {
  const slots = document.querySelectorAll(selector + ' .ic-engine-logo')
  return Promise.all([...slots].map(async slot => {
    const row = slot.closest('[data-state]')
    const id = row.dataset.testid.replace(/^(engine|harness)-row-/, '')
    const svg = slot.querySelector('svg[role=img]')
    const label = row.querySelector('.ic-engine-title > span, .ic-harness-name').textContent
    const bg = getComputedStyle(svg).backgroundImage
    if (!bg.startsWith('url("data:image/')) throw new Error(id + ' has no local artwork')
    const image = new Image()
    image.src = JSON.parse(bg.slice(4, -1))
    await image.decode()
    const r = slot.getBoundingClientRect()
    const g = svg.getBoundingClientRect()
    const at = y => slot.contains(document.elementFromPoint(r.x + r.width / 2, y))
    return {
      id, key: slot.dataset.engineLogo, label, alt: svg.getAttribute('aria-label'),
      size: [r.width, r.height, g.width, g.height, g.x - r.x, g.y - r.y],
      gap: slot.nextElementSibling.getBoundingClientRect().left - r.right,
      visible: at(g.top + 1) && at(g.bottom - 1), x: Math.round(g.x), y: Math.round(g.y),
      src: image.src,
    }
  }))
}

async function checkArtwork(icon, size, theme, screenshot) {
  const { id, key, src, x, y } = icon
  assert.equal(key, id)
  assert.equal(icon.alt, icon.label + ' 引擎图标', id)
  assert.deepEqual(icon.size, [size, size, size - 4, size - 4, 2, 2], id)
  assert.ok(icon.gap >= 0, id + ' overlaps its name')
  const file = join(REPO_ROOT, 'frontend/assets/engines', ENGINE_LOGO_SPECS[id].source)
  const dark = file.replace(/\.svg$/, '-dark.svg')
  const expected = readFileSync(theme === 'dark' && existsSync(dark) ? dark : file)
  assert.match(src, /^data:image\/(?:svg\+xml|png)[,;]/)
  const actual = Buffer.from(await (await fetch(src)).arrayBuffer())
  assert.ok(actual.equals(expected), id + ' differs from local ' + theme + ' asset')
  if (!icon.visible) return
  // A decoded image can still be invisible against the current background.
  const { pixels, width, bpp } = screenshot
  const light = []
  for (let j = y; j < y + size - 4; j++) {
    for (let i = x; i < x + size - 4; i++) {
      const p = (j * width + i) * bpp
      light.push((pixels[p] + pixels[p + 1] + pixels[p + 2]) / 3)
    }
  }
  assert.ok(Math.max(...light) - Math.min(...light) > 60, id + ' is indistinct on ' + theme)
}

renderTest('#545 设置的已安装、未安装与能力矩阵在桌面和手机明暗主题下显示本地引擎图标', {
  skip: !binary && !evidence && 'Chromium unavailable',
}, async (signal, t) => {
  const { root, defer } = tempDir(t, 'ic-k545-render-')
  const registry = createHarnessRegistry()
  const ids = registry.list().map(m => m.id)
  const core = createCoreEngine({
    registry, dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace'),
    discoveryEnv: { PATH: root, HOME: root }, discoveryHome: root, log: {},
  })
  defer(() => core.dispose())
  await core.startupRecovery
  core.db.updateSettings({ onboardingCompleted: true })
  // Real manifests. Keep both groups populated without probing or updating any local CLI.
  const dispatch = core.dispatchRpc
  core.dispatchRpc = async (name, ...args) => {
    if (name === 'check-harness-updates') return { results: [] }
    const result = await dispatch(name, ...args)
    if (name === 'get-state' && result.harnesses) {
      for (const h of result.harnesses) {
        h.status = installed.includes(h.id)
          ? { state: 'available', installed: true }
          : { state: 'not-installed', installed: false, install: h.status.install }
      }
    }
    return result
  }
  const web = createStandaloneServer({ core })
  defer(() => web.close())
  const { port } = await web.listen(0)
  const browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
  defer(() => stop(browser.proc))
  defer(killOnAbort(signal, () => [browser.proc]))
  const page = await openPage(browser.debugPort)
  defer(() => page.close())
  const { send, evaluate } = page
  await send('Page.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.errors = []
    addEventListener('error', e => errors.push(e.message))
    addEventListener('unhandledrejection', e => errors.push(String(e.reason)))
    console.error = (...args) => errors.push(args.join(' '))
  ` })
  const settle = selector => waitCssSettled(evaluate, selector, { signal })
  const click = async selector => {
    await settle(selector)
    await evaluate(`document.querySelector('${selector}').click()`)
  }
  if (evidence) mkdirSync(evidence, { recursive: true })
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const mobile = width === 390
    await send('Emulation.setDeviceMetricsOverride', { width, height, mobile, deviceScaleFactor: 1 })
    for (const theme of ['light', 'dark']) {
      await openWithPreferences(page, `http://127.0.0.1:${port}/?theme=${theme}&welcome=0`, { locale: 'zh' }, signal)
      assert.deepEqual(await evaluate('[innerWidth, innerHeight, document.documentElement.dataset.theme]'), [width, height, theme])
      const visible = new Set()
      const check = async (name, selector, expected, size, anchor = selector) => {
        await settle(selector + ' .ic-engine-logo')
        await evaluate(`document.querySelector('${anchor}').scrollIntoView({ block: 'center', behavior: 'instant', inline: 'nearest' })`)
        await settle(anchor)
        if (name === 'matrix') await settle('[data-testid=adv-nav-config][aria-current=location]')
        const icons = await evaluate(`(${inspect})('${selector}')`)
        assert.deepEqual(icons.map(icon => icon.id).sort(), [...expected].sort())
        assert.ok(icons.filter(icon => icon.visible).length >= 3, name + ' visible rows')
        assert.equal(await evaluate('document.documentElement.scrollWidth'), width)
        assert.deepEqual(await evaluate('errors'), [])
        const { data } = await send('Page.captureScreenshot', { format: 'png' })
        const png = Buffer.from(data, 'base64')
        const screenshot = decodePng(png)
        assert.deepEqual([screenshot.width, screenshot.height], [width, height])
        for (const icon of icons) {
          await checkArtwork(icon, size, theme, screenshot)
          if (icon.visible) visible.add(icon.id)
        }
        if (evidence) writeFileSync(join(evidence, `after-${width}-${theme}-${name}.png`), png)
      }
      // Two scroll positions per list on phones so every logo has a pixel check in both themes.
      const list = async (name, expected, size) => {
        const selector = `[data-testid=settings-${name}-harnesses]`
        const row = id => `[data-testid=engine-row-${id}]`
        const ordered = ids.filter(id => expected.includes(id))
        await check(name, selector, expected, size, mobile ? row(ordered[2]) : selector)
        if (mobile) await check(name + '-end', selector, expected, size, row(ordered.at(-3)))
      }
      if (mobile) {
        await click('[data-testid=mobile-tab-more]')
        await click('[data-testid=more-settings]')
      } else await click('.ic-sb-foot button[aria-label="设置"]')
      await click('[data-testid=settings-tab-agents]')
      await list('installed', installed, 26)
      await click('[data-testid=settings-missing-harnesses] .ic-set-disclosure-head')
      await settle('[data-testid=settings-missing-harnesses] .ic-set-disclosure-chevron')
      await list('missing', ids.filter(id => !installed.includes(id)), 24)
      assert.deepEqual([...visible].sort(), [...ids].sort(), `${width} ${theme} visible engine artwork`)
      await click('[data-testid=settings-tab-diagnostics]')
      await click('[data-testid=row-harness-matrix] .ic-set-disclosure-head')
      await click('.ic-harness-group-toggle')
      await check('matrix', '[data-testid=harness-matrix]', ids, 22, '[data-testid=harness-row-codex-acp]')
    }
  }
})
