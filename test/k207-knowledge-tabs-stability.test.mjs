// @tier render @area knowledge
// #207 Knowledge Base primary tabs & action-slot layout stability regression test:
// - Verifies primary tabs (Memories / Documents / Artifacts) keep exact 0px fixed position, size, and order
//   across all tab switches, count digit growth (1 -> 2 -> 3 digits) + refresh, viewports (1440/1280/1024/768/390/360),
//   locales (zh/en), and themes (light/dark).
// - Verifies action bar & primary CTA slot stability ("New document" shares the same primary action slot as "Add memory",
//   Refresh stays fixed across all 3 tabs, no group jumping/wrapping/overlap/clipping/occlusion, zero horizontal overflow,
//   zero console/page errors, and interactive modals/panels still work).
// - A width or a language changed under the open page ends in the same 0px layout as a fresh load.
// The audit itself and its 0.01px counterexample are in k207-layout-audit.
// Set IC_K207_EVIDENCE=1 (or =before for baseline capture) to save screenshots & geometry JSON into evidence/k207-knowledge-tabs/.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import {
  fetchBounded,
  findChromium,
  freePorts,
  killOnAbort,
  launchChromium,
  openPage,
  renderTest,
  rpc,
  startKernel,
  stop,
  waitFor,
} from './helpers/real-render.mjs'
import { openWithPreferences, useWideFont } from './helpers/render-matrix.mjs'
import { auditScenario, drifts, failureMessage, rectDiff } from './helpers/k207-layout.mjs'
import { renderSteps } from './helpers/render-steps.mjs'
import { waitCssSettled, waitUntil } from './helpers/deterministic.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const binary = findChromium()
const evidenceMode = process.env.IC_K207_EVIDENCE || ''
const evidenceRoot = evidenceMode ? evidenceOut('k207-knowledge-tabs') : null
const evidenceDir = evidenceRoot ? join(evidenceRoot, evidenceMode === 'before' ? 'before' : 'after') : null

function seedKnowledgeBase(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: '星图工坊', autoDispatch: false })
    const topic = db.createTopic({ id: 'tp-k207', projectId: 'atlas', title: '知识库顶栏稳定性核验', autopilot: false })

    // 1-digit initial counts: 3 live memories, 3 documents (1 artifact + 2 notes)
    for (let i = 1; i <= 3; i++) {
      db.saveMemory({
        scope: i === 1 ? 'global' : 'project',
        scopeId: i === 1 ? '' : 'atlas',
        category: i === 2 ? 'pitfall' : 'architecture',
        title: `样例记忆 ${i}`,
        content: `用于验证知识库顶部主选项卡与动作区几何稳定性的虚构记忆正文 #${i}。`,
        status: 'approved',
      })
    }
    db.saveDocument({
      projectId: 'atlas',
      title: '顶栏布局约束说明',
      kind: 'spec',
      content: '# 顶栏布局约束\n\n虚构测试文档，用于验证文档列表与新建文档入口。',
    })
    db.saveDocument({
      projectId: 'atlas',
      title: '响应断点验收记录',
      kind: 'note',
      content: '覆盖桌面、平板与移动端视口下的选项卡对齐验证。',
    })
    db.saveDocument({
      projectId: 'atlas',
      topicId: topic.id,
      title: '架构核验产物样例',
      kind: 'artifact',
      content: '由虚构话题归档的示例产物文档。',
    })
  } finally {
    db.close()
  }
}

const PROBE_HELPER = `(() => {
  const round = n => Math.round(n * 100) / 100
  const rectOf = el => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return {
      left: round(r.left),
      right: round(r.right),
      top: round(r.top),
      bottom: round(r.bottom),
      width: round(r.width),
      height: round(r.height),
    }
  }
  const fontOf = el => {
    if (!el) return ''
    const { fontWeight, fontSize, lineHeight, fontFamily } = getComputedStyle(el)
    return fontWeight + ' ' + fontSize + '/' + lineHeight + ' ' + fontFamily.split(',')[0]
  }
  const isVisible = el => {
    if (!el) return false
    const cs = getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }
  const isHittable = el => {
    if (!isVisible(el)) return false
    const r = el.getBoundingClientRect()
    const cx = r.left + r.width / 2
    const cy = r.top + r.height / 2
    if (cx < 0 || cy < 0 || cx > innerWidth || cy > innerHeight) return false
    const hit = document.elementFromPoint(cx, cy)
    return Boolean(hit && (hit === el || el.contains(hit)))
  }
  const overlaps = (a, b) => !(a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5)

  const headerParts = () => {
    const tabs = document.querySelector('[data-testid="kb-artifacts"]')?.closest('.ic-tab-group')?.querySelectorAll('.ic-tab-btn') || []
    return {
      'tab "memories"': tabs[0],
      'tab "documents"': tabs[1],
      'tab "artifacts"': tabs[2],
      'refresh button': document.querySelector('.ic-page-inner > :first-child :is([data-testid="kb-btn-refresh"], [aria-label="刷新"], [aria-label="Refresh"])'),
    }
  }

  // Armed before a change, it looks at every frame until the header has held still for two. A part that moved on the way
  // keeps its first frame. Waiting hides no drift: the audit compares where things came to rest.
  window.__k207Track = () => {
    const look = () => Object.fromEntries(Object.entries(headerParts()).map(([part, el]) => [part, { rect: rectOf(el), font: fontOf(el) }]))
    const from = look()
    const began = performance.now()
    const track = { frames: 0, first: {}, still: 0 }
    let last = ''
    const step = () => {
      if (window.__k207Tracking !== track) return
      const now = look()
      track.frames += 1
      for (const part of Object.keys(now)) {
        if (!track.first[part] && JSON.stringify(now[part].rect) !== JSON.stringify(from[part].rect)) {
          track.first[part] = { frame: track.frames, ms: Math.round(performance.now() - began), ...now[part] }
        }
      }
      const text = JSON.stringify(now)
      track.still = text === last ? track.still + 1 : 0
      last = text
      requestAnimationFrame(step)
    }
    window.__k207Tracking = track
    requestAnimationFrame(step)
  }
  window.__k207Settled = async () => {
    const track = window.__k207Tracking
    const until = performance.now() + 5000
    track.still = 0
    while (track.still < 2) {
      if (performance.now() > until) throw new Error('the header never held still for two frames: ' + JSON.stringify(track.first))
      await new Promise(requestAnimationFrame)
    }
    window.__k207Tracking = null
    return { ...window.__k207Measure(), first: track.first }
  }

  window.__k207Measure = () => {
    const pageScroll = document.querySelector('.ic-page-scroll')
    const pageInner = document.querySelector('.ic-page-inner')
    const header = pageInner?.querySelector('[data-testid="kb-header"]') || pageInner?.firstElementChild
    const artBtn = document.querySelector('[data-testid="kb-artifacts"]')
    const tabGroup = artBtn?.closest('.ic-tab-group') || null
    const tabBtns = tabGroup ? [...tabGroup.querySelectorAll('.ic-tab-btn')] : []
    const [memBtn, docBtn, artifactsBtn] = tabBtns
    const refreshBtn = header?.querySelector('[data-testid="kb-btn-refresh"]')
      || header?.querySelector('button[aria-label="刷新"], button[aria-label="Refresh"]')
      || null
    const historyBtn = header?.querySelector('[data-testid="btn-memory-history"]') || null
    const tidyBtn = header?.querySelector('[data-testid="btn-tidy-memories"]') || null
    const primaryBtn = header?.querySelector('[data-testid="kb-btn-add-memory"], [data-testid="kb-btn-new-document"]')
      || header?.querySelector('button.ic-btn.primary')
      || null
    const actionsBar = header?.querySelector('[data-testid="kb-actions"]') || refreshBtn?.parentElement || null

    const allHeaderButtons = header ? [...header.querySelectorAll('button')].filter(isVisible) : []
    const btnEntries = allHeaderButtons.map((b, idx) => ({
      idx,
      testId: b.dataset.testid || '',
      label: (b.innerText || b.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' '),
      rect: rectOf(b),
      scrollW: b.scrollWidth,
      clientW: b.clientWidth,
      hittable: isHittable(b),
    }))
    const overlapPairs = []
    for (let i = 0; i < btnEntries.length; i++) {
      for (let j = i + 1; j < btnEntries.length; j++) {
        if (overlaps(btnEntries[i].rect, btnEntries[j].rect)) {
          overlapPairs.push([btnEntries[i].label, btnEntries[j].label])
        }
      }
    }
    const innerRect = rectOf(pageInner)
    const clippedButtons = btnEntries.filter(b =>
      b.scrollW > b.clientW + 1
      || b.rect.left < -0.5
      || b.rect.right > innerWidth + 0.5
      || (innerRect && (b.rect.left < innerRect.left - 1 || b.rect.right > innerRect.right + 1))
    )
    const occludedButtons = btnEntries.filter(b => !b.hittable)

    const activeTab = memBtn?.classList.contains('active')
      ? 'memories'
      : docBtn?.classList.contains('active')
        ? 'documents'
        : artifactsBtn?.classList.contains('active')
          ? 'artifacts'
          : 'unknown'

    return {
      vw: innerWidth,
      vh: innerHeight,
      lang: document.documentElement.lang,
      theme: document.documentElement.dataset.theme || '',
      activeTab,
      docOverflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
      scrollOverflowX: pageScroll ? Math.max(0, pageScroll.scrollWidth - pageScroll.clientWidth) : 0,
      tabGroupOverflowX: tabGroup ? Math.max(0, tabGroup.scrollWidth - tabGroup.clientWidth) : 0,
      pageInner: innerRect,
      tabGroup: rectOf(tabGroup),
      actionsBar: rectOf(actionsBar),
      tabs: {
        memories: { text: memBtn?.innerText?.trim().replace(/\\s+/g, ' ') || '', rect: rectOf(memBtn), font: fontOf(memBtn), visible: isVisible(memBtn) },
        documents: { text: docBtn?.innerText?.trim().replace(/\\s+/g, ' ') || '', rect: rectOf(docBtn), font: fontOf(docBtn), visible: isVisible(docBtn) },
        artifacts: { text: artifactsBtn?.innerText?.trim().replace(/\\s+/g, ' ') || '', rect: rectOf(artifactsBtn), font: fontOf(artifactsBtn), visible: isVisible(artifactsBtn) },
      },
      actions: {
        refresh: { visible: isVisible(refreshBtn), rect: rectOf(refreshBtn), font: fontOf(refreshBtn) },
        history: { visible: isVisible(historyBtn), rect: rectOf(historyBtn) },
        tidy: { visible: isVisible(tidyBtn), rect: rectOf(tidyBtn) },
        primary: {
          visible: isVisible(primaryBtn),
          testId: primaryBtn?.dataset?.testid || '',
          text: primaryBtn?.innerText?.trim().replace(/\\s+/g, ' ') || '',
          rect: rectOf(primaryBtn),
        },
      },
      overlapPairs,
      clippedButtons: clippedButtons.map(b => ({ label: b.label, rect: b.rect, scrollW: b.scrollW, clientW: b.clientW })),
      occludedButtons: occludedButtons.map(b => b.label),
    }
  }
})()`

const SCENARIOS = [
  { id: '1440-zh-light', width: 1440, height: 900, lang: 'zh', theme: 'light', captureTabs: ['memories', 'documents', 'artifacts'] },
  { id: '1440-zh-dark', width: 1440, height: 900, lang: 'zh', theme: 'dark', captureTabs: ['memories', 'documents'] },
  { id: '1440-en-light', width: 1440, height: 900, lang: 'en', theme: 'light', captureTabs: ['memories', 'documents', 'artifacts'] },
  { id: '1280-zh-light', width: 1280, height: 800, lang: 'zh', theme: 'light', captureTabs: [] },
  { id: '1024-zh-light', width: 1024, height: 768, lang: 'zh', theme: 'light', captureTabs: ['memories', 'documents', 'artifacts'] },
  { id: '1024-en-dark', width: 1024, height: 768, lang: 'en', theme: 'dark', captureTabs: ['memories', 'documents'] },
  { id: '768-zh-light', width: 768, height: 1024, lang: 'zh', theme: 'light', captureTabs: [] },
  { id: '390-zh-light', width: 390, height: 844, lang: 'zh', theme: 'light', captureTabs: ['memories', 'documents', 'artifacts'] },
  { id: '390-en-dark', width: 390, height: 844, lang: 'en', theme: 'dark', captureTabs: ['memories', 'documents'] },
  { id: '360-zh-light', width: 360, height: 740, lang: 'zh', theme: 'light', captureTabs: ['memories', 'documents'] },
  { id: '360-en-light', width: 360, height: 740, lang: 'en', theme: 'light', captureTabs: ['memories', 'documents'] },
]

renderTest('#207 真渲染：知识库主选项卡与动作区在多宽度/中英/明暗/计数增长切换下 0px 固定不漂移', {
  skip: !binary && !evidenceDir && '未找到 Chromium 或 Chrome',
  timeout: 120_000,
}, async (signal, t) => {
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-k207-')
  let kernel, browser, page
  const { mark: step, failure } = renderSteps()
  const report = { mode: evidenceMode || 'test', scenarios: {}, countGrowth: {}, inPage: {}, passing: [], failures: [] }
  // The tables run to their end, so that one run names every width that drifted.
  let driftedAt = ''
  const note = (name, failures) => {
    if (failures.length) driftedAt ||= name
    report.failures.push(...failures)
  }
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    seedKnowledgeBase(join(root, 'data'))
    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { evaluate, send } = page
    const wait = expr => waitUntil(() => evaluate(expr), { label: expr, timeoutMs: 25_000, signal })

    await send('Page.enable')
    await send('Runtime.enable')
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__k207Errors = []
        window.addEventListener('error', e => window.__k207Errors.push('error: ' + String(e.message || e.error || 'unknown')))
        window.addEventListener('unhandledrejection', e => window.__k207Errors.push('rejection: ' + String(e.reason || 'unknown')))
        const origErr = console.error.bind(console)
        console.error = (...args) => {
          window.__k207Errors.push('console.error: ' + args.map(a => String(a)).join(' '))
          origErr(...args)
        }
      })();\n${PROBE_HELPER}`,
    })

    const setViewport = async (width, height) => {
      await send('Emulation.setDeviceMetricsOverride', {
        width, height, mobile: width <= 860, deviceScaleFactor: width <= 860 ? 2 : 1,
      })
      await wait(`innerWidth === ${width}`)
    }

    const waitSettled = () => wait(`(() => {
      const panel = document.querySelector('[data-view-panel="knowledge"]')
      if (!panel) return false
      const cs = getComputedStyle(panel)
      return cs.transform === 'none' && cs.opacity === '1' && panel.getAnimations().every(a => a.playState !== 'running')
    })()`)

    const track = () => evaluate('__k207Track()')
    /** The header at rest, with the first frame of whatever moved since track(). */
    const measure = async tag => ({ ...await evaluate('__k207Settled()'), tag })

    const openKnowledge = async ({ width, height, lang, theme }) => {
      await setViewport(width, height)
      await openWithPreferences(page, `${kernel.base}/?theme=${theme}&welcome=0`, { locale: lang }, signal)
      if (width <= 860) {
        await wait('Boolean(document.querySelector(".ic-mobile-menu-btn"))')
        await evaluate('document.querySelector(".ic-mobile-menu-btn").click(); true')
        await wait('Boolean(document.querySelector(".ic-sidebar.open"))')
      }
      await wait(`Boolean(document.querySelector('.ic-sb-foot [aria-label="知识库"], .ic-sb-foot [aria-label="Knowledge"]'))`)
      await evaluate(`document.querySelector('.ic-sb-foot [aria-label="知识库"], .ic-sb-foot [aria-label="Knowledge"]').click(); true`)
      if (width <= 860) {
        await wait('!document.querySelector(".ic-sidebar.open")')
        // #396 The class is gone before the drawer is. Even with reduced motion the slide has to wait for the compositor,
        // on a busy machine for several frames, and until it starts the open drawer covers the header.
        await waitCssSettled(evaluate, '.ic-sidebar', { extraExpr: 'el.getBoundingClientRect().right <= 0', label: 'sidebar off the page', signal })
      }
      await wait('Boolean(document.querySelector("[data-testid=kb-artifacts]")) && Boolean(document.querySelector("[data-testid=kb-memory-list]"))')
      await waitSettled()
      await track()
    }

    const clickMainTab = async idx => {
      await evaluate(`(() => {
        __k207Track()
        const tg = document.querySelector('[data-testid="kb-artifacts"]').closest('.ic-tab-group')
        tg.querySelectorAll('.ic-tab-btn')[${idx}]?.click()
      })()`)
      const expected = idx === 0 ? 'memories' : idx === 1 ? 'documents' : 'artifacts'
      await wait(`(() => {
        const tg = document.querySelector('[data-testid="kb-artifacts"]')?.closest('.ic-tab-group')
        const btn = tg?.querySelectorAll('.ic-tab-btn')[${idx}]
        return Boolean(btn && btn.classList.contains('active'))
      })()`)
      if (expected === 'memories') await wait('Boolean(document.querySelector("[data-testid=kb-memory-list]"))')
      else if (expected === 'documents') await wait('Boolean(document.querySelector("[data-testid=kb-document-list]"))')
      else await wait('Boolean(document.querySelector("[data-testid=artifact-center]"))')
    }

    const snap = async filename => {
      if (!evidenceDir) return
      mkdirSync(evidenceDir, { recursive: true })
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidenceDir, `${filename}.png`), Buffer.from(data, 'base64'))
    }

    report.browser = (await send('Browser.getVersion')).product

    // 1. Multi-viewport × locale × theme tab-switching matrix
    for (const sc of SCENARIOS) {
      step(`切页·${sc.id}·打开`)
      await openKnowledge(sc)
      const samples = []
      const order = [
        { idx: 0, tab: 'memories' },
        { idx: 1, tab: 'documents' },
        { idx: 2, tab: 'artifacts' },
        { idx: 0, tab: 'memories', tag: 'memories-return' },
      ]
      for (const { idx, tab, tag = tab } of order) {
        step(`切页·${sc.id}·${tag}`)
        if (samples.length) await clickMainTab(idx)
        const sample = await measure(tag)
        samples.push(sample)
        // Back in place at rest, so no failure. It is said all the same.
        const passing = Object.keys(sample.first)
        if (passing.length && !drifts(tag, samples[0], sample).length) report.passing.push(`${sc.id} [${tag}] ${passing.join(', ')}`)
        if (tag === tab && sc.captureTabs.includes(tab)) await snap(`${sc.id}-${tab}`)
      }
      const scFailures = auditScenario(sc.id, samples)
      report.scenarios[sc.id] = {
        samples,
        deltas: {
          documentsVsMemories: {
            memoriesTab: rectDiff(samples[0].tabs.memories.rect, samples[1].tabs.memories.rect),
            documentsTab: rectDiff(samples[0].tabs.documents.rect, samples[1].tabs.documents.rect),
            artifactsTab: rectDiff(samples[0].tabs.artifacts.rect, samples[1].tabs.artifacts.rect),
            refreshBtn: rectDiff(samples[0].actions.refresh.rect, samples[1].actions.refresh.rect),
            primaryBtn: rectDiff(samples[0].actions.primary.rect, samples[1].actions.primary.rect),
          },
          artifactsVsMemories: {
            memoriesTab: rectDiff(samples[0].tabs.memories.rect, samples[2].tabs.memories.rect),
            documentsTab: rectDiff(samples[0].tabs.documents.rect, samples[2].tabs.documents.rect),
            artifactsTab: rectDiff(samples[0].tabs.artifacts.rect, samples[2].tabs.artifacts.rect),
            refreshBtn: rectDiff(samples[0].actions.refresh.rect, samples[2].actions.refresh.rect),
          },
        },
        failures: scFailures,
      }
      note('切页·固定位置', scFailures)
    }

    // 2. Count digit growth (1-digit -> 2-digit -> 3-digit) + Refresh button click at 1440 zh & 360 en
    const growthConfigs = [
      { id: '1440-zh-light', width: 1440, height: 900, lang: 'zh', theme: 'light' },
      { id: '360-en-light', width: 360, height: 740, lang: 'en', theme: 'light' },
    ]
    const stageCounts = [
      { label: 'digits-2', targetMemories: 15, targetDocs: 14 },
      { label: 'digits-3', targetMemories: 105, targetDocs: 108 },
    ]

    // Measure 1-digit baseline on both configs before growing DB
    const growthBaselines = {}
    for (const cfg of growthConfigs) {
      // 切页矩阵已在相同数据量、视口、主题和语言下量过首次记忆页。
      growthBaselines[cfg.id] = report.scenarios[cfg.id].samples[0]
      report.countGrowth[cfg.id] = { baseline1Digit: growthBaselines[cfg.id], stages: {} }
    }

    let curMemCount = 3
    let curDocCount = 3
    for (const stage of stageCounts) {
      const db = openCoreDb({ dataDir: join(root, 'data') })
      try {
        while (curMemCount < stage.targetMemories) {
          curMemCount += 1
          db.saveMemory({
            scope: 'project',
            scopeId: 'atlas',
            category: 'general',
            title: `增长样例记忆 ${curMemCount}`,
            content: `计数增长验证条目 #${curMemCount}。`,
            status: 'approved',
          })
        }
        while (curDocCount < stage.targetDocs) {
          curDocCount += 1
          db.saveDocument({
            projectId: 'atlas',
            title: `增长样例文档 ${curDocCount}`,
            kind: 'note',
            content: `计数增长验证文档 #${curDocCount}。`,
          })
        }
      } finally {
        db.close()
      }

      for (const cfg of growthConfigs) {
        step(`计数·${cfg.id}·${stage.label}·刷新`)
        await openKnowledge(cfg)
        // Click real Refresh button and verify counts reflect new digits
        await evaluate(`(() => {
          __k207Track()
          const header = document.querySelector('.ic-page-inner')?.firstElementChild
          const ref = header?.querySelector('[data-testid="kb-btn-refresh"], button[aria-label="刷新"], button[aria-label="Refresh"]')
          ref?.click()
        })()`)
        await wait(`(() => {
          const tg = document.querySelector('[data-testid="kb-artifacts"]')?.closest('.ic-tab-group')
          const btns = tg ? [...tg.querySelectorAll('.ic-tab-btn')] : []
          return Boolean(btns[0]?.innerText?.includes('${stage.targetMemories}') && btns[1]?.innerText?.includes('${stage.targetDocs}'))
        })()`)
        const afterMem = await measure('memories')
        step(`计数·${cfg.id}·${stage.label}·文档页`)
        await clickMainTab(1)
        const afterDoc = await measure('documents')
        const base = growthBaselines[cfg.id]
        const stageFailures = []
        for (const sample of [afterMem, afterDoc]) {
          const tag = `count-growth ${cfg.id} ${stage.label} [${sample.tag}]`
          stageFailures.push(...drifts(tag, base, sample))
          if (sample.docOverflowX > 0 || sample.scrollOverflowX > 0 || sample.tabGroupOverflowX > 0) {
            stageFailures.push(`${tag} overflow: doc=${sample.docOverflowX} scroll=${sample.scrollOverflowX} tabs=${sample.tabGroupOverflowX}`)
          }
        }
        report.countGrowth[cfg.id].stages[stage.label] = {
          memories: afterMem,
          documents: afterDoc,
          deltasVs1Digit: {
            memoriesTab: rectDiff(base.tabs.memories.rect, afterMem.tabs.memories.rect),
            documentsTab: rectDiff(base.tabs.documents.rect, afterMem.tabs.documents.rect),
            artifactsTab: rectDiff(base.tabs.artifacts.rect, afterMem.tabs.artifacts.rect),
          },
          failures: stageFailures,
        }
        note('计数·固定位置', stageFailures)
      }
    }

    // #585 With three digits, in a font as wide as the one on Linux, and down to the smallest phone: every tab in full.
    for (const width of [390, 360, 320]) {
      const id = `${width}-en-wide`
      step(`宽字体·${id}`)
      await openKnowledge({ width, height: 740, lang: 'en', theme: 'light' })
      await useWideFont(evaluate)
      const sample = await measure(id)
      report.scenarios[id] = { samples: [sample] }
      const cut = sample.clippedButtons.map(b => b.label)
      note('宽字体·放得下', sample.tabGroupOverflowX > 0 || cut.length ? [`${id}: tabs=${sample.tabGroupOverflowX} clipped=${cut}`] : [])
    }

    // 3. The open page gets another width, then another language. Each must come to rest where a fresh load has it.
    step('同页·打开')
    await openKnowledge({ width: 1440, height: 900, lang: 'zh', theme: 'light' })
    const rest = async (what, id, change) => {
      step(`同页·${what}`)
      await track()
      await change()
      const sample = await measure(what)
      report.inPage[what] = sample
      note('同页·固定位置', drifts(`${what} [${id}]`, report.scenarios[id].samples[0], sample))
    }
    const resize = (width, height) => async () => {
      await setViewport(width, height)
      await wait(`!!document.querySelector('.ic-mobile-menu-btn') === ${width <= 860}`)
    }
    const switchLanguage = lang => async () => {
      await evaluate(`document.querySelector('[data-testid="topbar-locale"]').click()`)
      await wait(`document.documentElement.lang.startsWith('${lang}')`)
    }
    await rest('宽度变 1024', '1024-zh-light', resize(1024, 768))
    await rest('宽度变 390', '390-zh-light', resize(390, 844))
    await rest('宽度回到 1440', '1440-zh-light', resize(1440, 900))
    await rest('文案换成英文', '1440-en-light', switchLanguage('en'))
    await rest('文案换回中文', '1440-zh-light', switchLanguage('zh'))

    // 4. Interactive smoke: Add memory modal, History panel, New document modal
    step('操作·修订历史')
    await evaluate(`document.querySelector('[data-testid="btn-memory-history"]')?.click(); true`)
    await wait('Boolean(document.querySelector("[data-testid=memory-history-panel]"))')
    await evaluate(`document.querySelector('[data-testid="btn-memory-history"]')?.click(); true`)
    await wait('!document.querySelector("[data-testid=memory-history-panel]")')

    step('操作·新增记忆弹窗')
    await evaluate(`(() => {
      const header = document.querySelector('.ic-page-inner')?.firstElementChild
      const btn = header?.querySelector('[data-testid="kb-btn-add-memory"], button.ic-btn.primary')
      btn?.click()
    })()`)
    await wait('Boolean(document.querySelector("[data-testid=kb-memory-modal]"))')
    await evaluate(`document.querySelector('[data-testid="kb-memory-modal"] .ic-btn.icon.ghost')?.click(); true`)
    await wait('!document.querySelector("[data-testid=kb-memory-modal]")')

    step('操作·新建文档弹窗')
    await clickMainTab(1)
    await evaluate(`(() => {
      const header = document.querySelector('.ic-page-inner')?.firstElementChild
      const btn = header?.querySelector('[data-testid="kb-btn-new-document"], button.ic-btn.primary')
      btn?.click()
    })()`)
    await wait('Boolean(document.querySelector("[data-testid=kb-doc-modal]"))')
    await evaluate(`document.querySelector('[data-testid="kb-doc-modal"] .ic-btn.icon.ghost')?.click(); true`)
    await wait('!document.querySelector("[data-testid=kb-doc-modal]")')

    // Verify zero browser/console errors
    const pageErrors = await evaluate('window.__k207Errors || []')
    report.pageErrors = pageErrors
    if (pageErrors.length > 0) {
      note('收尾·页面报错', [`browser console/page errors: ${JSON.stringify(pageErrors)}`])
    }

    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true })
      writeFileSync(join(evidenceDir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    }

    if (report.passing.length) t.diagnostic(`途中动过、停下时已回到原位：${report.passing.join('；')}`)
    assert.deepEqual(report.failures, [], failureMessage(report.failures))
  } catch (err) {
    // A later step can fail on top of a drift. What came first is reported first, under its own step.
    if (driftedAt) step(driftedAt)
    throw await failure(driftedAt ? new Error(failureMessage(report.failures), { cause: err }) : err, () => page?.evaluate(`({
      width: innerWidth, lang: document.documentElement.lang, theme: document.documentElement.dataset.theme,
      tab: document.querySelector('[data-testid="kb-primary-tabs"] .active')?.dataset.testid,
      drawer: !!document.querySelector('.ic-sidebar.open'), modal: document.querySelector('[data-testid$="-modal"]')?.dataset.testid,
      moved: window.__k207Tracking?.first, errors: window.__k207Errors,
    })`))
  } finally {
    unwatch()
    page?.close()
    await Promise.all([stop(browser?.proc), stop(kernel?.proc)])
    removeTempRoot(root)
  }
})
