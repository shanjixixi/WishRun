// Guard for the chat header title fit. In the default split (chat pane clamp(360px, 34%, 410px)) the avatar, the T-xx
// chip, the ownership pill (flex: 0 0 auto, up to 42%) and the header actions squeezed the topic title down to one
// glyph (「每.」「大.」). The title area is now a size container (no position: fixed descendant: the ownership menu is
// portaled to <body>) and, while it is narrow, the pill gives way first down to its project mark; wide chat panes keep
// the pill as it is. CSS only.
// Namespace / file reads only: on a tree without the block each test fails on its own.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as ownership from '../frontend/src/lib/topic-ownership.js'
import { createCoreEngine } from '../src/core/index.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, sleep, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = rel => readFileSync(join(ROOT, rel), 'utf8')
const BANNER = ' * Chat header title fit\n'

/** The title-fit block: from its banner to the next banner. */
function titleFitBlock(css) {
  const at = css.indexOf(BANNER)
  assert.ok(at > 0, 'banner')
  return css.slice(css.lastIndexOf('/* ====', at), css.indexOf('/* ====', at + 1))
}

test('样式块：位于归属胶囊块之后、#81 之前，仅一处；字号只用 var(--fs-*)、零原始色值、无 !important / 动画；最多两层嵌套', () => {
  const css = read('frontend/src/styles/app.css')
  const at = css.indexOf(BANNER)
  assert.ok(at > 0, 'banner')
  assert.equal(css.indexOf(BANNER, at + 1), -1, 'one block')
  const pillBlock = css.indexOf(' * Topic ownership pill in the chat header')
  assert.ok(pillBlock > 0 && pillBlock < at, 'after the ownership pill block it overrides')
  assert.ok(at < css.indexOf(' * #81 Mobile touch targets'), 'before #81')
  const start = css.lastIndexOf('/* ====', at)
  assert.match(css.slice(start, at + BANNER.length), /^\/\* =+\n \* Chat header title fit\n$/, 'the banner opens the block')
  const block = titleFitBlock(css)
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'token colours only')
  for (const m of block.matchAll(/font-size:\s*([^;]+);/g)) assert.match(m[1], /^var\(--fs-(xs|sm|base)\)$/, m[0])
  assert.doesNotMatch(block, /!important|@keyframes|transition:\s*all/)
  let depth = 0
  for (const ch of block.replace(/\/\*[\s\S]*?\*\//g, '')) {
    if (ch === '{') depth += 1
    if (ch === '}') depth -= 1
    assert.ok(depth >= 0 && depth <= 2, 'top-level rules plus one @container / @media level')
  }
  assert.equal(depth, 0)
})

test('容器只挂在标题区：.ic-chat-pane / .ic-chat-header 自身不做容器；归属菜单仍 portal 到 <body>（固定浮层坐标不受影响）', () => {
  const css = read('frontend/src/styles/app.css')
  const block = titleFitBlock(css)
  const plain = block.replace(/\/\*[\s\S]*?\*\//g, '')
  const containers = [...plain.matchAll(/([^{}]+)\{[^{}]*\bcontainer(?:-type)?\s*:([^;]+);/g)].map(m => [m[1].trim(), m[2].trim()])
  assert.deepEqual(containers, [['.ic-chat-header .ic-chat-title-wrap', 'ic-chat-title / inline-size']])
  // Nowhere in the stylesheet may the chat pane or the chat header itself become a container (their position: fixed
  // popovers — model picker, reasoning depth, context panel — are placed in viewport coordinates).
  for (const m of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/\bcontainer(?:-type|-name)?\s*:/.test(m[2])) continue
    for (const sel of m[1].split(',').map(s => s.trim())) {
      assert.doesNotMatch(sel, /\.ic-chat-(pane|header)$/, `container on ${sel}`)
    }
  }
  // The pill's menu leaves the container's subtree and is placed from the pill's own rect.
  const pill = read('frontend/src/components/TopicOwnershipPill.jsx')
  assert.match(pill, /createPortal\(/)
  assert.match(pill, /document\.body,\s*\)\}/)
  assert.match(pill, /ownershipMenuPosition\(el\.getBoundingClientRect\(\)/)
  // Narrow tier: the pill yields (shrink weight a million so the title's share of the shrink stays below a 1/64px layout
  // unit; floor = mark + caret), the compact tier hides the caret only; the
  // label is never display: none (it stays in the DOM for upstream's innerText checks and for screen readers via aria).
  assert.match(block, /@container ic-chat-title \(max-width: 399px\) \{\s*\.ic-chat-header \.ic-topic-owner-pill \{\s*flex: 0 1000000 auto;\s*min-width: 48px;/)
  // Unassigned / missing pills: their 12px icon is padded to the project mark's 16px, so no sliver of the label shows.
  assert.match(block, /@container ic-chat-title \(max-width: 399px\) \{[^@]*:not\(\[data-kind="project"\]\) > svg:first-child \{\s*margin-inline-end: 2px;/)
  assert.match(block, /@container ic-chat-title \(max-width: 300px\) \{[^@]*:not\(\[data-kind="project"\]\) > svg:first-child \{\s*margin-inline: 2px;/)
  assert.match(block, /@container ic-chat-title \(max-width: 300px\) \{/)
  assert.doesNotMatch(block, /ic-topic-owner-label[^{]*\{[^}]*display:\s*none/)
  assert.match(block, /\.ic-topic-owner-pill > \.ic-topic-owner-caret \{\s*display: none;/)
  // The rules the block overrides stay as they are (CSS only).
  assert.match(css, /\.ic-chat-header \.ic-topic-owner-pill \{\n  position: relative;\n  flex: 0 0 auto;\n  min-width: 0;\n  max-width: min\(168px, 42%\);/)
  assert.match(css, /\.ic-chat-title-wrap \{\n  display: flex;\n  align-items: center;\n  gap: 6px;\n  min-width: 0;\n  flex: 1 1 0;\n\}/)
})

// ---------------------------------------------------------------------------------------------------------------
// Real render: kernel + Chromium on web/dist.

const binary = findChromium()
const LONG_TITLE = '每日巡检与大版本升级排期总览'
// Glyph widths depend on the fonts installed: without a CJK font (e.g. a bare Linux CI runner) each of these glyphs
// can be drawn ~0.6em wide, and LONG_TITLE then fits the 1440 default split. The squeeze itself is checked with a
// title that is wider than the whole chat pane in any font: its Latin tail alone is ~90 glyphs.
const OVERFLOW_TITLE = `${LONG_TITLE} · weekly patrol, major version upgrade and release schedule overview for every project`
const PROJECT = '星河数据实验室'
const SHORT = [['tp-s2', '巡检'], ['tp-s3', '短标题'], ['tp-s4', '每日巡检'], ['tp-s7', '每日巡检与排期']]

function makeRepo(dir) {
  mkdirSync(dir, { recursive: true })
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore', env })
  git('init', '-q')
  writeFileSync(join(dir, 'README.md'), '# lab\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
}

async function seed(root) {
  const repo = join(root, 'repo')
  makeRepo(repo)
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws') })
  try {
    await core.startupRecovery
    core.db.updateSettings({ onboardingCompleted: true })
    core.db.createProject({ id: 'lab', name: PROJECT, mode: 'repo', repoPath: repo, autoDispatch: false })
    core.db.createProject({ id: 'side', name: '另一个项目', mode: 'repo', repoPath: repo, autoDispatch: false })
    // Eleven earlier topics: the one under test is T-12 (a two-digit chip).
    for (let i = 1; i <= 11; i += 1) core.db.createTopic({ id: `tp-fill-${i}`, title: `较早的话题 ${i}`, autopilot: false })
    core.db.createTopic({ id: 'tp-long', projectId: 'lab', title: LONG_TITLE, autopilot: false, brief: { goal: '标题清晰可读', progress: '实测中' } })
    // Short titles under the same long project name: they fit, so they must keep their natural width.
    for (const [id, title] of SHORT) core.db.createTopic({ id, projectId: 'lab', title, autopilot: false, brief: { goal: '短标题全显' } })
    core.db.createTopic({ id: 'tp-over', projectId: 'lab', title: OVERFLOW_TITLE, autopilot: false, brief: { goal: '标题必溢出' } })
  } finally {
    core.dispose()
  }
}

/** Page-side: the chat header as plain numbers. */
function probeHeader() {
  const r = el => {
    if (!el) return null
    const b = el.getBoundingClientRect()
    const f = v => Math.round(v * 10) / 10
    return { left: f(b.left), right: f(b.right), top: f(b.top), bottom: f(b.bottom), w: f(b.width), h: f(b.height) }
  }
  const header = document.querySelector('[data-testid="chat-header"]')
  const text = header?.querySelector('.ic-chat-title-text')
  const pill = header?.querySelector('[data-testid="chat-topic-owner"]')
  const label = pill?.querySelector('.ic-topic-owner-label')
  const caret = pill?.querySelector('.ic-topic-owner-caret')
  const menu = document.querySelector('[data-testid="chat-topic-owner-menu"]')
  // Natural widths measured off screen in the element's own font. Integer scrollWidth / clientWidth cannot see a
  // 0.1px shortfall (41.89 and 42 both read 42), yet that shortfall is enough for the ellipsis to eat two glyphs.
  const natural = (el, str) => {
    if (!el) return 0
    const m = document.createElement('span')
    m.textContent = str ?? el.textContent
    m.style.cssText = `position: absolute; left: -9999px; top: 0; white-space: pre; font: ${getComputedStyle(el).font}`
    document.body.appendChild(m)
    const w = m.getBoundingClientRect().width
    m.remove()
    return w
  }
  const titleNat = natural(text)
  const titleRaw = text ? text.getBoundingClientRect().width : 0
  const titleFits = Boolean(text) && titleRaw >= titleNat - 0.01
  const labelNat = natural(label)
  const labelRaw = label ? label.getBoundingClientRect().width : 0
  const pillRaw = pill ? pill.getBoundingClientRect().width : 0
  const pillMin = pill ? parseFloat(getComputedStyle(pill).minWidth) || 0 : 0
  // Glyphs drawn in full: when the text is cut, the ellipsis (in the title's own font) takes the room at the end.
  let visibleChars = 0
  if (text?.firstChild) {
    const box = text.getBoundingClientRect()
    let room = box.right
    if (!titleFits) room -= natural(text, '\u2026')
    const range = document.createRange()
    for (let i = 0; i < text.textContent.length; i += 1) {
      range.setStart(text.firstChild, i)
      range.setEnd(text.firstChild, i + 1)
      if (range.getBoundingClientRect().right <= room + 0.5) visibleChars += 1
    }
  }
  const row = [
    header?.querySelector('.ic-chat-chief-avatar'), header?.querySelector('[data-testid="chat-topic-code"]'),
    header?.querySelector('.ic-chat-title-btn'), pill, header?.querySelector('.ic-chat-header-actions'),
  ].map(r)
  const hb = r(header)
  const sameLine = row.filter(Boolean).every(b => b.top >= hb.top - 0.5 && b.bottom <= hb.bottom + 0.5)
  let overlap = 0
  if (sameLine) for (let i = 1; i < row.length; i += 1) if (row[i] && row[i - 1]) overlap = Math.max(overlap, row[i - 1].right - row[i].left)
  const avatar = pill?.querySelector('.ic-project-avatar')
  const reachable = menu ? [...menu.querySelectorAll('[role="menuitemradio"]')].every(el => {
    const b = el.getBoundingClientRect()
    if (b.bottom > menu.getBoundingClientRect().bottom + 0.5) return true
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)
    return Boolean(hit && el.contains(hit))
  }) : null
  return {
    vw: innerWidth, vh: innerHeight,
    pane: r(document.querySelector('.ic-chat-pane'))?.w || 0,
    chatOnly: Boolean(document.querySelector('.ic-workbench.chat-only')),
    header: hb, headerOverflow: header ? header.scrollWidth - header.clientWidth : -1,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    code: header?.querySelector('[data-testid="chat-topic-code"]')?.textContent || '',
    brief: Boolean(header?.querySelector('[data-testid="btn-toggle-brief"]')),
    title: text?.textContent || '', titleW: r(text)?.w || 0, titleRaw, titleNat, titleFits, visibleChars,
    row, sameLine, overlap: Math.round(overlap * 10) / 10,
    pill: r(pill), pillKind: pill?.dataset.kind || '', pillText: pill?.innerText || '', pillTitle: pill?.title || '',
    pillAria: pill?.getAttribute('aria-label') || '', pillExpanded: pill?.getAttribute('aria-expanded') || '',
    labelW: r(label)?.w || 0, labelRaw, labelNat, labelFits: Boolean(label) && labelRaw >= labelNat - 0.01,
    pillRaw, pillMin, pillAtFloor: Boolean(pill) && pillRaw <= pillMin + 0.01,
    labelDisplay: label ? getComputedStyle(label).display : '',
    caret: caret ? getComputedStyle(caret).display : '',
    avatarInPill: Boolean(avatar && pill && (() => { const a = avatar.getBoundingClientRect(), p = pill.getBoundingClientRect(); return a.left >= p.left - 0.5 && a.right <= p.right + 0.5 })()),
    menu: r(menu), menuPosition: menu ? getComputedStyle(menu).position : '', menuState: menu?.dataset.presence || '', reachable,
    wrapW: r(header?.querySelector('.ic-chat-title-wrap'))?.w || 0,
    container: header ? getComputedStyle(header.querySelector('.ic-chat-title-wrap')).containerType : '',
    paneContainer: getComputedStyle(document.querySelector('.ic-chat-pane')).containerType,
    headerContainer: header ? getComputedStyle(header).containerType : '',
  }
}

renderTest('真实页面：1440×900 默认分栏 T-12 + 长标题 + 长项目胶囊 + 简报，标题可读、胶囊让位且菜单定位正常；宽分栏 / 仅对话保留胶囊文案；1366–1024 默认分栏；390 / 360 手机零溢出与 40px 热区', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 140000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-chat-title-fit-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    await seed(root)
    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: "window.addEventListener('error', e => { (window.__pageErrors ||= []).push(String(e.message)) });"
        + "localStorage.setItem('infinite-code:welcome-seen', '1'); sessionStorage.setItem('infinite-code:welcome-seen', '1');"
        + "if (!localStorage.getItem('infinite-code:locale')) localStorage.setItem('infinite-code:locale', 'zh')",
    })
    await send('Page.bringToFront') // ResizeObserver does not fire in a background tab
    const size = (width, height, mobile = false) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
    const probe = () => evaluate('(' + probeHeader + ')()')
    const settle = () => evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
    const load = async (what, topicId = 'tp-long', title = LONG_TITLE) => {
      await send('Page.navigate', { url: `${kernel.base}/?topic=${topicId}&theme=light` })
      await waitFor(async () => { const s = await probe(); return s.pill && /^T-\d+$/.test(s.code) && s.title === title && (topicId !== 'tp-long' || s.code === 'T-12') }, what)
      await sleep(300)
      await settle()
    }
    const cleanRow = (s, where) => {
      assert.ok(s.sameLine, `${where}: one header row ${JSON.stringify(s.row)}`)
      assert.ok(s.overlap <= 0.5, `${where}: avatar / T-12 / title / pill / actions do not overlap (${s.overlap}px)`)
      assert.ok(s.headerOverflow <= 0 && s.docOverflow === 0, `${where}: no overflow ${s.headerOverflow} / ${s.docOverflow}`)
      assert.ok(s.avatarInPill, `${where}: the project mark stays inside the pill`)
      assert.equal(s.pillKind, 'project')
      assert.ok(s.pillText.includes(PROJECT), `${where}: the label stays in the DOM (${s.pillText})`)
      assert.match(s.pillTitle, new RegExp(PROJECT), `${where}: full name in the tooltip`)
      assert.match(s.pillAria, new RegExp(PROJECT), `${where}: full name for screen readers`)
      assert.notEqual(s.labelDisplay, 'none', `${where}: the label is never display: none`)
    }
    // Narrow title area: the title is short of its natural width only once the pill is down to its floor.
    const yieldsFirst = (s, where) => assert.ok(s.titleFits || s.pillAtFloor,
      `${where}: the pill gives way first ${JSON.stringify({ title: [s.titleRaw, s.titleNat], pill: [s.pillRaw, s.pillMin], label: s.labelRaw })}`)
    // Short titles under the long project name keep every glyph: natural width (0.01px), no ellipsis.
    const shortTitle = async (id, title, where) => {
      await load(where, id, title)
      const t = await probe()
      cleanRow(t, where)
      assert.ok(t.titleFits, `${where}: 「${title}」 at its natural width ${t.titleRaw} / ${t.titleNat} (pill ${t.pillRaw}, label ${t.labelRaw})`)
      assert.equal(t.visibleChars, title.length, `${where}: every glyph, no ellipsis`)
      yieldsFirst(t, where)
      return t
    }
    const openMenu = async where => {
      await evaluate(`document.querySelector('[data-testid="chat-topic-owner"]').click()`)
      await waitFor(async () => (await probe()).menuState === 'open', `${where}: menu open`)
      // Measure after the enter motion has finished, not part-way through it.
      await waitFor(() => evaluate(`(() => { const m = document.querySelector('[data-testid="chat-topic-owner-menu"]')
        return Boolean(m) && m.getAnimations({ subtree: true }).every(a => a.playState === 'finished') })()`), `${where}: menu motion done`)
      await settle()
      const m = await probe()
      assert.equal(m.menuPosition, 'fixed', where)
      assert.equal(m.pillExpanded, 'true', where)
      const want = ownership.ownershipMenuPosition(m.pill, { width: m.vw, height: m.vh })
      assert.ok(Math.abs(m.menu.left - want.left) <= 1 && Math.abs(m.menu.top - want.top) <= 1, `${where}: menu at the pill's viewport coordinates ${JSON.stringify({ menu: m.menu, want, pill: m.pill })}`)
      assert.ok(m.menu.left >= 0 && m.menu.right <= m.vw && m.menu.bottom <= m.vh && m.menu.top >= m.pill.bottom, `${where}: menu in the viewport ${JSON.stringify(m.menu)}`)
      assert.equal(m.reachable, true, `${where}: every option reachable`)
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await waitFor(async () => !(await probe()).menu, `${where}: menu closed`)
      return m
    }

    // 1. 1440 x 900, default split: the reported case.
    await size(1440, 900)
    await load('1440 default split')
    let s = await probe()
    assert.ok(s.pane >= 360 && s.pane <= 410, `default split chat pane ${s.pane}px`)
    assert.equal(s.brief, true, 'brief button in the header')
    // Behaviour first (so a tree without the block fails on the squeeze itself), wiring after.
    assert.ok(s.visibleChars >= 6, `1440 split: at least six whole glyphs of the title (${s.visibleChars}, ${s.titleW}px)`)
    assert.ok(s.titleFits || s.titleW >= 90, `1440 split: title width ${s.titleW}px (natural ${s.titleNat}px)`)
    yieldsFirst(s, '1440 split')
    cleanRow(s, '1440 split')
    assert.equal(s.container, 'inline-size', 'the title area is the size container')
    assert.equal(s.paneContainer, 'normal', 'the chat pane is not a container')
    assert.equal(s.headerContainer, 'normal', 'the chat header is not a container')
    // Where LONG_TITLE is cut (CJK font installed) the pill is down to its mark; where it fits (narrow fallback glyphs)
    // the pill keeps the rest of the row. The squeeze itself is pinned with OVERFLOW_TITLE below.
    if (s.titleFits) assert.equal(s.visibleChars, LONG_TITLE.length, `1440 split: the title fits, every glyph (${s.titleRaw} / ${s.titleNat})`)
    else assert.ok(s.pillMin === 22 && s.pill.w >= 22 && s.pill.w <= 26, `1440 split: the pill gave way to its mark (${s.pill.w}px, floor ${s.pillMin}px)`)
    assert.equal(s.caret, 'none', '1440 split: compact pill without caret')
    await openMenu('1440 split')

    // 1a. A title wider than the whole title area in any font: the pill is down to its 22px mark, the title keeps the
    //     room (at least six whole glyphs plus the ellipsis).
    await load('1440 split overflow', 'tp-over', OVERFLOW_TITLE)
    s = await probe()
    assert.ok(s.titleNat > s.wrapW, `1440 split overflow: the title is wider than the whole title area (${s.titleNat} / ${s.wrapW})`)
    assert.ok(s.visibleChars >= 6 && s.titleW >= 90, `1440 split overflow: ${s.visibleChars} glyphs (${s.titleW}px)`)
    assert.equal(s.titleFits, false, '1440 split overflow: the title is cut')
    assert.ok(s.pillAtFloor && s.pillMin === 22, `1440 split overflow: the pill is at its 22px floor ${JSON.stringify({ pill: [s.pillRaw, s.pillMin] })}`)
    assert.ok(s.pill.w >= 22 && s.pill.w <= 26, `1440 split overflow: the pill gave way to its mark (${s.pill.w}px)`)
    cleanRow(s, '1440 split overflow')
    assert.equal(s.caret, 'none', '1440 split overflow: compact pill without caret')

    // 1b. Short titles next to the long project name (1440 default split): 3 / 4 / 7 glyphs all shown in full while
    //     the pill keeps what is left for its label.
    await shortTitle('tp-s3', '短标题', '1440 split short 3')
    await shortTitle('tp-s4', '每日巡检', '1440 split short 4')
    await shortTitle('tp-s7', '每日巡检与排期', '1440 split short 7')

    // 2. Wider splits: 480 (pill still yields to the long title), 820 (upstream's pill: caret + whole label).
    await evaluate(`localStorage.setItem('infinite-code:workbench-split', '480')`)
    await load('480 split')
    s = await probe()
    cleanRow(s, '480 split')
    assert.ok(s.visibleChars >= 10, `480 split: ${s.visibleChars} glyphs`)
    yieldsFirst(s, '480 split')
    // The title area's width here depends on the fonts (narrow glyphs leave it above 300px); the caret follows it.
    assert.equal(s.caret !== 'none', s.wrapW > 300, `480 split: caret only above a 300px title area (${s.wrapW}px, ${s.caret})`)
    await evaluate(`localStorage.setItem('infinite-code:workbench-split', '820')`)
    await load('820 split')
    s = await probe()
    cleanRow(s, '820 split')
    assert.ok(s.pane >= 700, `wide split pane ${s.pane}px`)
    assert.equal(s.titleFits, true, `820 split: the whole title ${s.titleRaw} / ${s.titleNat}`)
    assert.equal(s.labelFits, true, `820 split: the whole project name in the pill ${s.labelRaw} / ${s.labelNat}`)
    // The label at its natural width in its own font (a fixed pixel floor would depend on the CJK font installed).
    assert.ok(s.labelNat > 0 && s.labelW >= s.labelNat - 0.1 && s.caret !== 'none', `820 split: upstream pill ${JSON.stringify({ label: [s.labelW, s.labelNat], caret: s.caret })}`)
    await openMenu('820 split')

    // 3. Chat only (right panel hidden): upstream's pill with its label in full.
    await evaluate(`localStorage.removeItem('infinite-code:workbench-split')`)
    await load('back to the default split')
    await evaluate(`document.querySelector('[data-testid="btn-toggle-right-panel"]').click()`)
    await waitFor(async () => (await probe()).chatOnly, 'chat only')
    await sleep(300)
    s = await probe()
    cleanRow(s, 'chat only')
    assert.equal(s.titleFits, true, `chat only: the whole title ${s.titleRaw} / ${s.titleNat}`)
    assert.equal(s.labelFits, true, `chat only: the whole project name ${s.labelRaw} / ${s.labelNat}`)
    assert.ok(s.labelNat > 0 && s.labelW >= s.labelNat - 0.1 && s.caret !== 'none', `chat only: upstream pill ${JSON.stringify({ label: [s.labelW, s.labelNat], caret: s.caret })}`)
    await evaluate(`document.querySelector('[data-testid="btn-toggle-right-panel"]').click()`)
    await waitFor(async () => !(await probe()).chatOnly, 'split again')

    // 4. Smaller desktops keep the default split at its 360px floor: still four whole glyphs.
    for (const [w, h] of [[1366, 768], [1280, 800], [1024, 768]]) {
      await size(w, h)
      await load(`${w} default split`)
      s = await probe()
      cleanRow(s, `${w} split`)
      assert.ok(s.visibleChars >= 4, `${w} split: ${s.visibleChars} glyphs (${s.titleW}px)`)
      yieldsFirst(s, `${w} split`)
      if (w === 1280) await shortTitle('tp-s2', '巡检', '1280 split short 2')
    }

    // 5. Phones: no sideways overflow, a 40 x 40 hit area on the pill, the menu inside the viewport.
    for (const [w, h, minChars] of [[390, 844, 10], [360, 740, 8]]) {
      await size(w, h, true)
      await load(`phone ${w}`)
      s = await probe()
      assert.ok(s.headerOverflow <= 0 && s.docOverflow === 0, `phone ${w}: no overflow ${JSON.stringify(s)}`)
      assert.ok(s.avatarInPill && s.pillText.includes(PROJECT) && s.labelDisplay !== 'none', `phone ${w}: pill ${JSON.stringify(s)}`)
      assert.ok(s.visibleChars >= minChars, `phone ${w}: ${s.visibleChars} glyphs`)
      yieldsFirst(s, `phone ${w}`)
      const hit = await evaluate(`(() => { const el = document.querySelector('[data-testid="chat-topic-owner"]'); const r = el.getBoundingClientRect()
        const x = r.left + r.width / 2, y = r.top + r.height / 2
        return [[x, y - 19], [x, y + 19], [x - 19, y], [x + 19, y]].every(([a, b]) => el.contains(document.elementFromPoint(a, b))) })()`)
      assert.equal(hit, true, `phone ${w}: 40 x 40 hit area`)
      await openMenu(`phone ${w}`)
    }
    assert.deepEqual(await evaluate('window.__pageErrors || []'), [])
  } finally {
    unwatch()
    await page?.close?.()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})
