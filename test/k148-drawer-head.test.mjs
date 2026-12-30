// @tier render @area todos cards merge
// #148 Card detail drawer head on phones: the title keeps (nearly) the whole head width instead of being squeezed
// into a narrow left column by the action buttons. Since #459 the head of a phone holds the title and the close button
// only; badges and the other buttons lie on top of the scrolling content (.ic-drawer-flow). Desktop is unchanged.
// IC_K148_EVIDENCE=1 node --test test/k148-drawer-head.test.mjs also writes head screenshots + report.json to
// evidence/k148-drawer-head/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { atRest } from './helpers/page-at-rest.mjs'
import { inEachLook, wearLook } from './helpers/palette-looks.mjs'
import { openWithPreferences, useWideFont } from './helpers/render-matrix.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const MARK = 'k148 Card detail drawer head on phones'

/** Body of the first `@media (max-width: 860px) { ... }` after the k148 marker (brace-matched). */
function phoneBlock(css) {
  const at = css.indexOf(MARK)
  assert.ok(at >= 0, 'missing k148 block')
  const open = css.indexOf('@media (max-width: 860px) {', at)
  assert.ok(open > at, 'k148 phone rules must live in the 860px media query')
  let depth = 0
  for (let i = css.indexOf('{', open); i < css.length; i++) {
    if (css[i] === '{') depth++
    else if (css[i] === '}' && --depth === 0) return css.slice(open, i + 1)
  }
  throw new Error('unbalanced k148 media block')
}

test('#148 #459 手机抽屉头部规则只在 ≤860px 生效，构建产物同步，标题块改用类名而非内联 flex', () => {
  const src = readFileSync(join(repo, 'frontend/src/styles/app.css'), 'utf8')
  const block = phoneBlock(src)
  for (const rule of [
    /\.ic-drawer-title-text \{[^}]*-webkit-line-clamp: 2;[^}]*overflow-wrap: anywhere;/,
    /\.ic-drawer > \.ic-subtabs > \.ic-tab-group \{[^}]*flex-wrap: nowrap;/,
    /\.ic-drawer-flow \{[^}]*flex-direction: column;/,
  ]) assert.match(block, rule)
  // Outside the media query only the desktop-equivalent base rule (it replaces the old inline style 1:1).
  const outside = src.slice(src.indexOf(MARK), src.indexOf('@media (max-width: 860px) {', src.indexOf(MARK)))
  assert.match(outside, /\.ic-drawer-head-main \{\s*min-width: 0;\s*flex: 1;\s*\}/)
  assert.doesNotMatch(outside, /flex-wrap|justify-content|order:|\.ic-drawer-(title|flow|tools|more)[\w-]* \{/, 'no layout change leaks to desktop')
  const dist = readFileSync(join(repo, 'web/dist/app.css'), 'utf8')
  assert.match(dist, /\.ic-drawer-head-main/, 'web/dist ships the rules')
  const jsx = readFileSync(join(repo, 'frontend/src/components/TodoDetailDrawer.jsx'), 'utf8')
  // No inline style on the title block: an inline `flex: 1` would beat the phone rule.
  assert.match(jsx, /<div className="ic-modal-head">\s*<div className="ic-drawer-head-main">/)
  assert.match(jsx, /<span className="ic-badge ic-mono ic-drawer-branch" title=\{todo\.branchName\}>/, 'a clipped desktop branch badge keeps its full name')
  assert.match(block, /\.ic-drawer-flow \.ic-drawer-branch \{[^}]*white-space: normal;[^}]*overflow-wrap: anywhere;/, 'phones wrap a long branch name')
})

// ---------------------------------------------------------------------------------------------------------------
// Real render: kernel (--no-engine) + Chromium, drawer opened through the ?todo= deep link, measured at every width.

const binary = findChromium()
const evidence = process.env.IC_K148_EVIDENCE === '1' && evidenceOut('k148-drawer-head')

// [key, project, title, phase, kind, branch, exportable]
const CARDS = [
  ['long', 'repo', '修复 Hermes 模型目录同步与删除语义：命名供应商按状态决定旧行去留 / 缓存行只认 Hermes 精确身份（src/core/hermes-catalog.mjs）', 'building', 'code', 'feature/hermes-catalog-sync', true],
  ['short', 'repo', '补文案', 'todo', 'content', '', false],
  ['badges', 'repo', 'Fix mobile drawer header: title squeezed into a narrow left column / badges and action buttons reflow', 'merging', 'deploy', 'feature/mobile-drawer-header-reflow-with-a-very-long-branch-name-2026', true],
  ['workspace', 'ws', '整理展会招商手册与报名指引（中英双语 / Bilingual brochure）', 'review', 'research', '', false],
]
const WIDTHS = [[360, 740], [390, 844], [430, 932], [768, 1024], [1280, 800], [1440, 900]]
// A card is opened at the first of these widths and closed at the last one, on the reading made there. Every card goes
// one way in one language and the other way in the other: down from the desktop, and up from the narrowest phone.
const PATHS = [[1440, 1280, 768, 430, 360, 390], [360, 390, 430, 768, 1280, 1440]]
const LOCALES = ['zh', 'en']
const THEMES = ['light', 'dark']
const ASK = { zh: '问总管', en: 'Ask lead' }
// Evidence screenshots: every phone width for the long-title and many-badge cards, 390 for the others, 768 and
// 1280 for the long title, 1440 for every card (light zh + dark en).
const SHOT = (key, width, locale, theme) => (['long', 'badges'].includes(key) && width <= 430) || width === 390
  || (key === 'long' && (width === 768 || width === 1280)) || (width === 1440 && `${locale}-${theme}` in { 'zh-light': 1, 'en-dark': 1 })

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  const ids = {}
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'repo', name: '工作台', autoDispatch: false })
    db.createProject({ id: 'ws', name: '招商资料', mode: 'workspace', autoDispatch: false })
    // Three-digit card numbers like the reported #131.
    for (const pid of ['repo', 'ws']) db.db.prepare('INSERT OR REPLACE INTO todo_counters (project_id, next_number) VALUES (?, 131)').run(pid)
    for (const [key, projectId, title, phase, kind, branchName, exportable] of CARDS) {
      const card = db.createTodo({
        projectId, title, phase, kind, branchName, agentId: 'agent-builder',
        ...(exportable ? { review: { verdict: 'APPROVED', summary: '通过：手机端头部布局复核完成', reviewedAt: Date.now() } } : {}),
      })
      ids[key] = card.id
    }
  } finally {
    db.close()
  }
  return ids
}

// Runs in every document before the app.
function measureFixture() {
  const box = el => { const b = el.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height } }
  const hits = el => { const b = el.getBoundingClientRect(); const h = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2); return !!h && (h === el || el.contains(h)) }
  window.k148Measure = () => {
    const drawer = document.querySelector('.ic-drawer')
    const head = drawer && drawer.querySelector(':scope > .ic-modal-head')
    const title = head && head.querySelector('.ic-modal-title')
    const actions = head && head.querySelector('.ic-drawer-head-actions')
    const subtabs = drawer && drawer.querySelector('.ic-subtabs')
    const flow = drawer && drawer.querySelector('.ic-drawer-flow')
    if (!title || !actions || !subtabs) return null
    const main = title.parentElement
    const cs = getComputedStyle(head)
    const h = box(head)
    const px = k => parseFloat(cs[k]) || 0
    const content = { l: h.l + px('borderLeftWidth') + px('paddingLeft'), r: h.r - px('borderRightWidth') - px('paddingRight'), t: h.t + px('borderTopWidth') + px('paddingTop'), b: h.b - px('borderBottomWidth') - px('paddingBottom') }
    content.w = content.r - content.l
    const range = document.createRange()
    range.selectNodeContents(title)
    const lines = []
    for (const r of range.getClientRects()) {
      if (r.width < 0.5) continue
      const mid = (r.top + r.bottom) / 2
      const line = lines.find(x => mid > x.t && mid < x.b)
      if (line) { line.l = Math.min(line.l, r.left); line.r = Math.max(line.r, r.right) }
      else lines.push({ l: r.left, r: r.right, t: r.top, b: r.bottom })
    }
    lines.sort((a, b) => a.t - b.t).forEach(x => { x.w = x.r - x.l })
    const tab = subtabs.querySelector('.ic-tab-btn')
    const button = el => ({ label: el.getAttribute('aria-label') || el.textContent.trim(), hit: hits(el), clipped: el.scrollWidth > el.clientWidth + 0.5, ...box(el) })
    return {
      vw: innerWidth, vh: innerHeight, headGap: parseFloat(cs.columnGap) || 0,
      drawer: box(drawer), head: h, content, main: box(main), title: box(title), actions: box(actions), subtabs: box(subtabs),
      subtabHit: !!tab && hits(tab), titleText: title.textContent, lines,
      flow: flow && box(flow),
      badges: [...(flow || main).querySelectorAll('.ic-badge')].map(el => ({ text: el.textContent, title: el.title || '', clipped: el.scrollWidth > el.clientWidth + 0.5 || el.scrollHeight > el.clientHeight + 0.5, ...box(el) })),
      buttons: [...actions.querySelectorAll('button')].map(button),
      tools: flow ? [...flow.querySelectorAll('.ic-drawer-tools button')].map(button) : [],
      overflow: {
        doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        drawer: drawer.scrollWidth - drawer.clientWidth, head: head.scrollWidth - head.clientWidth,
        scrolledX: [...drawer.querySelectorAll('*')].filter(e => e.scrollLeft > 0).length,
      },
    }
  }
}

const overlaps = (a, b) => Math.min(a.r, b.r) - Math.max(a.l, b.l) > 0.5 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 0.5
const r1 = n => Math.round(n * 10) / 10

/** Every geometry rule of the spec; returns the list of violations (empty = pass). */
function judgeHead(m, { phone, exportable, locale }) {
  const p = []
  const near = (a, b, tol = 1) => Math.abs(a - b) <= tol
  const { content: c } = m
  // 1. The drawer fills the phone; desktop keeps its 720px slide-over.
  if (!near(m.drawer.w, phone ? m.vw : Math.min(720, m.vw))) p.push(`drawer width ${r1(m.drawer.w)}`)
  if (m.drawer.r > m.vw + 0.5) p.push(`drawer ends at ${r1(m.drawer.r)} of ${m.vw}px`)
  // 2. Phones: the title gets >= 70% of the head content. Everywhere it is all that is left of the actions (checked
  //    in 4), which is ~69% on the desktop with four actions.
  const ratio = m.title.w / c.w
  if (phone && ratio < 0.7) p.push(`title only ${Math.round(ratio * 100)}% of the head (${r1(m.title.w)}/${r1(c.w)}px)`)
  // 3. No narrow column / word-by-word wrapping: the widest line uses the row, line count matches the text length.
  const avail = m.title.w
  const textW = m.lines.reduce((s, x) => s + x.w, 0)
  const widest = Math.max(...m.lines.map(x => x.w))
  if (m.lines.length > 1 && widest < 0.75 * avail) p.push(`narrow title column: widest line ${r1(widest)}px of ${r1(avail)}px`)
  if (m.lines.length > Math.ceil(textW / avail) + 1) p.push(`title wraps into ${m.lines.length} lines for ${r1(textW)}px of text in ${r1(avail)}px`)
  if (m.lines.some(x => x.l < m.title.l - 0.5 || x.r > m.title.r + 0.5)) p.push('title text clipped horizontally')
  // 4. Actions: right of the title, in the first row on desktop. On phones that is the close button alone; the others
  //    are one group in the scrolling content (#459).
  if (!near(m.actions.r, c.r)) p.push(`actions not right-aligned (${r1(m.actions.r)} vs ${r1(c.r)})`)
  if (!phone && !near(m.actions.t, c.t)) p.push(`desktop actions left the first row (top ${r1(m.actions.t)} vs ${r1(c.t)})`)
  if (m.actions.l < m.main.r + m.headGap - 1) p.push('actions overlap the title block')
  if (m.title.w < c.w - m.actions.w - m.headGap - 1) p.push('title narrower than the space left of the actions')
  if (Boolean(m.flow) !== phone) p.push(phone ? 'phone actions are not in the content' : 'desktop actions left the head')
  // 5. Buttons: all present, hittable, unclipped, >= 40px on phones, inside the viewport, no overlaps.
  const want = exportable ? 4 : 3
  if (phone && m.buttons.length !== 1) p.push(`phone head has ${m.buttons.length} buttons`)
  const buttons = phone ? [...m.tools.slice(0, -1), ...m.buttons] : m.buttons // the last tool is the more menu
  if (buttons.length !== want) p.push(`expected ${want} buttons, got ${buttons.length}`)
  if (buttons[0]?.label !== ASK[locale]) p.push(`first action is ${buttons[0]?.label}`)
  if (phone && new Set(m.tools.map(b => Math.round((b.t + b.b) / 2))).size !== 1) p.push('phone action buttons wrapped onto several rows')
  if (phone && m.flow.t < m.subtabs.b - 0.5) p.push('phone actions start under the tabs')
  const every = phone ? [...m.tools, ...m.buttons] : m.buttons
  every.forEach((b, i) => {
    if (!b.hit) p.push(`${b.label}: centre not hittable`)
    if (b.clipped) p.push(`${b.label}: clipped`)
    if (phone && (b.w < 40 || b.h < 40)) p.push(`${b.label}: ${r1(b.w)}x${r1(b.h)} < 40px`)
    if (b.l < -0.5 || b.r > m.vw + 0.5 || b.t < -0.5 || b.b > m.vh + 0.5) p.push(`${b.label}: outside the viewport`)
    if (overlaps(b, m.main)) p.push(`${b.label}: overlaps the title block`)
    for (const o of every.slice(i + 1)) if (overlaps(b, o)) p.push(`${b.label} overlaps ${o.label}`)
  })
  // 6. Badges: above the title on desktop, on top of the content on phones; never on the actions or each other. Phones
  //    show every badge in full (a long branch wraps inside its badge); on desktop a clipped one must carry its full
  //    text as title.
  const row = phone ? m.flow : c
  m.badges.forEach((b, i) => {
    if (b.l < row.l - 0.5 || b.r > row.r + 0.5) p.push(`badge ${b.text} leaves its row`)
    if (phone ? b.t < m.subtabs.b - 0.5 : b.b > m.title.t + 0.5) p.push(`badge ${b.text} sits on the ${phone ? 'tabs' : 'title'}`)
    for (const o of every) if (overlaps(b, o)) p.push(`badge ${b.text} overlaps ${o.label}`)
    if (b.clipped && (phone || b.title !== b.text)) p.push(`badge ${b.text} clipped${phone ? ' on a phone' : ' without a full-text title'}`)
    for (const o of m.badges.slice(i + 1)) if (overlaps(b, o)) p.push(`badge ${b.text} overlaps ${o.text}`)
  })
  // 7. No sideways overflow anywhere in the drawer or page.
  for (const [k, v] of Object.entries(m.overflow)) if (v > 0) p.push(`overflow ${k}=${v}`)
  // 8. Head height stays reasonable and the sub-tabs start right below it, uncovered.
  if (m.head.h > 0.3 * m.vh) p.push(`head ${r1(m.head.h)}px tall in a ${m.vh}px viewport`)
  if (phone && m.subtabs.b > 0.25 * m.vh) p.push(`head and tabs take ${r1(m.subtabs.b)}px of a ${m.vh}px phone`)
  if (m.subtabs.t < m.head.b - 0.5) p.push('sub-tabs start under the head')
  if (!m.subtabHit) p.push('first sub-tab covered')
  return p
}

renderTest('#148 #459 真渲染：手机抽屉头部只有标题和关闭、其余按钮在内容最上方成组，360/390/430/768 × 中英 × 明暗；1280/1440 桌面布局不回退', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 120000,
}, async signal => {
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-k148-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const ids = seed(join(root, 'data'))
    kernel = startKernel({ repo, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { send } = page
    await send('Page.enable')
    // The numbers come from the moment the whole page is at rest: the drawer has slid in and its layout is stable.
    const { evaluate, wait, still } = await atRest(page, measureFixture)
    if (evidence) mkdirSync(evidence, { recursive: true })
    const report = { browser: (await send('Browser.getVersion')).product, kernel: 'main.mjs --no-engine', cases: [] }
    const problems = []
    const viewport = width => {
      const [, height] = WIDTHS.find(([w]) => w === width)
      return send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: width <= 860 ? 2 : 1, mobile: width <= 860 })
    }
    const motion = value => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] })
    const measure = (width, title) => still('k148Measure()',
      `innerWidth === ${width} && document.querySelector('.ic-drawer .ic-modal-title')?.textContent === ${JSON.stringify(title)}`)
    const click = async (x, y) => {
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 })
      }
    }
    const shot = async (name, m) => {
      const height = Math.min(m.vh, Math.ceil(m.subtabs.b + 24))
      const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { x: m.drawer.l, y: 0, width: m.drawer.w, height, scale: 1 } })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
    }

    for (const [round, locale] of LOCALES.entries()) {
      for (const [ci, [key, , title, , , , exportable]] of CARDS.entries()) {
        const path = PATHS[(ci + round) % 2]
        // Each card is loaded in both themes, one per language, and every reading is made in both.
        const theme = THEMES[(round + (ci >> 1)) % 2]
        // Seen sliding in and out by the first two cards. Where the drawer ends up is the same without the motion.
        await motion(ci < 2 ? 'no-preference' : 'reduce')
        await viewport(path[0])
        await openWithPreferences(page, `${kernel.base}/?theme=${theme}&todo=${ids[key]}`, { locale }, signal)
        await wait(`document.documentElement.dataset.theme === '${theme}'`, `theme ${theme}`)
        const looks = await evaluate(`(({ palette }) => ${JSON.stringify(THEMES)}.map(theme => ({ palette, theme })))(document.documentElement.dataset)`)
        let m
        for (const width of path) {
          const phone = width <= 860
          await viewport(width)
          m = await measure(width, title)
          const seen = await evaluate(inEachLook(looks, () => ({ ...window.k148Measure(), theme: document.documentElement.dataset.theme })))
          assert.deepEqual(seen.map(one => one.theme), THEMES)
          for (const [at, one] of seen.entries()) {
            const issues = judgeHead(one, { phone, exportable, locale })
            const tag = `${key}-${width}-${locale}-${one.theme}`
            for (const issue of issues) problems.push(`${tag}: ${issue}`)
            const shotName = evidence && SHOT(key, width, locale, one.theme) ? tag : null
            if (shotName) {
              await evaluate(wearLook(looks[at]))
              await shot(shotName, one)
              await evaluate(wearLook(looks.find(look => look.theme === theme)))
            }
            report.cases.push({
              card: key, width, height: one.vh, locale, theme: one.theme, problems: issues, screenshot: shotName ? `${shotName}.png` : null,
              titleRatio: r1(one.title.w / one.content.w * 100), titleLines: one.lines.length, widestLine: r1(Math.max(...one.lines.map(x => x.w))),
              headContentW: r1(one.content.w), headH: r1(one.head.h), subtabsTop: r1(one.subtabs.t),
              actionsRow: one.flow ? 'content' : 'title row',
              buttons: [...one.tools, ...one.buttons].map(b => ({ label: b.label, w: r1(b.w), h: r1(b.h), hit: b.hit })),
              badges: one.badges.map(b => ({ text: b.text, w: r1(b.w), clipped: b.clipped, rowTop: r1(b.t) })),
              overflow: one.overflow,
            })
          }
        }
        // A real mouse click on the close button, where it was just measured, closes the drawer: every card
        // once on a phone and once on the desktop.
        const close = m.buttons.at(-1)
        await click((close.l + close.r) / 2, (close.t + close.b) / 2)
        const closed = await waitFor(() => evaluate("!document.querySelector('.ic-drawer') || null"), 1500, 'drawer closed').catch(() => false)
        if (!closed) problems.push(`${key}-${m.vw}-${locale}-${theme}: real click on close did not close the drawer`)
      }
    }
    // #381 With a wide system font the button that names the pending decision is longer than the row: it wraps.
    const [narrow] = WIDTHS[0]
    await viewport(narrow)
    await openWithPreferences(page, `${kernel.base}/?theme=light&todo=${ids.badges}`, { locale: 'en' }, signal)
    await useWideFont(evaluate)
    const wide = await measure(narrow, CARDS.find(([key]) => key === 'badges')[2])
    for (const issue of judgeHead(wide, { phone: true, exportable: true, locale: 'en' })) problems.push(`wide font: ${issue}`)
    const gate = await evaluate(`(el => { const r = el.getBoundingClientRect(); return { w: r.width, h: r.height, right: r.right, cut: el.scrollWidth > el.clientWidth, text: el.innerText } })(document.querySelector('[data-testid="drawer-open-gate"]'))`)
    if (gate.cut || gate.right > narrow || gate.h < 40) problems.push(`wide font: ${JSON.stringify(gate)}`)
    // The keyboard closes the drawer as well.
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    const escaped = await waitFor(() => evaluate("!document.querySelector('.ic-drawer') || null"), 1500, 'drawer closed').catch(() => false)
    if (!escaped) problems.push('Escape did not close the drawer')

    report.problems = problems
    if (evidence) writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    assert.equal(new Set(report.cases.map(c => [c.card, c.width, c.locale, c.theme].join())).size, LOCALES.length * THEMES.length * CARDS.length * WIDTHS.length)
    assert.deepEqual(problems, [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
