// @tier render @area knowledge engine board
import assert from 'node:assert/strict'
import { openCoreDb } from '../src/core/db.mjs'
import { openView, seedFonts } from './helpers/k460-font-scale.mjs'
import { shows, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const options = { skip: !findChromium() && '未找到 Chromium 或 Chrome' }

function seed(dataDir) {
  seedFonts(dataDir) // 已有一条未归档的项目记忆
  const db = openCoreDb({ dataDir })
  try {
    db.saveAgent({
      ...db.getAgent('agent-builder'),
      modelConfigs: [
        { id: 'main', harness: 'codex-acp', model: 'gpt-6.3-astra', effort: 'high' },
        { id: 'backup', harness: 'codex-acp', model: 'gpt-6.2-sol', effort: 'medium' },
      ],
    })
    db.saveMemory({ id: 'mem-pending', scope: 'global', title: '夜间观测', content: '默认使用深色背景。', status: 'pending' })
    db.saveMemory({ id: 'mem-rejected', scope: 'agent', scopeId: 'agent-builder', title: '图例配色', content: '固定使用白色。', status: 'rejected' })
    db.saveMemory({ id: 'mem-old', scope: 'global', title: '旧版星表', content: '仅手动更新。', status: 'approved' })
    db.setMemoryArchived('mem-old', true)
  } finally {
    db.close()
  }
}

renderTest('#489 桌面和手机展开筛选后，概览与全部分段一致，范围含归档且保留状态徽章', options,
  signal => withPhonePage(signal, seed, async page => {
    const { size, tap, wait, evaluate } = page
    for (const [width, height] of [[1280, 900], [390, 844]]) {
      await size(width, height)
      await openView(page, 'knowledge')
      if (width === 390) {
        await wait(shows('kb-filter-toggle'))
        assert.equal(await evaluate(shows('kb-memory-overview')), false)
        await tap('[data-testid=kb-filter-toggle]')
      }
      await wait(shows('kb-memory-overview'))
      const counts = await evaluate(`(() => {
        const overview = document.querySelector('[data-testid=kb-memory-overview]')
        const first = overview.firstElementChild
        return {
          visible: first.querySelector('strong').innerText,
          all: document.querySelector('.ic-tab-group [aria-selected=true] .ic-kb-count:not(.ic-kb-tab-count)').innerText,
          scopes: [...overview.children].slice(1, 4).map(el => el.innerText),
          title: first.title,
        }
      })()`)
      assert.equal(counts.visible, '3')
      assert.equal(counts.all, counts.visible)
      assert.deepEqual(counts.scopes, ['全局 2', '项目 1', 'Agent 1'])
      assert.equal(counts.title, '共 4 条 = 可见 3 条 + 已归档 1 条。「全部」分段只数可见记忆；按范围的统计含已归档。')
      assert.ok(await evaluate(shows('kb-memory-overview-visible')))
      for (const [id, label] of [['mem-pending', '待审核'], ['mem-rejected', '已拒绝'], ['mem-unit', '已生效']]) {
        assert.ok(await evaluate(`[...document.querySelectorAll('[data-memory-id="${id}"] .ic-kb-row-head .ic-badge')]
          .some(el => el.offsetHeight && el.innerText === '${label}')`), label)
      }
      assert.deepEqual(await evaluate('pageErrors'), [])
    }
  }))

renderTest('#489 中英文界面的主配置、备选链和抽屉均保留英文思考档位', options,
  signal => withPhonePage(signal, seed, async page => {
    const { size, tap, wait, evaluate } = page
    await size(390, 844)
    for (const locale of ['zh', 'en']) {
      await openView(page, 'agents', { locale })
      await tap('[data-testid=agent-list-item-agent-builder]')
      await wait(shows('model-line-0'))
      await tap('[data-testid=agent-fallback-toggle]')
      await wait(shows('model-line-1'))
      assert.ok(await evaluate(`[...document.querySelectorAll('.ic-chain-route-title')]
        .every(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth)`), '390px 下模型名完整显示')
      const labels = await evaluate(`[document.querySelector('.ic-agent-detail-subrow .ic-badge + .ic-badge').innerText,
        ...[...document.querySelectorAll('.ic-chain-route-title + .ic-badge')].map(el => el.innerText)]`)
      assert.deepEqual(labels, ['high', 'high', 'medium'])
      assert.deepEqual(await evaluate('pageErrors'), [])
      await openView(page, 'drawer', { locale })
      await wait(shows('drawer-model-box'))
      const hint = await evaluate("document.querySelector('[data-testid=drawer-model-box] .ic-hint').innerText")
      assert.equal(hint, locale === 'zh' ? '思考等级：high' : 'Reasoning · high')
      assert.deepEqual(await evaluate('pageErrors'), [])
    }
  }))
