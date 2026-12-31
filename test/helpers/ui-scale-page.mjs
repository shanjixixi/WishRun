// A workbench with pictures in it, and what is measured there at each display scale. All of it is fictional.
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { crc32, deflateSync } from 'node:zlib'
import { openCoreDb } from '../../src/core/db.mjs'
import { settleFrames } from './deterministic.mjs'
import { seedFonts } from './k460-font-scale.mjs'

/** Columns of one black and one white pixel: drawn at any size but its own, they turn grey. */
export function stripedPng(width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head.set([8, 0], 8) // 8 bits of grey
  const row = Buffer.from([0, ...Array.from({ length: width }, (_, x) => (x % 2 ? 255 : 0))])
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(Array(height).fill(row)))), chunk('IEND', Buffer.alloc(0))])
}

export const PICTURES = { chart: [300, 190], legend: [140, 90], plan: [280, 180], sheet: [2400, 1500] }

/** seedFonts plus a topic with an attached picture and one in the answer, and a decision with pictures as evidence. */
export function seedScale(dataDir) {
  seedFonts(dataDir)
  const [repoPath, dir] = [join(dataDir, '..', 'harbor-map'), join(dataDir, 'attachments')]
  for (const path of [repoPath, dir]) mkdirSync(path, { recursive: true })
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ updateCheckEnabled: false }) // a new release would add a button to the sidebar
    db.createProject({ id: 'harbor', name: '港湾地图', repoPath, autoDispatch: false })
    db.createTopic({ id: 'tp-chart', projectId: 'harbor', title: '海图导出', autopilot: false })
    const files = Object.fromEntries(Object.entries(PICTURES).map(([name, [width, height]]) => {
      const buf = stripedPng(width, height)
      const relPath = `att-${name}.png`
      writeFileSync(join(dir, relPath), buf)
      writeFileSync(join(repoPath, `${name}.png`), buf)
      return [name, db.createAttachment({
        id: `att-${name}`, originalName: `${name}.png`, mime: 'image/png', size: buf.length, sha256: createHash('sha256').update(buf).digest('hex'),
        relPath, width, height, scope: 'message',
      })]
    }))
    db.appendTopicMessage('tp-chart', { role: 'user', content: '导出图在这里，缩小界面以后还看得清吗？', meta: { attachments: [files.chart, files.sheet] } })
    db.appendTopicMessage('tp-chart', { role: 'assistant', content: '看得清，图片按原来的像素显示：\n\n![海图总览](chart.png)\n\n界面收紧了，图片没有跟着变小。' })
    db.appendTopicMessage('tp-chart', { role: 'assistant', content: '图例也是：\n\n![图例](legend.png)' })
    // Code in the smallest heading is the smallest text there is.
    db.appendTopicMessage('tp-atlas', { role: 'assistant', content: '### 改在 `footer.js`\n\n更新时间已经补上。' })
    db.createCard({
      id: 'card-chart', kind: 'decision', projectId: 'harbor', topicId: 'tp-chart', title: '用哪一张海图？',
      questions: [{ id: 'q', prompt: '用哪一张？', options: [{ id: 'a', label: '总览' }, { id: 'b', label: '平面图' }] }],
      evidence: [
        { kind: 'attachment', attachmentId: 'att-chart', label: '总览' },
        { kind: 'attachment', attachmentId: 'att-plan', label: '平面图' },
      ],
    })
  } finally {
    db.close()
  }
  // A dozen topics are made within a millisecond. Apart, their order is the same every time.
  const raw = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'))
  raw.exec('update topics set updated_at = updated_at - rowid * 1000, created_at = created_at - rowid * 1000')
  raw.close()
}

/** The tools of `withPhonePage` for the display scale. */
export function scalePage({ evaluate, wait, send, go }) {
  const settle = () => settleFrames(evaluate, 6)
  return {
    settle,
    /** Stores a scale for the next page load. null: never chosen. */
    store: async scale => {
      const set = () => evaluate(scale === null ? "localStorage.removeItem('infinite-code:ui-scale')" : `localStorage.setItem('infinite-code:ui-scale', '${scale}')`)
      await set().catch(async () => { await go('&welcome=0'); await set() }) // the blank start page has no storage
    },
    shown: () => evaluate("[document.documentElement.dataset.uiScale, localStorage.getItem('infinite-code:ui-scale')]"),
    box: sel => evaluate(`(r => r && ({ x: r.x, y: r.y, width: r.width, height: r.height }))(document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect())`),
    /** [drawn width, drawn height, own width, own height] of each picture, without its frame. */
    pictures: sel => evaluate(`[...document.querySelectorAll(${JSON.stringify(sel)})].map(img => { const css = getComputedStyle(img), r = img.getBoundingClientRect(); return [r.width - 2 * parseFloat(css.borderLeftWidth), r.height - 2 * parseFloat(css.borderTopWidth), img.naturalWidth, img.naturalHeight].map(n => Math.round(n * 100) / 100) })`),
    loaded: sel => wait(`(all => all.length > 0 && all.every(img => img.complete && img.naturalWidth > 0))([...document.querySelectorAll(${JSON.stringify(sel)})])`, `${sel} is loaded`),
    async drag(sel, by) {
      const r = await evaluate(`(r => [r.x + r.width / 2, r.y + r.height / 2])(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect())`)
      const mouse = (type, x, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y: r[1], button: 'left', ...extra })
      await mouse('mouseMoved', r[0], { button: 'none' })
      await mouse('mousePressed', r[0], { buttons: 1, clickCount: 1 })
      for (const step of [0.5, 1]) await mouse('mouseMoved', r[0] + by * step, { buttons: 1 })
      await settle()
      await mouse('mouseReleased', r[0] + by, { clickCount: 1 })
      await settle()
    },
  }
}

/** Every box on the page with what decides how it looks. Two pages that look the same give the same list. */
export const LOOK = `[...document.querySelectorAll('body *')].filter(el => el.getClientRects().length && !el.closest('.ic-card-orb, .ic-card-beam, .ic-card-live-icon, .ic-card-live-elapsed')).map(el => {
  const css = getComputedStyle(el), r = el.getBoundingClientRect()
  return [el.tagName, el.getAttribute('class'), r.x, r.y, r.width, r.height, css.fontSize, css.lineHeight, css.padding, css.margin, css.gap, css.borderRadius, css.color].join(' | ')
})`
