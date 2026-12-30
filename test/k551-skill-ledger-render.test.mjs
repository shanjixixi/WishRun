// @tier render @area knowledge settings
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openCoreDb } from '../src/core/db.mjs'
import { createSkillLibrary } from '../src/core/skill-library.mjs'
import { waitCssSettled } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { atRest } from './helpers/page-at-rest.mjs'
import { withPhonePage, drawerOpen, drawerShut } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'
import { openWithPreferences } from './helpers/render-matrix.mjs'

const evidence = process.env.IC_K551_EVIDENCE && evidenceOut('k551-visual')
const id = name => `[data-testid="${name}"]`

function seed(dataDir) {
  const repoPath = join(dataDir, 'atlas')
  for (let i = 1; i <= 20; i++) {
    const name = 'map-' + String(i).padStart(2, '0')
    const dir = join(repoPath, '.agents', 'skills', name)
    mkdirSync(dir, { recursive: true })
    const description = `Check map layer ${i} for missing labels, broken links and stale coordinates before exporting the atlas.`
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\naliases: [layer-${i}]\nreplaces: legacy-${i}\n---\n`)
  }
  const git = (...args) => execFileSync('git', args, { cwd: repoPath, stdio: 'ignore' })
  git('init', '-b', 'main')
  git('add', '.')
  git('-c', 'user.email=demo@example.com', '-c', 'user.name=Demo', 'commit', '-m', 'feat(#12): map checks')
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true, quotaAutoRefreshMin: 0 })
    const project = db.createProject({ id: 'atlas', name: 'Atlas', repoPath, defaultBranch: 'main', autoDispatch: false })
    db.saveMemory({ scope: 'project', scopeId: project.id, category: 'convention', title: 'Atlas export', content: 'Validate layers before printing.', status: 'approved' })
    const card = db.createTodo({ projectId: project.id, title: 'Atlas export', worktreePath: repoPath })
    const lib = createSkillLibrary({ dataDir })
    for (const name of ['map-20', 'atlas-print', 'atlas-review']) {
      lib.writeGlobalSkill({ name, description: 'Verify the printed map legend.', content: 'Test', sourceTodoId: card.id, projectId: project.id })
      if (name !== 'atlas-review') lib.reviewGlobalSkill({ name, status: 'approved' })
    }
  } finally { db.close() }
}

renderTest('#551 技能账本 · 诊断深链、版本、未列出查询和本卡预览', {
  skip: !findChromium() && !evidence && 'Chromium unavailable',
}, signal => withPhonePage(signal, seed, async phonePage => {
  const page = await atRest(phonePage)
  const { send, evaluate, size, wait, still, tap, kernel } = page
  await send('Page.addScriptToEvaluateOnNewDocument', { source: 'console.error = (...args) => pageErrors.push(args.join(" "))' })
  for (const [width, locale, theme] of [[1440, 'zh', 'light'], [390, 'en', 'dark'], [390, 'zh', 'dark'], [1440, 'en', 'light']]) {
    const phone = width < 860
    await size(width, phone ? 844 : 900)
    await openWithPreferences(page, `${kernel.base}/?theme=${theme}&welcome=0`, { locale }, signal)
    await still()
    const snap = async (name, selector) => {
      await waitCssSettled(evaluate, selector, { signal })
      assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true)
      assert.deepEqual(await evaluate('window.pageErrors'), [])
      if (!evidence || (phone ? locale === 'zh' : locale === 'en')) return
      mkdirSync(evidence, { recursive: true })
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, `${name}-${locale}.png`), Buffer.from(data, 'base64'))
    }
    const navigate = async label => {
      if (phone) {
        await tap('.ic-mobile-menu-btn')
        await wait(drawerOpen)
      }
      await tap(`nav.ic-sb-foot button[aria-label="${label}"]`)
      if (phone) await wait(drawerShut)
    }
    await navigate(locale === 'zh' ? '设置' : 'Settings')
    await tap('.ic-settings-adv-tab')
    // #579 Three requests answer one by one, and each answer pushes the rows below it down. A tap aimed before the last
    // of them lands on whatever has moved there, and no table ever comes.
    await still('true', `/20/.test(document.querySelector('${id('diag-group-skills')} .ic-diag-disclosure-summary')?.innerText)`)
    await tap(id('diag-toggle-skills'))
    await wait('!!document.querySelector("[data-testid=skill-ledger-table]")')
    await evaluate('document.querySelector("[data-testid=diag-group-skills]").scrollIntoView({block:"start"}); document.querySelector("#adv-diagnostics").closest(".ic-page-scroll").scrollBy(0,-72); true')
    await snap('after-diagnostics', id('skill-ledger-table'))
    await tap(id('open-skill-ledger'))
    await still('true', '!!document.querySelector("[data-testid=ledger-health]")')
    assert.equal(await evaluate('document.querySelector("[data-testid=kb-tab-skills]").ariaSelected'), 'true')
    assert.equal(await evaluate('!!document.querySelector("[data-testid=kb-btn-new-document], [data-testid=kb-btn-add-memory]")'), false)
    const content = name => evaluate(`document.querySelector('${id(name)}').innerText`)
    assert.match(await content('ledger-health'), /10\/20/)
    assert.match(await content('ledger-health'), /1\/1/)
    assert.equal(await evaluate('document.querySelectorAll("[data-testid=skill-evidence] > div").length'), 5)
    assert.match(await evaluate('document.querySelector("[data-stage=read]").innerText'), locale === 'zh' ? /未知 21 项/ : /21 unknown/)
    assert.equal(await evaluate(`[...document.querySelectorAll('.ic-kb-primary-tabs, .ic-skill-ledger, .ic-skill-line, .ic-skill-list')].every(el => el.scrollWidth <= el.clientWidth + 1)`), true)
    await snap('after-ledger', id('ledger-health'))
    await tap(id('skill-omitted-only'))
    const count = () => evaluate('document.querySelectorAll("[data-testid=skill-row]").length')
    assert.equal(await count(), 10)
    const search = async text => {
      await tap(id('skill-query'))
      await evaluate(`document.querySelector('[data-testid="skill-query"]').select()`)
      await send('Input.insertText', { text })
    }
    await search('layer-20')
    await wait('document.querySelectorAll("[data-testid=skill-row]").length === 1')
    assert.match(await content('skill-row'), /map-20/)
    await tap('[data-testid=skill-row] summary')
    const version = await content('skill-row')
    assert.match(version, /git-tree:[0-9a-f]{40}/)
    assert.match(version, /legacy-20/)
    assert.match(version, /#12/)
    if (phone) await evaluate('document.querySelector(".ic-skill-detail").scrollIntoView({ block: "center" }); true')
    await snap('after-version', '.ic-skill-detail')
    await search('not-installed')
    await wait(`document.querySelector('.ic-skill-list').innerText.includes('${locale === 'zh' ? '未安装' : 'not installed'}')`)
    await search('a')
    await tap(id('skill-omitted-only'))
    await tap(id('skill-layer-global'))
    await wait('document.querySelectorAll("[data-testid=skill-row]").length === 3')
    const list = () => evaluate('document.querySelector(".ic-skill-list").innerText')
    assert.match(await list(), locale === 'zh' ? /未批准/ : /Not approved/)
    if (phone) await evaluate('document.querySelector(".ic-skill-list").scrollIntoView({ block: "center" }); true')
    await snap('after-global', '.ic-skill-list')
    await search('map-20')
    await wait('document.querySelectorAll("[data-testid=skill-row]").length === 1')
    assert.match(await list(), locale === 'zh' ? /被同名技能遮蔽/ : /Shadowed/)
    await evaluate(`(() => {
      const select = document.querySelector('[data-testid=skill-card]')
      select.selectedIndex = 1
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    await wait(`document.querySelector('[data-testid=skill-card]')?.selectedIndex === 1 &&
      document.querySelector('[data-testid=ledger-health]')?.innerText.includes('${locale === 'zh' ? '工作目录' : 'Working directory'}')`)
    await tap('[data-testid=skill-row] summary')
    assert.match(await content('skill-row'), /sha256:[0-9a-f]{64}/)
    await tap(id('kb-tab-documents'))
    await still('true', '!!document.querySelector("[data-testid=kb-btn-new-document]")')
    await tap(id('kb-tab-skills'))
    await wait('!!document.querySelector("[data-testid=ledger-health]")')
    assert.deepEqual(await evaluate('window.pageErrors'), [])
  }
}))
