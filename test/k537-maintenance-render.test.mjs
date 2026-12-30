// @tier render @area ops settings
// IC_K537_CAPTURE=before|after with the corresponding web bundle. Isolated, illustrative daily snapshot.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { settleFrames, waitCssSettled, waitUntil } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop } from './helpers/real-render.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const at = 1798445918458
const bytes = 54_275_412
const empty = { removedCount: 0, skippedCount: 0, skippedReasons: {}, errorsCount: 0, bytesFreed: 0, bytesWouldFree: 0, wouldRemoveCount: 0 }
const report = {
  at, ms: 272, topicArchive: { enabled: true, days: 15, candidates: 1, archived: 1 },
  retention: {
    cutoff: at - 30 * 86400000, documentsDeleted: 0, documentsBytesFreed: 0, documentsSkipped: 0, documentsSkippedReasons: {},
    archivedTodos: 8, cardsArchived: 0, wakeDeleted: 0, tokensDeleted: 29, attachmentsDeleted: 0, orphanAttachmentFilesRemoved: 0,
    attachmentsBytesFreed: 0, attachmentsSkippedReasons: {}, attachmentsSkipped: 0,
  },
  logs: { rotated: [{ bytes, replacedBytes: bytes }], deleted: [], errors: [], cap: { rotated: [], deleted: [], errors: [] } },
  hygiene: {
    reason: 'daily', dryRun: false, ms: 100, totals: { bytesFreed: bytes, removed: 1, skipped: 1, errors: 0 },
    backups: { ...empty, kept: 3 }, worktrees: empty, temp: { ...empty, skippedCount: 1, skippedReasons: { 'active-pid': 1 } }, workspace: empty,
    usage: Object.fromEntries(Object.entries({ databases: 760, attachments: 151, backups: 4198, worktrees: 42, logs: 53, workspace: 300, adhoc: 240, evidence: 50, tmp: 10, releases: 64, temp: 8 }).map(([k, mb]) => [k, { bytes: mb * 1024 ** 2 }])),
  },
  kernelRetention: { runInputsCleared: 346, outboxDeleted: 0, outboxKept: 12, receiptsDeleted: 0 },
  memoryGovernance: { total: 307, approved: 258, pending: 0, archived: 49, duplicateGroups: 0, duplicateEntries: 0, staleCandidates: 0, invalidScopes: 0, staleDays: 90 },
}

const capture = process.env.IC_K537_CAPTURE
const binary = findChromium()
renderTest('#537 Settings · daily report, zero expired, directory usage and manual result', {
  skip: !binary && !capture && '未找到 Chromium 或 Chrome',
}, async (signal, t) => {
  const { root, defer } = tempDir(t, 'ic-k537-view-')
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace'), startupRecovery: false, drainOnStartup: false, log: {} })
  defer(() => core.dispose())
  const { db } = core
  const cleanup = t.mock.method(db, 'runRetentionCleanup')
  db.updateSettings({ onboardingCompleted: true, retentionDays: 30 })
  db.saveDocument({ title: 'Observation', content: 'Keep' })
  db.setKv('maintenance.daily', report)
  const web = createStandaloneServer({ core })
  defer(() => web.close())
  const { port } = await web.listen(0)
  const browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
  defer(killOnAbort(signal, () => [browser.proc]))
  defer(() => stop(browser.proc))
  const page = await openPage(browser.debugPort)
  defer(() => page.close())
  const { evaluate, send } = page
  await send('Page.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('infinite-code:locale', new URLSearchParams(location.search).get('lang'))
    window.q = selector => document.querySelector(selector)
    window.faults = []
    for (const event of ['error', 'unhandledrejection']) window.addEventListener(event, e => faults.push(String(e.message || e.reason)))
    const original = console.error
    console.error = (...args) => { faults.push(String(args[0])); original(...args) }
  ` })
  const wait = expr => waitUntil(() => evaluate(`Boolean(${expr})`), { signal, label: expr })
  for (const [name, lang, theme, width] of [['main', 'zh', 'light', 1440], ['phone', 'zh', 'dark', 390], ['en', 'en', 'dark', 1440], ['narrow', 'en', 'light', 320]]) {
    const mobile = width < 860
    const zh = lang === 'zh'
    await send('Emulation.setDeviceMetricsOverride', { width, height: mobile ? 960 : 1280, deviceScaleFactor: 1, mobile })
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/?lang=${lang}&theme=${theme}&welcome=0&case=${name}` })
    await wait(`location.search.endsWith('case=${name}') && document.documentElement.dataset.theme === '${theme}' && innerWidth === ${width} && q('.ic-topbar')`)
    if (mobile) {
      await evaluate("q('.ic-mobile-menu-btn').click()")
      await wait("q('.ic-sidebar.open')")
    }
    await evaluate(`q('nav.ic-sb-foot button[aria-label="${zh ? '设置' : 'Settings'}"]').click()`)
    await wait("q('[data-testid=settings-tab-security]')")
    await evaluate("q('[data-testid=settings-tab-security]').click()")
    await waitCssSettled(evaluate, '[data-settings-panel=security]', { signal, extraExpr: "q('[data-testid=last-daily-retention]')" })
    await evaluate(`window.section = q('[data-testid=btn-retention-cleanup]').closest('section')
      section.scrollIntoView({ block: 'start', behavior: 'instant' })
      if (innerWidth < 860) {
        const top = q('.ic-settings-nav-bar').getBoundingClientRect().bottom
        const offset = section.getBoundingClientRect().top - top - 10
        if (offset < 0) q('.ic-main .ic-page-scroll').scrollBy({ top: offset, behavior: 'instant' })
      }
      document.fonts.ready.then(() => true)`)
    await settleFrames(evaluate)
    if (zh && ['before', 'after'].includes(capture)) {
      const dir = evidenceOut('k537-visual')
      mkdirSync(dir, { recursive: true })
      const clip = mobile ? undefined : await evaluate(`(() => {
        const r = section.getBoundingClientRect()
        return { x: r.x - 14, y: Math.max(0, r.y - 8), width: r.width + 28, height: 980, scale: 1.5 }
      })()`)
      const { data } = await send('Page.captureScreenshot', { format: 'png', clip })
      writeFileSync(join(dir, `${capture}-${name}.png`), Buffer.from(data, 'base64'))
    }
    if (capture === 'before') {
      assert.match(await evaluate('section.innerText'), /0 B/)
      continue
    }
    const content = await evaluate('section.innerText')
    for (const value of ['51.8 MB', '272', '346', '307', '258', '49', '4.10 GB', '300.0 MB']) assert.ok(content.includes(value), value)
    for (const part of zh
      ? ['运行成功', '预计下次 2026/12/29 16:18', '本次没有过期文档', '2026/11/28 16:18', '归档 1 个', '归档任务卡 8', '过期令牌 29', '进程仍在使用', '双库备份']
      : ['Completed', 'Next run 12/29/2026, 16:18', 'No expired documents', '11/28/2026, 16:18', 'Archived 1', 'Tasks archived 8', 'Expired tokens cleared 29', 'In use', 'database backups']) {
      assert.ok(content.includes(part), part + ' · ' + name)
    }
    assert.doesNotMatch(content, /active-pid|maintenance\.\w+|undefined|NaN|\{\w+\}/)
    const calls = cleanup.mock.callCount()
    await evaluate("q('[data-testid=preview-maintenance]').click()")
    await wait(`q('[data-testid=maintenance-space]')?.innerText.includes('${zh ? '仅按已保存' : 'Read-only estimate'}')`)
    assert.equal(cleanup.mock.callCount(), calls)
    assert.equal(db.getKv('hygiene.last', null), null)
    await evaluate("q('[data-testid=maintenance-space] button').click()")
    await wait("q('[data-testid=preview-maintenance]') && section.innerText.includes('4.10 GB')")
    const expired = db.saveDocument({ title: 'Old', kind: 'report', content: 'Removable' })
    db.db.prepare('UPDATE documents SET updated_at=1 WHERE id=?').run(expired.id)
    assert.equal(db.countDocuments(), 2)
    await evaluate(`const button = q('[data-testid=btn-retention-cleanup]'); button.click(); button.click()`)
    await wait(`q('[data-testid=manual-retention-result]')?.innerText.includes('${zh ? '删除 1' : 'Deleted 1'}') && q('[data-testid=btn-retention-cleanup]').getAttribute('aria-busy') === 'false'`)
    assert.equal(db.countDocuments(), 1)
    assert.equal(cleanup.mock.callCount(), calls + 1)
    assert.ok(await evaluate("section.innerText.includes('51.8 MB')"))
    assert.deepEqual(await evaluate('faults'), [])
    assert.equal(await evaluate('section.scrollWidth <= section.clientWidth + 1'), true, name)
    assert.deepEqual(db.getKv('maintenance.daily'), report)
    if (name === 'narrow') {
      db.setKv('maintenance.daily', {
        ...report, memoryGovernance: { error: 'private details' },
        retention: { ...report.retention, documentsSkipped: 2, documentsSkippedReasons: { batch_limit: 2 } },
        hygiene: { ...report.hygiene, dryRun: true, totals: { bytesWouldFree: bytes, wouldRemove: 1, errors: 0, skipped: 1 } },
      })
      await evaluate("q('[data-testid=settings-tab-memory]').click()")
      await wait("!q('[data-testid=last-daily-retention]')")
      await evaluate("q('[data-testid=settings-tab-security]').click()")
      await wait("q('[data-testid=last-daily-retention]')?.innerText.includes('Errors detected')")
      const failed = await evaluate("q('[data-testid=last-daily-retention]').innerText")
      assert.match(failed, /dry run.*51.8 MB/)
      assert.match(failed, /Batch limit reached/)
      assert.doesNotMatch(failed, /private details|No expired documents/)
    }
  }
})
