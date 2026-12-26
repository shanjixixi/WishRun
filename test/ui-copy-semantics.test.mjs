// @tier render @area knowledge notify projects quota shell
// Wording that says the same thing the same way on every page: reasoning levels in words, no implicit `native`, page
// eyebrows in the interface language, memory counts that add up and quiet "approved" rows, a tile subtitle that does not
// repeat the name, a project row that is only context on global pages, and notification previews without kaomoji and
// with a grapheme-safe clip (message bodies untouched). The agent pickers keep naming the engine on every row.
// Pure checks import the modules directly (ui-copy.js dynamically: on a tree without it each test fails on its own);
// the render test drives the built web/dist through a real kernel and Chromium.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as i18n from '../frontend/src/lib/i18n/index.js'
import { en } from '../frontend/src/lib/i18n/en.js'
import { zh } from '../frontend/src/lib/i18n/zh.js'
import * as notifications from '../frontend/src/lib/notifications.js'
import * as quotaView from '../frontend/src/lib/quota-view.js'
import { createCoreEngine } from '../src/core/index.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = rel => readFileSync(join(ROOT, rel), 'utf8')
const BANNER = 'Sidebar project row as context'
const memStore = (init = {}) => {
  const m = new Map(Object.entries(init))
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)) }, removeItem: k => { m.delete(k) } }
}
const label = (dict, key, vars) => {
  const s = dict[key] ?? `<missing ${key}>`
  return vars ? s.replace(/\{(\w+)\}/g, (m, k) => (Object.hasOwn(vars, k) ? String(vars[k]) : m)) : s
}
const uiCopy = async () => import('../frontend/src/lib/ui-copy.js')
const withLocale = async (locale, fn) => {
  i18n.writeLocale(locale, memStore())
  try { return await fn() } finally { i18n.writeLocale('zh', memStore()) }
}
const FAMILY = String.fromCodePoint(0x1F468, 0x200D, 0x1F469, 0x200D, 0x1F467)
const THUMB = String.fromCodePoint(0x1F44D, 0x1F3FD)

test('推理强度用文字说明档位，并保留原始值', async () => {
  const u = await uiCopy()
  assert.equal(u.friendlyEffortLabel('high'), '深度（high）')
  assert.equal(u.friendlyEffortLabel('xhigh'), '超深（xhigh）')
  assert.equal(u.friendlyEffortLabel(''), '默认（引擎决定）', 'empty = engine default, not the bare word "default"')
  assert.equal(u.friendlyEffortLabel('default'), '默认（引擎决定）')
  assert.equal(u.friendlyEffortLabel('turbo'), 'turbo', 'an unknown level is shown as is')
  await withLocale('en', () => {
    assert.equal(u.friendlyEffortLabel('high'), 'Deep (high)')
    assert.equal(u.friendlyEffortLabel(''), 'Default (engine decides)')
  })
})

test('项目行语义、记忆计数相加、成员卡副标题不重复名字、眉题跟随界面语言', async () => {
  const u = await uiCopy()
  assert.deepEqual([u.projectRowClass('workbench', true), u.projectRowClass('agents', true), u.projectRowClass('knowledge', true), u.projectRowClass('workbench', false)],
    ['active', 'is-context', 'is-context', ''])
  assert.deepEqual(u.memoryCountSummary({ total: 15, archived: 3 }), { total: 15, archived: 3, visible: 12 })
  assert.deepEqual(u.memoryCountSummary({ total: 2, archived: 9 }), { total: 2, archived: 2, visible: 0 }, 'archived never exceeds total')
  assert.deepEqual(u.memoryCountSummary(null), { total: 0, archived: 0, visible: 0 })
  assert.equal(u.memoryTotalsTitle({ total: 15, archived: 3 }), label(zh, 'uiCopy.memoryTotalsTitle', { total: 15, archived: 3, visible: 12 }))
  assert.match(u.memoryTotalsTitle({ total: 15, archived: 3 }), /15[\s\S]*12[\s\S]*3/)
  // Only a job title that repeats the name of a system-role agent is replaced.
  assert.equal(u.agentTileRoleLabel({ id: 'x1', name: 'Alice', roleLabel: '前端', role: 'builder' }), '前端')
  assert.notEqual(u.agentTileRoleLabel({ id: 'x2', name: '前端', roleLabel: '前端', role: 'builder' }), '前端', 'no "前端 / 前端" tile')
  assert.equal(u.agentTileRoleLabel({ id: 'x3', name: 'Z', roleLabel: 'Z', role: 'custom' }), 'Z', 'no better word for a custom role: unchanged')
  assert.equal(u.agentTileRoleLabel({ id: 'x4', name: 'Bob', roleLabel: '', role: 'custom' }), 'custom', 'no job title: the raw role')
  assert.deepEqual(['agents', 'knowledge', 'quota', 'schedules'].map(u.pageEyebrow), ['团队编制', '知识沉淀', '用量监控', '自治节奏'])
  assert.equal(u.pageEyebrow('nope'), '')
  await withLocale('en', () => {
    assert.deepEqual(['agents', 'knowledge', 'quota', 'schedules'].map(u.pageEyebrow), ['Agent team', 'Knowledge base', 'Quota & usage', 'Autonomous cadence'])
  })
})

test('通知预览：先去掉高亮标记，再去装饰颜文字与表情（整串 ZWJ），按字素截断加「…」；原有预览不变', async () => {
  const u = await uiCopy()
  assert.equal(u.cleanPreviewText('完成啦 (＾▽＾) **测试** 通过 ฅ^•ﻌ•^ฅ ok'), '完成啦 测试 通过 ok')
  assert.equal(u.cleanPreviewText(`好的${FAMILY}${THUMB}，马上处理 (๑•ㅂ•)و✧`), '好的，马上处理')
  assert.equal(u.cleanPreviewText('已完成 **分析**'), '已完成 分析', 'k67 chief-done preview unchanged')
  assert.equal(u.cleanPreviewText('要不要上线'), '要不要上线', 'k67 topic-wait preview unchanged')
  assert.equal(u.cleanPreviewText('版本 (1/3) 与 (v2) 保留'), '版本 (1/3) 与 (v2) 保留', 'brackets with digits / letters are content')
  assert.equal(u.cleanPreviewText('改了 .env 与 !important ，已提交 .'), '改了 .env 与 !important，已提交.', 'a space is dropped only before closing punctuation')
  assert.equal(u.clipText('一二三四五六七八九十', 5), '一二三四…')
  assert.equal(u.clipText('abc', 5), 'abc')
  assert.equal(u.clipText(`ab${FAMILY}cd`, 4), `ab${FAMILY}…`, 'a ZWJ family is one character: never cut in half')
  assert.equal(u.clipText(`${THUMB}${THUMB}${THUMB}`, 2), `${THUMB}…`, 'skin-tone pairs stay whole')
  const toast = notifications.toastMessage({ title: '标题', body: '长'.repeat(120) })
  assert.ok(toast.endsWith('…'), 'a cut toast body says so')
  assert.equal(Array.from(toast.split(' · ')[1]).length, 90)
  assert.equal(notifications.toastMessage({ title: '标题', body: '短句' }), '标题 · 短句')
  // through the real notification path: a highlight keeps its text and a comparison stays, then the preview is cleaned
  const preview = content => {
    const topic = { id: 't1', title: '发布', updatedAt: 1, running: true, messages: [] }
    const next = { ...topic, updatedAt: 2, running: false, messages: [{ id: 'm1', role: 'assistant', content }] }
    return notifications.collectCompletionEvents({ topics: [topic] }, { topics: [next] }).find(e => e.kind === 'chief-done').body
  }
  assert.equal(preview('==结论：可以上线== (＾▽＾) 门禁 rc==0 且 x==1'), '结论：可以上线 门禁 rc==0 且 x==1')
  assert.equal(preview(`==${'长'.repeat(120)}==`), `${'长'.repeat(99)}…`, 'the highlight is gone before the clip, and the cut is marked')
  assert.doesNotMatch(read('frontend/src/lib/notifications.js'), /body\.slice\(0, 90\)|\.trim\(\)\.slice\(0, max\)/, 'no code-unit slicing left in previews')
})

test('额度卡 meta 不再带隐式 native，其余登录方式照常显示', () => {
  const meta = row => quotaView.describeQuotaProvider(row).meta
  assert.equal(meta({ id: 'q1', provider: 'kimi', authMode: 'native', harness: 'kimi-acp' }), 'kimi · kimi-acp')
  assert.equal(meta({ id: 'q2', provider: 'kimi', authMode: '', harness: 'kimi-acp' }), 'kimi · kimi-acp', 'empty auth = native: not spelled out')
  assert.equal(meta({ id: 'q3', provider: 'kimi', authMode: 'custom', harness: '' }), 'kimi · custom')
})

test('源码接线、文案归属（uiCopy.* 只在 ui-copy.js）、中英键对齐与样式块位置；选择智能体时始终写明引擎', () => {
  for (const f of ['CreateTodoModal', 'ProjectModal']) {
    const s = read(`frontend/src/components/${f}.jsx`)
    assert.equal((s.match(/<option key=\{a\.id\} value=\{a\.id\}>\{a\.name\} \(\{a\.harness\}\)<\/option>/g) || []).length, 2, `${f}: both agent selects name the engine on every row`)
  }
  const wb = read('frontend/src/components/WorkbenchView.jsx')
  assert.match(wb, /data-testid="topic-executor"[\s\S]*?<option value="">\{chiefName\}<\/option>[\s\S]*?agents\.map/, 'k40 topic-executor shape untouched')
  assert.match(read('frontend/src/components/Sidebar.jsx'), /className=\{`ic-nav-item \$\{projectRowClass\(view, isSel\)\}`\}/)
  const kb = read('frontend/src/components/DocsMemoriesView.jsx')
  assert.match(kb, /: m\.status !== 'approved' && <span className=\{`ic-badge \$\{st\.tone\}`\} data-testid="kb-status-badge">/)
  assert.match(kb, /data-testid="kb-memory-overview-visible" title=\{memoryTotalsTitle\(overview\)\}><strong>\{memoryCountSummary\(overview\)\.visible\}<\/strong>/)
  const drawer = read('frontend/src/components/TodoDetailDrawer.jsx')
  assert.match(drawer, /\{translate\('card\.reasoning'\)\}\{friendlyEffortLabel\(modelInfo\?\.effortLabel\)\}/)
  assert.match(drawer, /<span className="ic-badge ic-mono ic-drawer-branch" title=\{todo\.branchName\}>/, 'k148 branch badge untouched')
  for (const [file, page] of [['AgentsView', 'agents'], ['DocsMemoriesView', 'knowledge'], ['QuotaView', 'quota'], ['SchedulesView', 'schedules']]) {
    const s = read(`frontend/src/components/${file}.jsx`)
    assert.match(s, new RegExp(`<div className="ic-eyebrow">\\{pageEyebrow\\('${page}'\\)\\}</div>`), `${file} eyebrow`)
    assert.doesNotMatch(s, /className="ic-eyebrow">[A-Z][A-Z &;]+</, `${file}: no fixed English capitals`)
  }
  // k36: uiCopy.* keys live in both dictionaries with the same placeholders, en has no Han, and only ui-copy.js names them.
  const keys = Object.keys(zh).filter(k => k.startsWith('uiCopy.')).sort()
  assert.equal(keys.length, 17)
  assert.deepEqual(Object.keys(en).filter(k => k.startsWith('uiCopy.')).sort(), keys)
  const params = s => (s.match(/\{\w+\}/g) || []).sort()
  for (const k of keys) {
    assert.deepEqual(params(en[k]), params(zh[k]), k)
    assert.doesNotMatch(en[k], /\p{Script=Han}/u, k)
  }
  const sources = readdirSync(join(ROOT, 'frontend/src'), { recursive: true }).map(f => 'frontend/src/' + String(f).replaceAll('\\', '/'))
    .filter(f => /\.(js|jsx)$/.test(f) && !/i18n\/(zh|en)\.js$/.test(f)).sort()
  const users = sources.filter(f => /['"`]uiCopy\./.test(read(f)))
  assert.deepEqual(users, ['frontend/src/lib/ui-copy.js'])
  const u = read('frontend/src/lib/ui-copy.js')
  for (const k of keys) assert.ok(u.includes(`'${k}'`), `${k} is used`)
  // CSS: one top-level block between the in-app update block and #81, token colours only.
  const css = read('frontend/src/styles/app.css')
  const at = css.indexOf(BANNER)
  assert.ok(at > 0, 'banner')
  assert.equal(css.indexOf(BANNER, at + 1), -1, 'one block')
  const update = css.indexOf(' * k377 In-app update')
  const touch = css.indexOf(' * #81 Mobile touch targets')
  assert.ok(update > 0 && touch > 0, 'both neighbours exist')
  assert.ok(update < at, 'after the in-app update block')
  const start = css.lastIndexOf('/* ====', at)
  const end = css.indexOf('/* ====', at)
  assert.equal(css.slice(start, at).replace(/^\/\* =+\n \* /, ''), '', 'the banner opens the block')
  assert.ok(end <= css.lastIndexOf('/* ====', touch), 'before the #81 block (it stays last)')
  const before = css.slice(0, start).replace(/\/\*[\s\S]*?\*\//g, '')
  assert.equal(before.split('{').length - before.split('}').length, 0, 'not nested in an earlier @media')
  const block = css.slice(start, end)
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|!important|transition\s*:\s*all/, 'token colours only')
  let depth = 0
  for (const ch of block.replace(/\/\*[\s\S]*?\*\//g, '')) {
    if (ch === '{') depth += 1
    if (ch === '}') depth -= 1
    assert.ok(depth >= 0 && depth <= 1, 'top level rules only')
  }
  assert.equal(depth, 0)
  assert.match(block, /\.ic-nav-item\.is-context::before \{[^}]*width: 4px;[^}]*background: var\(--text-secondary\);/)
})

// ---------------------------------------------------------------------------------------------------------------
// Real render: kernel + Chromium on web/dist.

const binary = findChromium()

function makeRepo(dir) {
  mkdirSync(dir, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } })
  git('init', '-q')
  writeFileSync(join(dir, 'README.md'), '# atlas\n')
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
    core.db.createProject({ id: 'atlas', name: '星图工坊', mode: 'repo', repoPath: repo, autoDispatch: false })
    core.db.createTopic({ id: 'tp-copy', projectId: 'atlas', title: '文案语义实测', autopilot: false })
    const mem = (id, status, title) => core.db.saveMemory({ id, scope: 'global', category: 'general', title, content: `${title}的正文`, status })
    mem('m-ok-1', 'approved', '发布前先跑全量测试')
    mem('m-ok-2', 'approved', '生产库只读检查')
    mem('m-wait', 'pending', '待审核的新经验')
    mem('m-old', 'approved', '过时的部署步骤')
    core.db.setMemoryArchived('m-old', true)
  } finally {
    core.dispose()
  }
}

renderTest('真渲染：全局页项目行是浅色上下文点而非强高亮；四个页面眉题跟随语言；知识库「可见」数与「全部」分段一致且生效中徽章降噪', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 120000,
}, async signal => {
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-ui-copy-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    await seed(root)
    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "window.addEventListener('error', e => { (window.__pageErrors ||= []).push(String(e.message)) })" })
    await send('Page.bringToFront')
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await send('Page.navigate', { url: `${kernel.base}/?topic=tp-copy&theme=light` })
    const row = `[...document.querySelectorAll('.ic-sidebar .ic-nav-item')].find(e => e.textContent.includes('星图工坊'))`
    await waitFor(() => evaluate(`!!${row}`), 'project row')
    const rowState = () => evaluate(`(() => { const e = ${row}; const b = getComputedStyle(e, '::before'); const l = e.querySelector('.ic-nav-item-label')
      return { active: e.classList.contains('active'), context: e.classList.contains('is-context'), bg: getComputedStyle(e).backgroundColor,
        dotW: b.width, dotH: b.height, dotContent: b.content, weight: getComputedStyle(l).fontWeight } })()`)
    const onBoard = await rowState()
    assert.equal(onBoard.active, true, 'workbench: the project really filters the board')
    assert.equal(onBoard.context, false)
    const nav = async (key, eyebrow) => {
      await evaluate(`document.querySelector('.ic-sidebar button.ic-rail-btn[aria-label=${JSON.stringify(label(zh, key))}]').click()`)
      await waitFor(() => evaluate(`[...document.querySelectorAll('.ic-eyebrow')].some(e => e.textContent === ${JSON.stringify(eyebrow)})`), `eyebrow ${eyebrow}`)
    }
    await nav('nav.agents', '团队编制')
    // the row eases its background out (transition: var(--motion-fast)); measure once it settled
    await waitFor(() => evaluate(`/^(transparent|rgba\\(0, 0, 0, 0\\))$/.test(getComputedStyle(${row}).backgroundColor)`), 'row background settled')
    const onAgents = await rowState()
    assert.equal(onAgents.active, false, 'a global page is not "the project page"')
    assert.equal(onAgents.context, true)
    assert.match(onAgents.bg, /^(transparent|rgba\(0, 0, 0, 0\))$/, 'no fill')
    assert.deepEqual([onAgents.dotW, onAgents.dotH], ['4px', '4px'], 'a 4px dot instead of the 3px accent bar')
    assert.equal(onAgents.weight, '600')
    assert.equal(await evaluate(`[...document.querySelectorAll('.ic-eyebrow')].filter(e => /^[A-Z &]+$/.test(e.textContent)).length`), 0)
    await nav('nav.schedules', '自治节奏')
    await nav('nav.quota', '用量监控')
    await nav('nav.knowledge', '知识沉淀')
    await waitFor(() => evaluate(`!!document.querySelector('[data-testid="kb-memory-overview-visible"]')`), 'memory overview')
    const kb = await evaluate(`(() => {
      const v = document.querySelector('[data-testid="kb-memory-overview-visible"]')
      const rows = [...document.querySelectorAll('.ic-kb-row')].map(r => ({ title: r.querySelector('.ic-kb-row-title')?.textContent, tip: r.querySelector('.ic-kb-row-title')?.title,
        badge: r.querySelector('[data-testid="kb-status-badge"]')?.textContent || '' }))
      return { visible: v.querySelector('strong').textContent, title: v.title, allTab: document.querySelector('.ic-kb-count')?.textContent, rows }
    })()`)
    assert.equal(kb.visible, '3', '2 approved + 1 pending are visible; the archived one is not')
    assert.equal(kb.allTab, kb.visible, 'the overview number is the「All」tab number')
    assert.equal(kb.title, label(zh, 'uiCopy.memoryTotalsTitle', { total: 4, visible: 3, archived: 1 }))
    const byTitle = Object.fromEntries(kb.rows.map(r => [r.title, r]))
    assert.equal(byTitle['发布前先跑全量测试']?.badge, '', 'approved is the normal state: no badge')
    assert.equal(byTitle['生产库只读检查']?.badge, '')
    assert.equal(byTitle['待审核的新经验']?.badge, label(zh, 'knowledge.pending'), 'exceptions keep their badge')
    assert.equal(byTitle['待审核的新经验']?.tip, '待审核的新经验', 'clipped titles have a tooltip')
    assert.deepEqual(await evaluate('window.__pageErrors || []'), [])
  } finally {
    unwatch()
    await page?.close?.()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})
