// Pictures, seed data and page tools for the image viewer. All of it is fictional.
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { openCoreDb } from '../../src/core/db.mjs'
import { settleFrames, waitCssSettled } from './deterministic.mjs'

/** A light sheet with a line every 100 pixels and a dark block of 60 pixels in each corner. */
export function gridPng(width, height) {
  const edge = (at, length) => at < 60 || at >= length - 60
  const line = y => Buffer.from([0, ...Array.from({ length: width }, (_, x) => (edge(x, width) && edge(y, height) ? 40 : x % 100 && y % 100 ? 244 : 176))])
  const [corner, rule, plain] = [line(0), line(100), line(61)]
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)]
    size.writeUInt32BE(data.length)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([size, body, sum])
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head.set([8, 0], 8)
  const rows = Array.from({ length: height }, (_, y) => (edge(y, height) ? corner : y % 100 ? plain : rule))
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 1 })), chunk('IEND', Buffer.alloc(0))])
}

/** Without a width and height of its own, as many exported icons are. */
const LEGEND = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 24"><rect width="48" height="24" fill="#dfeeee"/><path d="M4 18 16 7l9 8 8-9 11 12" fill="none" stroke="#2d6f73" stroke-width="2"/></svg>'

export const PICTURES = { wide: [2880, 1800], tall: [3840, 2985], small: [320, 200] }

/** A message with three attached pictures, an answer with a PNG and an SVG, and a card with two pictures as evidence. */
export function seedPictures(dataDir, png = name => gridPng(...PICTURES[name])) {
  const repoPath = join(dataDir, '..', 'harbor-map')
  const dir = join(dataDir, 'attachments')
  for (const path of [dir, join(repoPath, 'docs')]) mkdirSync(path, { recursive: true })
  writeFileSync(join(repoPath, 'docs/legend.svg'), LEGEND)
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'harbor', name: '港湾地图', repoPath, autoDispatch: false })
    db.createTopic({ id: 'tp-chart', projectId: 'harbor', title: '海图导出', autopilot: false })
    const attachments = Object.entries(PICTURES).map(([name, [width, height]]) => {
      const buf = png(name)
      const relPath = `att-${name}-${name}.png`
      writeFileSync(join(dir, relPath), buf)
      if (name === 'wide') writeFileSync(join(repoPath, 'docs/chart.png'), buf)
      return db.createAttachment({
        id: `att-${name}`, originalName: `${name}.png`, mime: 'image/png', size: buf.length, sha256: createHash('sha256').update(buf).digest('hex'),
        relPath, width, height, scope: 'message',
      })
    })
    db.appendTopicMessage('tp-chart', { id: 'msg-ask', role: 'user', content: '三张导出图都在这里。', meta: { attachments }, createdAt: Date.UTC(2026, 0, 5, 2, 30) })
    db.appendTopicMessage('tp-chart', { id: 'msg-answer', role: 'assistant', content: '导出好了：\n\n![海图总览](docs/chart.png)\n\n![图例](docs/legend.svg)', createdAt: Date.UTC(2026, 0, 5, 2, 31) })
    db.createCard({
      id: 'card-chart', kind: 'decision', projectId: 'harbor', topicId: 'tp-chart', title: '选一张海图',
      questions: [{ id: 'q', prompt: '用哪一张？', options: [{ id: 'a', label: '横版' }, { id: 'b', label: '竖版' }] }],
      evidence: [
        { kind: 'attachment', attachmentId: 'att-wide', label: '横版海图' },
        { kind: 'attachment', attachmentId: 'att-tall', label: '竖版海图' },
      ],
    })
  } finally {
    db.close()
  }
}

/** The tools of `withPhonePage` for the viewer. */
export function viewerPage({ evaluate, wait, send, go }) {
  const settle = async () => {
    await waitCssSettled(evaluate, '.ic-lightbox-frame')
    await wait("(img => !!img?.complete && img.naturalWidth > 0)(document.querySelector('.ic-lightbox-img'))", 'the picture')
    await settleFrames(evaluate, 3)
  }
  const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, ...extra })
  return {
    settle,
    mouse,
    /** Moves the pointer and waits until the page has handled it. Chromium answers a move at once and delivers it with the next frame. */
    async move(x, y, extra) {
      await evaluate('window.pointerSeen = null; addEventListener("pointermove", e => { window.pointerSeen = e.clientX }, { capture: true, once: true })')
      await mouse('mouseMoved', x, y, extra)
      await wait('window.pointerSeen !== null', `the pointer at ${x}, ${y}`)
      await settleFrames(evaluate)
    },
    load: (query = '', locale = 'zh') => go('&welcome=0&topic=tp-chart' + query, locale),
    /** Opens a picture the way a click does: `attachment-thumb` of the message by its position, or any other element. */
    async open(selector, index = 0) {
      const target = `document.querySelectorAll(${JSON.stringify(selector)})[${index}]`
      await wait(`!!${target}`, selector)
      await evaluate(`${target}.click()`)
      await wait("!!document.querySelector('[data-testid=image-lightbox]')")
      await settle()
    },
    async press(key, modifiers = 0) {
      const code = { ArrowLeft: 37, ArrowRight: 39, Escape: 27 }[key] || key.charCodeAt(0)
      for (const type of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, windowsVirtualKeyCode: code, modifiers })
      await settleFrames(evaluate, 3)
    },
    async clickAt(x, y) {
      await mouse('mousePressed', x, y, { button: 'left', buttons: 1, clickCount: 1 })
      await mouse('mouseReleased', x, y, { button: 'left', clickCount: 1 })
      await settleFrames(evaluate, 3)
    },
    closed: () => wait("!document.querySelector('[data-testid=image-lightbox]')", 'the viewer is closed'),
    zoomLabel: () => evaluate("document.querySelector('.ic-lightbox-zoom').textContent"),
  }
}
