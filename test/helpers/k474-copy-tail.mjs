// #474 The five copy buttons of the image viewer, the file preview and the agent page, and the way to each of them.
// Shared by the render test and the screenshot script. Fixture data is fictional.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { openCoreDb } from '../../src/core/db.mjs'
import { settleFrames, waitCssSettled } from './deterministic.mjs'
import { COPY_MS, TOAST_MS, copyPage, seedCopy } from './k464-page.mjs'
import { openPhonePage } from './phone-page.mjs'

const NOTE = '# 水深图层\n\n默认打开，颜色每 20 米换一档。\n\n| 水深 | 颜色 |\n| --- | --- |\n| 0–20 米 | 浅青 |\n| 20–40 米 | 湖蓝 |\n'

/** A picture for the viewer: bands of depth with a wavy edge. */
function bandsPng(width = 480, height = 240) {
  const bands = [[214, 240, 238], [158, 217, 220], [92, 178, 199], [46, 127, 168], [24, 78, 122]]
  const rows = Array.from({ length: height }, (_, y) => [0, ...Array.from({ length: width }, (_, x) => {
    const at = Math.floor((y + 14 * Math.sin(x / 48)) / height * bands.length)
    return bands[Math.max(0, Math.min(bands.length - 1, at))]
  }).flat()])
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
  head.set([8, 2], 8)
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.from(rows.flat()))), chunk('IEND', Buffer.alloc(0))])
}

/** The data of #464, a project folder with a note and a picture, and an answer that links both. */
export function seedTail(dataDir) {
  seedCopy(dataDir)
  const repoPath = join(dataDir, '..', 'harbor-map')
  mkdirSync(join(repoPath, 'docs'), { recursive: true })
  writeFileSync(join(repoPath, 'docs/depth-layer.md'), NOTE)
  writeFileSync(join(repoPath, 'docs/depth-bands.png'), bandsPng())
  const db = openCoreDb({ dataDir })
  try {
    db.updateProject('proj-harbor', { repoPath })
    db.appendTopicMessage('tp-harbor', { id: 'msg-files', role: 'assistant', content: '说明在 [depth-layer.md](docs/depth-layer.md)，色带在 [depth-bands.png](docs/depth-bands.png)。' })
  } finally {
    db.close()
  }
}

/** Where each button is, and the words its toast says. `label`: the button has a text next to its icon. */
export const TAIL = {
  link: { place: 'viewer', button: "document.querySelector('.ic-lightbox-bar button.ic-btn:not(.primary, [aria-label])')", label: true, said: { zh: '已复制图片链接', en: 'Image link copied' } },
  image: { place: 'viewer', button: "document.querySelector('.ic-lightbox-bar button.primary')", label: true, said: { zh: '已复制图片到剪贴板', en: 'Image copied to clipboard' } },
  path: { place: 'file', button: "document.querySelector('.ic-file-preview-path')", said: { zh: '已复制文件路径', en: 'Path copied' } },
  text: { place: 'file', button: "document.querySelector('.ic-file-preview-acts button.ghost')", label: true, said: { zh: '已复制文件内容', en: 'File contents copied' } },
  agent: { place: 'agent', button: "document.querySelector('[data-testid=btn-copy-agent-id]')", said: { zh: '已复制 Agent ID：agent-builder', en: 'Agent ID copied · agent-builder' } },
}

/** How long the buttons waited before #474. The clock stops these too, so that the old page can be measured. */
export const OLD_MS = [1800, 2200]

/** The tools of `copyPage` for the buttons above. */
export async function tailPage(page) {
  const { evaluate, wait, go, size } = page
  const tools = await copyPage(page, [TOAST_MS, COPY_MS, ...OLD_MS])
  const { click } = tools
  const still = async sel => {
    await waitCssSettled(evaluate, sel)
    await settleFrames(evaluate)
  }
  return {
    ...tools,
    /** Shows the place in a window of this size. */
    async show(place, { width = 1280, height = 800, locale = 'zh' } = {}) {
      await size(width, height)
      await go('&welcome=0&topic=tp-harbor', locale)
      if (place === 'agent') {
        if (width <= 860) await openPhonePage(page, 'agents')
        else await click("document.querySelector('.ic-sb-foot [data-brand-icon=agents]')?.closest('button')")
        await click("document.querySelector('[data-testid=agent-list-item-agent-builder]')")
        await wait(`!!${TAIL.agent.button}`)
        return still('.ic-agent-id-copy')
      }
      await click(`document.querySelector('[data-testid=md-file-link][data-file-kind=${place === 'viewer' ? 'image' : 'markdown'}]')`)
      if (place === 'viewer') await wait("!!document.querySelector('.ic-lightbox-img')?.naturalWidth", 'the picture')
      else await wait("!!document.querySelector('[data-testid=file-preview-markdown] table')", 'the note')
      await still(place === 'viewer' ? '.ic-lightbox-frame' : '.ic-file-preview-drawer')
    },
    /** Presses a button and waits until its toast is there. */
    async press(spot, locale = 'zh') {
      const had = await evaluate('toasts().length')
      await click(TAIL[spot].button)
      await wait(`toasts().length === ${had + 1} && toasts().at(-1).text === ${JSON.stringify(TAIL[spot].said[locale])}`, `the toast of ${spot}`)
    },
    /** What the button shows once nothing moves any more. */
    async look(spot) {
      await settleFrames(evaluate)
      await evaluate('film.end()')
      await settleFrames(evaluate)
      return evaluate(`(b => ({
        text: b.innerText.trim(), icons: [...b.querySelectorAll('svg')].map(el => el.classList[1]),
        size: [b.offsetWidth, b.offsetHeight], bar: b.parentElement.offsetHeight, ticked: !!b.querySelector('.lucide-check'),
      }))(${TAIL[spot].button})`)
    },
  }
}
