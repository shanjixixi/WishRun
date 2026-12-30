// #457 Measures a keyboard focus ring on screen: the same pixels with and without focus. Shared by the render test and
// the screenshot script, so that the numbers on the pictures are the ones the test asserts.
import { openCoreDb } from '../../src/core/db.mjs'
import { seedTruth } from './k456-truth.mjs'
import { atOnce } from './palette-looks.mjs'

const DIFF = '@@ -1,3 +1,4 @@\n const layers = []\n-const depth = false\n+const depth = true\n+layers.push(depth)\n export default layers\n'

/** The data of #456 plus what #457 needs: a card with changed files and some token usage. */
export function seedFocus(dataDir) {
  seedTruth(dataDir)
  const db = openCoreDb({ dataDir })
  try {
    db.updateTodo('td-layer', {
      spec: '给水深图层加一个开关，默认打开。\n\n[水深图层说明](/api/documents/doc-layer "14 字")',
      deliverable: { text: '开关已经接好，默认打开。', delivered: true },
      diffs: ['src/layers/depth.js', 'src/layers/legend.js'].map(path => ({ path, status: 'modified', additions: 2, deletions: 1, hunk: DIFF })),
    })
    for (let day = 0; day < 5; day++) {
      db.recordUsage({ topicId: 'tp-harbor', projectId: 'proj-harbor', model: 'demo-model', inputTokens: 4_000 * (day + 2), outputTokens: 900 * (day + 1), recordedAt: Date.now() - day * 86_400_000 })
    }
  } finally {
    db.close()
  }
}

const byId = id => `document.querySelector('[data-testid="${id}"]')`
const labelled = label => `document.querySelector('.ic-drawer [aria-label="${label}"]')`

/** [name, expression] of the controls whose rings are measured and shown: the ones a person meets most, one per style. */
export const RING_CONTROLS = {
  workbench: [
    ['输入区按钮', "document.querySelector('.ic-composer-box button:not([disabled])')"],
    ['新建', byId('sidebar-new-btn')],
    ['搜索', byId('topbar-search-trigger')],
    ['话题行', byId('topic-row-tp-harbor')],
    ['卡片', byId('todo-card-td-layer')],
    ['页签', "document.querySelector('.ic-board-pane .ic-tab-btn')"],
    ['筛选', byId('btn-board-filter')],
  ],
  filter: [
    ['看板搜索框', byId('input-board-search')],
    ['阶段下拉框', byId('select-filter-stage')],
  ],
  drawer: [
    ['问总管', byId('btn-drawer-reference-card')],
    ['导出', labelled('导出 Markdown')],
    ['刷新详情', labelled('刷新详情')],
    ['删除任务卡', byId('btn-delete-todo')],
    ['复制', "[...document.querySelectorAll('.ic-drawer .ic-btn.sm.ghost')].find(el => el.textContent.trim() === '复制')"],
    ['主按钮', "document.querySelector('.ic-drawer .ic-btn.primary')"],
  ],
  phone: [
    ['手机返回键', byId('chat-back')],
    ['输入区按钮', "document.querySelector('.ic-composer-box button:not([disabled])')"],
  ],
}

/** Fields whose frame is drawn around the input, so the frame carries the ring. */
const FRAMES = '.ic-filter-search, .ic-kb-search, .ic-num-field, .ic-model-picker-search, .ic-executor-picker'

/**
 * In the page: `off` and `on` are PNGs of the same view, looked at in `spot`. Returns the contrast that 90% of a ring of
 * `width` px around `box` reaches between the two. A ring that is faint, cut off by an edge or missing brings the number
 * down alike.
 */
async function compare(off, on, spot, box, width) {
  const pixels = async b64 => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type: 'image/png' }))
    const [w, h] = [Math.min(spot.w, bitmap.width - spot.x), Math.min(spot.h, bitmap.height - spot.y)]
    const ctx = new OffscreenCanvas(w, h).getContext('2d')
    ctx.drawImage(bitmap, -spot.x, -spot.y)
    return ctx.getImageData(0, 0, w, h).data
  }
  const [a, b] = [await pixels(off), await pixels(on)]
  const lin = v => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
  const lum = (d, i) => 0.2126 * lin(d[i]) + 0.7152 * lin(d[i + 1]) + 0.0722 * lin(d[i + 2])
  const ratios = []
  for (let i = 0; i < a.length; i += 4) {
    if (a[i] === b[i] && a[i + 1] === b[i + 1] && a[i + 2] === b[i + 2]) continue
    const [hi, lo] = [lum(a, i), lum(b, i)].sort((p, q) => q - p)
    ratios.push((hi + 0.05) / (lo + 0.05))
  }
  ratios.sort((p, q) => q - p)
  // The shortest a ring can be: inset by its own width, with the corners cut by the radius.
  const [w, h] = [box.w - 2 * width, box.h - 2 * width]
  const area = width * (2 * (w + h) - (8 - 2 * Math.PI) * Math.min(box.r, w / 2, h / 2))
  return Math.round((ratios[Math.floor(area * 0.9)] || 1) * 100) / 100
}

/**
 * Puts keyboard focus on the element `expr` stands for and measures its ring. `width` is that of the ring. The clips are
 * returned as well: { ratio, off, on, box, name }.
 *
 * `still`, a Map that is empty for every state of the page, is for measuring several controls of it: the pictures are of
 * the whole window then, and the one without focus is taken once for all controls that are seen from the same scroll
 * positions.
 */
export async function measureRing({ send, evaluate }, expr, { width = 2, pad = 8, scale = 1, still } = {}) {
  // The focus comes and goes at once, without the frames of a transition, and a screenshot draws what there is by then.
  await evaluate(atOnce(() => document.activeElement?.blur()))
  const { scrolled, ...box } = await evaluate(`(() => {
    const el = ${expr}
    el.scrollIntoView({ block: 'center', inline: 'center' }) // where the browser puts what Tab reaches out of view
    const owner = el.closest(${JSON.stringify(FRAMES)}) || el
    const r = owner.getBoundingClientRect()
    const scrolled = [...document.querySelectorAll('*')].flatMap((el, i) => el.scrollTop || el.scrollLeft ? [i, el.scrollTop, el.scrollLeft] : []).join()
    return { scrolled, x: r.x, y: r.y, w: r.width, h: r.height, r: parseFloat(getComputedStyle(owner).borderTopLeftRadius) || 0 }
  })()`)
  const clip = { x: Math.max(0, box.x - pad), y: Math.max(0, box.y - pad), width: box.w + 2 * pad, height: box.h + 2 * pad, scale }
  const shot = async () => (await send('Page.captureScreenshot', { format: 'png', ...(!still && { clip }) })).data
  const off = still?.get(scrolled) ?? await shot()
  still?.set(scrolled, off)
  // After a real key the browser draws the ring for a scripted focus too, as it does for Tab.
  for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 })
  await evaluate(atOnce(`() => (${expr}).focus({ preventScroll: true })`))
  const name = await evaluate(`(el => document.activeElement === el && el.matches(':focus-visible') && (el.getAttribute('aria-label') || el.innerText || el.className).trim().slice(0, 40))(${expr})`)
  const on = await shot()
  const at = s => ({ w: box.w * s, h: box.h * s, r: box.r * s })
  // The place of the clip in the pictures: all of it, or there in the window.
  const spot = still ? { x: Math.round(clip.x), y: Math.round(clip.y), w: Math.round(clip.width), h: Math.round(clip.height) } : { x: 0, y: 0, w: 1e6, h: 1e6 }
  const ratio = await evaluate(`(${compare})(${[off, on, spot, at(scale), width * scale].map(value => JSON.stringify(value)).join(', ')})`)
  return { ratio, off, on, box, name }
}
