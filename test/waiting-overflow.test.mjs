// IC_WAITING_EVIDENCE=1 node --test test/waiting-overflow.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { evidenceOut, REPO_ROOT } from './helpers/evidence-out.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'

const binary = findChromium()
const evidence = process.env.IC_WAITING_EVIDENCE === '1' && evidenceOut('k86-waiting-overflow')
const labels = [
  '先保留现有星图收藏列表，等新版离线地图在手机和桌面都通过验证后，再把用户保存的观测位置和备注一起迁移过去',
  '仅导入观测记录，使用离线索引 StarAtlasOfflineObservationHistoryWithoutLocationOrPersonalNotes',
  '稍后决定', '取消迁移',
]

async function seed(root) {
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws') })
  try {
    await core.startupRecovery
    core.db.updateSettings({ onboardingCompleted: true })
    const { id } = core.db.createTopic({ title: '星图收藏迁移' })
    core.db.appendTopicMessage(id, { role: 'user', content: '帮我把收藏的星图迁移到新版离线地图。' })
    await core.orchestrator.askUser({
      topicId: id, title: '新版离线地图上线后，旧版星图中收藏的观测位置、历史记录和备注是否需要一起迁移？',
      why: '旧版索引 StarAtlasSavedObservationLocationsAndPersonalNotesFromDesktop 与新版格式不兼容。',
      options: [{ label: labels[0], recommended: true }, ...labels.slice(1)],
    })
    core.db.updateTopic(id, { queuePaused: true }) // 收下答复，避免启动引擎。
  } finally {
    core.dispose()
  }
}

async function measure() {
  await document.fonts.ready
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const card = document.querySelector('.ic-waiting-card')
  const row = card.querySelector('.ic-row')
  const size = el => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth })
  const textSize = el => {
    const range = document.createRange()
    range.selectNodeContents(el)
    return { ...size(el), lines: new Set([...range.getClientRects()].map(r => r.top)).size }
  }
  const options = [...row.querySelectorAll('button.ic-btn.sm')].map(el => {
    const { x, y, width, height } = el.getBoundingClientRect()
    return {
      ...textSize(el), y, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight,
      text: el.textContent, className: el.className,
      reachable: el.contains(document.elementFromPoint(x + width / 2, y + height / 2)),
    }
  })
  return {
    width: innerWidth, height: innerHeight, theme: document.documentElement.dataset.theme,
    pane: size(card.closest('.ic-chat-pane')), card: size(card), title: textSize(card.querySelector('strong')),
    why: textSize(card.querySelector('.ic-between + div')), row: size(row), options,
  }
}

renderTest('#86 待决策长选项完整换行，短选项同行，推荐答复保留原文', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 60000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = mkdtempSync(join(tmpdir(), 'ic-waiting-'))
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    await seed(root)
    kernel = startKernel({ repo: REPO_ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    const checks = []
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width === 390 })
      for (const theme of ['light', 'dark']) {
        await send('Page.navigate', { url: kernel.base + '/?theme=' + theme })
        await waitFor(() => evaluate(`document.documentElement.dataset.theme === '${theme}' &&
          document.querySelector('.ic-waiting-card')?.offsetWidth > 0`), 'waiting card')
        const check = await evaluate('(' + measure + ')()')
        const { pane, card, title, why, row, options } = check
        const where = JSON.stringify(check)
        assert.deepEqual([check.width, check.height, check.theme], [width, height, theme], where)
        for (const el of [card, title, why, row, pane, ...options]) {
          assert.ok(el.clientWidth > 0 && el.scrollWidth <= el.clientWidth, where)
        }
        assert.deepEqual(options.map(o => o.text), ['★ ' + labels[0], ...labels.slice(1)])
        assert.match(options[0].className, /\bprimary\b/)
        for (const o of options) {
          assert.match(o.className, /\bic-waiting-option\b/)
          assert.ok(o.reachable && o.scrollHeight <= o.clientHeight, where)
        }
        assert.ok([title, why, options[0], options[1]].every(el => el.lines > 1), where)
        assert.ok(options[2].lines === 1 && options[3].lines === 1, where)
        assert.equal(options[2].y, options[3].y, where)
        if (evidence) {
          mkdirSync(evidence, { recursive: true })
          check.file = width + '-' + theme + '.png'
          const { data } = await send('Page.captureScreenshot', { format: 'png' })
          writeFileSync(join(evidence, check.file), Buffer.from(data, 'base64'))
          checks.push(check)
        }
      }
    }
    await evaluate("document.querySelector('.ic-waiting-option.primary').click()")
    const topic = await waitFor(async () => {
      const [current] = (await rpc(kernel.base, 'get-state', { full: true })).result.topics
      return current.queue.length && current
    }, 'queued reply')
    assert.equal(topic.waiting, null)
    assert.deepEqual(topic.queue.map(item => item.text), [labels[0]])

    // A full set of four 120-character options must not push the last choice off a short desktop.
    const options = labels.map(label => label.padEnd(120, '星图迁移'))
    await rpc(kernel.base, 'update-topic', { id: topic.id, waiting: { title: '迁移策略', why: '请选择保留范围。', options } })
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false })
    await send('Page.navigate', { url: kernel.base + '/?theme=light' })
    await waitFor(() => evaluate("document.querySelector('.ic-waiting-option')?.textContent.length === 120"), 'four long options')
    await evaluate("const card = document.querySelector('.ic-waiting-card'); card.scrollTop = card.scrollHeight")
    const stress = await evaluate('(' + measure + ')()')
    assert.ok(stress.options[3].reachable, '滚动卡片后应能点击最后一个选项')
    assert.ok(stress.options.every(o => o.scrollWidth <= o.clientWidth && o.scrollHeight <= o.clientHeight))
    if (evidence) writeFileSync(join(evidence, 'render-report.json'), JSON.stringify(checks, null, 2) + '\n')
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc, 'SIGKILL')
    await stop(kernel?.proc)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
