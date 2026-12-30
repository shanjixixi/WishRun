// @tier render @area shell topics board cards knowledge settings projects
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mock } from 'node:test'
import { PALETTES } from '../frontend/src/lib/theme.js'
import { openCoreDb } from '../src/core/db.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { startRuns } from './helpers/k459-askfirst.mjs'
import { seedFonts } from './helpers/k460-font-scale.mjs'
import { busyPage, WORDS } from './helpers/k463-busy-button.mjs'
import { inEachLook } from './helpers/palette-looks.mjs'
import { drawerOpen, drawerShut, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'
import { openWithPreferences } from './helpers/render-matrix.mjs'

const evidence = process.env.IC_K546_EVIDENCE && evidenceOut('k546-visual')
const id = name => `[data-testid="${name}"]`
const options = { skip: !findChromium() && !evidence && 'Chromium unavailable', timeout: 110_000 }

function seed(dataDir) {
  // Keep the fixture order stable even on a filesystem fast enough to save several rows per millisecond.
  let tick = Date.now() - 1000
  const now = mock.method(Date, 'now', () => ++tick)
  try {
    populate(dataDir)
  } finally {
    now.mock.restore()
  }
}

function populate(dataDir) {
  seedFonts(dataDir)
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ quotaAutoRefreshMin: 0 })
    db.updateTodo('td-review', { title: '断网也能打开上次浏览的星区' })
    for (const [title, content] of [
      ['离线图块的存储上限', '每个星区按最近使用时间清理，保留收藏的观测点。'],
      ['观测清单的导出格式', '清单按升起时间排序，亮度用视星等表示。'],
      ['夜间模式配色', '调低星图区亮度，保留地平线和方位标记。'],
    ]) {
      db.saveMemory({ scope: 'project', scopeId: 'atlas', category: 'convention', title, content, status: 'approved' })
      db.saveDocument({ projectId: 'atlas', topicId: 'tp-atlas', kind: 'report', title, content })
    }
  } finally {
    db.close()
  }
}

// Measure the rendered colours, including translucent badges and the actual inner and outer
// neighbours of each field. Let the browser resolve color-mix and alpha in the sRGB canvas.
function contrast(fields, labels) {
  const ctx = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })
  const paint = layers => {
    ctx.clearRect(0, 0, 1, 1)
    for (const color of layers) {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 1, 1)
    }
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
    if (a !== 255) throw Error('Missing backing surface')
    const linear = x => x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
    const [red, green, blue] = [r, g, b].map(c => linear(c / 255))
    return { rgb: [r, g, b].join(','), lum: 0.2126 * red + 0.7152 * green + 0.0722 * blue }
  }
  const results = []
  const measure = (kind, selector, fg, bg) => {
    const value = (Math.max(fg.lum, bg.lum) + 0.05) / (Math.min(fg.lum, bg.lum) + 0.05)
    results.push([kind, selector, value, fg.rgb, bg.rgb])
  }
  const layers = el => {
    const colors = []
    for (let p = el; p; p = p.parentElement) colors.unshift(getComputedStyle(p).backgroundColor)
    return colors
  }
  for (const [selector, frame] of fields) {
    const input = document.querySelector(selector)
    const box = frame ? input.closest(frame) : input
    const hint = getComputedStyle(input, '::placeholder')
    const edge = getComputedStyle(box)
    const inside = layers(box)
    const border = paint([...inside, edge.borderTopColor])
    if (!input.placeholder || hint.opacity !== '1' || !parseFloat(edge.borderTopWidth)) throw Error(selector)
    const field = layers(input)
    measure('placeholder', selector, paint([...field, hint.color]), paint(field))
    measure('inside', selector, border, paint(inside))
    measure('outside', selector, border, paint(layers(box.parentElement)))
  }
  for (const selector of labels) {
    const nodes = document.querySelectorAll(selector)
    if (!nodes.length) throw Error(selector)
    for (const el of nodes) {
      const bg = layers(el)
      measure('text', selector, paint([...bg, getComputedStyle(el).color]), paint(bg))
    }
  }
  return results
}

/**
 * All that a step asserts about the page at rest, in one reply: the page itself, where `selector` is, what was not loaded
 * from here, and the computed values of `styles` ({ selector: [property] }).
 */
function pageFacts(selector, styles) {
  const { dataset, scrollWidth } = document.documentElement
  const r = document.querySelector(selector).getBoundingClientRect()
  return {
    page: [innerWidth, innerHeight, scrollWidth, dataset.theme, dataset.palette, pageErrors],
    onScreen: r.width > 0 && r.height > 0 && r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight,
    foreign: performance.getEntriesByType('resource')
      .filter(entry => /^https?:/.test(entry.name) && new URL(entry.name).origin !== location.origin).map(entry => entry.initiatorType),
    styles: Object.fromEntries(Object.entries(styles).map(([name, keys]) => {
      const [element, pseudo] = name.split('::')
      const css = getComputedStyle(document.querySelector(element), pseudo && '::' + pseudo)
      return [name, Object.fromEntries(keys.map(key => [key, css[key]]))]
    })),
  }
}

const LEAST = { placeholder: 4.5, text: 4.5, inside: 3, outside: 3 }
const viewports = [[1440, 900], [390, 844]]

for (const [width, height] of viewports) {
  renderTest(`#546 ${width}×${height} 话题、任务、表单、知识库与设置在明暗主题下可达且不撑宽页面`, options, signal =>
    withPhonePage(signal, seed, async page => {
      const { send, evaluate, size, wait, tap, key, kernel } = page
      startRuns(page.dataDir)
      await send('Page.addScriptToEvaluateOnNewDocument', { source: 'console.error = (...args) => pageErrors.push(args.join(" "))' })
      const minimum = {}
      if (evidence) mkdirSync(evidence, { recursive: true })
      const phone = width === 390
      // The measurement sees a hint and a border that fade into the field in one palette, there and nowhere else.
      const spoiled = async (looks, [input, frame]) => {
        await evaluate(`document.head.append(Object.assign(document.createElement('style'), { id: 'k546-spoil', textContent: ':root[data-palette="clay"] ${input}::placeholder { color: var(--surface-control) !important } :root[data-palette="clay"] ${frame} { border-color: transparent !important }' }))`)
        const rows = await evaluate(inEachLook(looks, contrast, [[input, frame]], []))
        await evaluate("document.getElementById('k546-spoil').remove()")
        const low = rows.flatMap((row, i) => row.filter(([kind, , value]) => value < LEAST[kind]).map(([kind]) => `${looks[i].palette} ${kind}`))
        assert.deepEqual(low, ['clay placeholder', 'clay inside', 'clay outside'])
      }
      await size(width, height)
      for (const theme of ['light', 'dark']) {
        const looks = PALETTES.map(({ id: palette }) => ({ palette, theme }))
        const ratios = async (fields, labels) => {
          for (const [i, rows] of (await evaluate(inEachLook(looks, contrast, fields, labels))).entries()) {
            for (const [kind, selector, value, ink, surface] of rows) {
              const where = `${width} ${theme} ${looks[i].palette} ${selector}`
              assert.ok(value >= LEAST[kind], `${where} ${kind}: ${ink} on ${surface} = ${value}`)
              if (!minimum[kind] || minimum[kind].value > value) minimum[kind] = { where, value, ink, surface }
            }
          }
        }
        /** The page at rest around `selector`, with these computed styles: { selector: { property: value } }. */
        const check = async (name, selector, styles = {}) => {
          await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
          await waitCssSettled(evaluate, selector, { signal, extraExpr: "document.fonts.status === 'loaded'" })
          const keys = Object.fromEntries(Object.entries(styles).map(([el, values]) => [el, Object.keys(values)]))
          const facts = await evaluate(`(${pageFacts})(${JSON.stringify(selector)}, ${JSON.stringify(keys)})`)
          assert.deepEqual(facts.page, [width, height, width, theme, 'moon', []], name)
          assert.ok(facts.onScreen, name)
          assert.deepEqual(facts.foreign, [], name + ' uses only local resources')
          for (const [el, expected] of Object.entries(styles)) assert.deepEqual(facts.styles[el], expected, `${width} ${theme} ${el}`)
          if (evidence) {
            const { data } = await send('Page.captureScreenshot', { format: 'png' })
            const png = Buffer.from(data, 'base64')
            assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [width, height])
            writeFileSync(join(evidence, `after-${width}-${theme}-${name}.png`), png)
          }
        }
        const navigate = async (view, label) => {
          if (phone) {
            await tap(id('mobile-tab-more'))
            await tap(id('more-' + view))
            await wait('!document.querySelector(".ic-more-sheet")')
          } else await tap(`.ic-sb-foot [aria-label="${label}"]`)
        }
        const topic = name => openWithPreferences(page, `${kernel.base}/?theme=${theme}&welcome=0&topic=${name}`,
          { locale: 'zh', 'workbench-layout': 'split' }, signal)
        await topic('tp-old-0')
        await check('welcome', '.ic-hero-title')
        const display = await evaluate("getComputedStyle(document.querySelector('.ic-hero-title')).fontFamily")
        const ui = await evaluate('getComputedStyle(document.body).fontFamily')
        assert.notEqual(display, ui)
        await topic('tp-atlas')
        await wait("!!document.querySelector('.ic-msg-bubble table')")
        await check('chat', '.ic-composer-box', {
          '.ic-msg.assistant .ic-msg-bubble': { borderRadius: '12px', boxShadow: 'none', fontSize: '14px', fontFamily: ui },
          '.ic-composer-box': { borderRadius: '16px' },
        })
        const composer = ['.ic-composer-textarea', '.ic-composer-box']
        await ratios([composer], ['.ic-msg.user .ic-msg-bubble', '.ic-msg.assistant .ic-msg-bubble'])
        if (!phone && theme === 'light') await spoiled(looks, composer)
        await tap(id(phone ? 'mobile-tab-board' : 'btn-board-expand'))
        if (!phone) await wait("!!document.querySelector('.ic-workbench.board-only')")
        const card = id('todo-card-td-review')
        await check('board', card, {
          [card]: { borderRadius: '12px', boxShadow: 'none' },
          [card + ' .ic-todo-card-phase']: { borderRadius: '6px', fontSize: '12px' },
          '.ic-kanban-col': { borderRadius: '16px' },
          [phone ? '.ic-tabbar [aria-current=page] svg' : '.ic-sb-foot [aria-current=page] svg']: { width: '20px', height: '20px' },
        })
        await ratios([], ['.ic-todo-card-phase', '.ic-todo-card-title', '.ic-todo-card-num'])
        assert.match(await evaluate(`document.querySelector('${card}').innerText`), /断网也能打开上次浏览的星区/)
        await tap(id('btn-board-new'))
        await check('form', '#ic-card-spec', {
          '#ic-card-title': { borderRadius: '10px', fontSize: phone ? '16px' : '13px' },
          ...(phone && { '#ic-card-title::placeholder': { fontSize: '14px' } }),
        })
        if (phone) assert.ok(await evaluate("document.querySelector('.ic-modal-foot .ic-btn.primary').getBoundingClientRect().height >= 44"))
        await ratios([['#ic-card-title'], ['#ic-card-spec']], ['.ic-modal-foot .ic-btn.primary'])
        await key('Escape')
        await wait("!document.querySelector('#ic-card-spec')")
        if (phone) {
          await tap('.ic-mobile-menu-btn')
          await wait(drawerOpen)
          await check('navigation', '.ic-sidebar.open')
          await key('Escape')
          await wait(drawerShut)
        }
        await navigate('knowledge', '知识库')
        await check('memories', '.ic-kb-row-title', {
          '.ic-kb-row': { borderRadius: '12px', boxShadow: 'none' },
          '.ic-kb-search input': { fontSize: phone ? '16px' : '13px' },
          [phone ? '.ic-phone-head-title' : '.ic-page-title']: { fontFamily: phone ? ui : display, fontSize: '24px' },
        })
        await ratios([['.ic-kb-search input', '.ic-kb-search']], ['.ic-kb-primary-tabs .ic-tab-btn', '.ic-kb-row-meta'])
        await tap(id('kb-tab-documents'))
        await check('documents', id('kb-document-list') + ' .ic-kb-row-title', { '.ic-kb-row': { borderRadius: '12px', boxShadow: 'none' } })
        await navigate('settings', '设置')
        await check('settings', '.ic-set-section-title', {
          '.ic-set-section-title': { fontSize: '16px', fontFamily: ui },
          '.ic-set-list': { borderRadius: '16px' },
          '.ic-set-section + .ic-set-section': { marginTop: phone ? '16px' : '24px' },
        })
        await ratios([], ['.ic-settings-tabs .ic-tab-btn', '.ic-set-row-desc'])
      }
      console.log('Minimum rendered contrast', minimum)
    }))
}

renderTest('#546 项目创建与克隆的等待文案不挪动按钮，失败可重试且焦点保留', options, signal =>
  withPhonePage(signal, seedFonts, async page => {
    const { size, kernel, send, tap, wait, evaluate, tabTo, read, answer, asked, enter, space, settle } = await busyPage(page)
    const rpc = 'import-github-project'
    const button = `document.querySelector('${id('project-submit')}')`
    const positions = () => evaluate(`Array.from(document.querySelectorAll('.ic-modal-foot button'), el => {
      const { x, y, width, height } = el.getBoundingClientRect()
      return [x, y, width, height]
    })`)
    for (const [width, height] of viewports) {
      await size(width, height)
      for (const locale of ['zh', 'en']) {
        for (const mode of ['workspace', 'github']) {
          const clone = mode === 'github'
          // Refuse both RPCs in the page. No local credentials, external clone or workspace creation.
          const url = `${kernel.base}/?welcome=0&theme=${clone ? 'dark' : 'light'}&fail=list-github-repos,${rpc}`
          await openWithPreferences(page, url, { locale }, signal)
          if (width === 390) {
            await tap('.ic-mobile-menu-btn')
            await wait(drawerOpen)
          }
          await tap(id('sidebar-new-btn'))
          await tap(id('new-menu-project'))
          await tap(id('source-' + mode))
          const field = clone ? '#ic-project-github' : '#ic-project-name'
          await tap(field)
          await send('Input.insertText', { text: clone ? 'example/atlas' : 'atlas-notes' })
          await tabTo(button)
          await waitCssSettled(evaluate, id('project-submit'), { signal })
          const rest = await positions()
          assert.equal(rest.length, 2)
          if (width === 390) {
            assert.ok(rest[0][3] >= 44)
            assert.equal(rest[0][3], rest[1][3])
          }
          assert.equal((await read(button)).text, WORDS[locale]['project.confirmCreation'])
          for (let attempt = 1; attempt <= 3; attempt++) {
            await answer.hold(rpc)
            if (attempt === 3) {
              // One JavaScript turn, before aria-busy has a chance to render.
              await evaluate(`${button}.form.requestSubmit(); ${button}.form.requestSubmit()`)
            } else await enter()
            await wait(`${button}.getAttribute('aria-busy') === 'true'`)
            await space()
            await evaluate(`${button}.click(); ${button}.form.requestSubmit()`)
            await settle()
            const busy = await read(button)
            assert.deepEqual([busy.text, busy.focus, busy.ariaDisabled, busy.disabled],
              [WORDS[locale][clone ? 'project.cloning' : 'common.saving'], 'button', 'true', false])
            assert.deepEqual(await positions(), rest)
            assert.equal(await asked(rpc), attempt)
            await answer.release()
            await wait(`${button}.getAttribute('aria-busy') === 'false'`)
            assert.equal((await read(button)).focus, 'button')
            assert.deepEqual(await positions(), rest)
          }
          assert.deepEqual(await evaluate('pageErrors'), [])
        }
      }
    }
  }))
