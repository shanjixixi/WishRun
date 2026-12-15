// #84 Quota strip chips must not be cut off on phones (360-430px), checked on a real render.
//
// `document.documentElement.scrollWidth === clientWidth` cannot detect this: a chip cut off by an
// ancestor with overflow-x hidden/clip/auto/scroll never widens the document. This test boots a real
// --no-engine kernel on a temp data dir, seeds three enabled quota providers (same shapes as the
// production rows: Kimi 77% / Grok 99% / DeepSeek ¥10.17), renders the workbench in headless
// Chromium over CDP and runs test/helpers/k84-clip-judge.js, which walks every ancestor of every
// strip control and reports each non-visible-overflow ancestor the control sticks out of.
//
// Skips (with the reason) only when no Chromium / Chrome binary exists on this machine.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, sleep, startKernel, stop, waitFor } from './helpers/real-render.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const JUDGE = readFileSync(new URL('./helpers/k84-clip-judge.js', import.meta.url), 'utf8')
const ITEMS = '.ic-quota-lead, .ic-quota-chip, .ic-quota-action-btn, .ic-quota-more'

const CHROMIUM = findChromium()

renderTest('#84 quota strip: no control is cut off by a clipping ancestor at 360/390/430 (and 768/1024 stay intact)',
  { skip: CHROMIUM ? false : 'no Chromium/Chrome binary found (set INFINITE_CODE_CHROMIUM)', timeout: 90000 },
  async signal => {
    const root = mkdtempSync(join(tmpdir(), 'ic-k84-'))
    const [port, mcpPort, debugPort] = await freePorts(3)
    const { proc: kernel, dataDir, base } = startKernel({ repo: REPO, root, port, mcpPort })
    let browser = null
    let page = null
    const unwatch = killOnAbort(signal, () => [browser?.proc, kernel])
    try {
      await waitFor(async () => (await fetchBounded(`${base}/api/system/info`, {}, 3000)).ok, 'kernel')
      await rpc(base, 'save-settings', { onboardingCompleted: true })

      const db = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'))
      const now = Date.now()
      const rows = [
        ['kimi', 'Kimi 订阅', { status: 'ok', plan: '订阅', windows: [{ name: '5h', remainingPct: 77 }, { name: '周', remainingPct: 90 }], checkedAt: now }],
        ['grok', 'Grok 订阅', { status: 'ok', plan: '订阅', windows: [{ name: '日', remainingPct: 99 }], checkedAt: now }],
        ['deepseek', 'DeepSeek 余额', { status: 'ok', plan: '可用', balance: '¥10.17', balanceDetail: '¥10.17', windows: [], checkedAt: now }],
      ]
      db.exec('DELETE FROM quota_providers')
      const ins = db.prepare(`INSERT INTO quota_providers (id, provider, label, harness, auth_mode, credential_path, api_key, base_url, enabled, status_json, last_checked_at, created_at, updated_at)
        VALUES (?, ?, ?, '', 'native', '', '', '', 1, ?, ?, ?, ?)`)
      rows.forEach(([id, label, st], i) => ins.run(id, id, label, JSON.stringify(st), now, now + i, now + i))
      db.close()

      browser = await launchChromium({ binary: CHROMIUM, debugPort, userDataDir: join(root, 'chrome') })
      page = await openPage(debugPort)

      const results = {}
      for (const width of [360, 390, 430, 768, 1024]) {
        await page.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false })
        await page.send('Page.navigate', { url: `${base}/?w=${width}` })
        await waitFor(() => page.evaluate(`document.querySelectorAll('[data-testid^="quota-strip-chip-"]').length === 3`), `strip @${width}`)
        await sleep(150)
        results[width] = await page.evaluate(`(${JUDGE})('[data-testid="workbench-quota-strip"]', ${JSON.stringify(ITEMS)})`)
      }

      for (const [width, r] of Object.entries(results)) {
        assert.ok(r.found, `strip not rendered @${width}`)
        const chips = r.items.filter(i => i.testid.startsWith('quota-strip-chip-'))
        assert.equal(chips.length, 3, `@${width} expected 3 quota chips`)
        const cut = r.items.filter(i => i.clipped).map(i => `${i.text} right=${i.right} clippedBy=${i.clippedBy.map(c => `${c.el}(${c.overflowX})@${c.right}`).join(',')}`)
        assert.deepEqual(cut, [], `@${width}px: ${r.clippedCount} strip control(s) stick out of a clipping ancestor`)
        for (const i of r.items) {
          assert.equal(i.pastMainRight, false, `@${width}px: ${i.text} right=${i.right} > .ic-main right=${r.mainRight}`)
          assert.equal(i.clickable, true, `@${width}px: centre of ${i.text} does not hit it`)
        }
      }
      // "详情 >" stays the right-most control on the last row.
      for (const width of [360, 390, 430]) {
        const r = results[width]
        const detail = r.items.find(i => i.testid === 'quota-strip-detail')
        const sameRow = r.items.filter(i => Math.min(i.top + i.height, detail.top + detail.height) - Math.max(i.top, detail.top) > 2)
        assert.ok(detail.right >= Math.max(...sameRow.map(i => i.right)) - 0.5, `@${width}px: 详情 is not right-most on its row`)
        assert.ok(detail.top + detail.height >= Math.max(...r.items.map(i => i.top + i.height)) - 0.5, `@${width}px: 详情 is not on the last row`)
        assert.ok(r.mainRight - detail.right <= 16, `@${width}px: 详情 right=${detail.right} is not pinned to the right edge (${r.mainRight})`)
      }
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc, 'SIGKILL')
      await stop(kernel, 'SIGTERM')
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })
