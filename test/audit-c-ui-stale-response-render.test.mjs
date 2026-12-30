// @tier render @area todos board cards schedules projects files
// #531 / audit C. Hold *completed* replies in the browser. Only Git data and the two filesystem roots are synthetic.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { createDeferredGate, settleFrames, waitCssSettled, waitUntil } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, rpc, stop, waitFor } from './helpers/real-render.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const binary = findChromium()
const phase = process.env.IC_K531_EVIDENCE
const out = ['before', 'after'].includes(phase) && evidenceOut('k531-visual')
const q = JSON.stringify

function pageHooks(makeGate) {
  localStorage.setItem('infinite-code:locale', 'zh')
  window.errors = []
  addEventListener('error', e => errors.push(e.message))
  addEventListener('unhandledrejection', e => errors.push(String(e.reason)))
  const log = console.error.bind(console)
  console.error = (...args) => { errors.push(String(args[0])); log(...args) }
  window.EventSource = class extends EventSource {
    constructor(...args) { super(...args); window.stream = this }
  }
  window.one = s => document.querySelector(s)
  window.at = id => one('[data-testid="' + id + '"]')
  window.put = (el, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value)
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  }
  window.titleOfDrawer = () => one('.ic-drawer .ic-modal-title')?.innerText
  window.reopen = () => [...document.querySelectorAll('.ic-drawer button')].find(b => b.innerText === '重新打开')
  window.picker = () => at('directory-picker-modal')
  window.quick = label => [...picker().querySelectorAll('button')].find(b => b.innerText === label)
  window.useFolder = () => picker().querySelector('.ic-modal-foot button.primary')
  window.branch = () => one('.ic-subtabs select')
  window.historyTab = () => [...document.querySelectorAll('.ic-subtabs .ic-tab-btn')].at(-1)
  window.project = name => [...document.querySelectorAll('div.ic-nav-item[role=button]')].find(el => el.innerText.includes(name))
  window.syncCount = () => window.__icStateSync.stats.full + window.__icStateSync.stats.delta
  window.calls = []
  window.gates = {}
  window.hold = (key, name, match) => {
    gates[key] = { name, match, gate: makeGate() }
  }
  const request = window.fetch.bind(window)
  window.fetch = async (url, opts) => {
    const { pathname, searchParams } = new URL(url, location.href)
    const name = pathname.split('/').pop()
    const fs = pathname === '/api/fs/list'
    if (!fs && !['todo-action', 'get-todo-detail', 'list-schedules', 'project-commits', 'project-commit-diff'].includes(name)) {
      return request(url, opts)
    }
    const input = fs ? { path: searchParams.get('path') || '/sample' } : JSON.parse(opts.body).input
    const call = { name, input }
    calls.push(call)
    const held = Object.values(gates).find(g => !g.taken && g.name === name &&
      Object.entries(g.match).every(([k, v]) => input[k] === v))
    if (held) held.taken = true
    const response = fs ? Response.json({
      ok: true, currentPath: input.path, entries: [],
      quickRoots: ['alpha', 'beta'].map(label => ({ label, path: '/' + label })),
    }) : await request(url, opts)
    const body = await response.json()
    if (held) {
      const failure = await held.gate.enter()
      if (failure) { call.done = true; throw new Error(failure) }
      if (held.other) body.result.todo = held.other
    }
    // Mark consumption of the body, not just the arrival of headers. Follow-up reads join the same log.
    response.json = async () => { call.done = true; return body }
    return response
  }
}

renderTest('#531 迟到的响应不能改变当前选择', { skip: !binary && !out && '未找到 Chromium' }, async (signal, t) => {
  const { root, defer } = tempDir(t, 'ic-k531-render-')
  // Deliver only the SSE frames the test sends, including the case where all events for the selected card were lost.
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: root, adapters: new Map(), log: {} })
  defer(() => core.dispose())
  await core.startupRecovery
  const { db, dispatchRpc } = core
  db.updateSettings({ onboardingCompleted: true })
  const stars = db.createProject({ name: '星图', repoPath: root, autoDispatch: false })
  const blue = db.createProject({ name: '蓝海', repoPath: join(root, 'blue'), autoDispatch: false })
  const topic = db.createTopic({ projectId: stars.id, title: '离线地图', autopilot: false })
  const card = title => db.createTodo({ projectId: stars.id, topicId: topic.id, title, kind: 'research' }).id
  const a = card('绘制等高线')
  const b = card('临时草稿')
  const deep = card('核对坐标系')
  core.dispatchRpc = async (name, input, ...rest) => {
    if (name === 'list-github-repos') return { repos: [] }
    if (name === 'inspect-repo') return { isGitRepo: true, currentBranch: 'main' }
    if (name === 'project-tree') return { entries: [] }
    if (name === 'project-commit-diff') return { sha: input.sha, summary: '旧分支提交差异', diffs: [] }
    if (name === 'project-branches') return { branches: ['main', 'alpha', 'beta'].map(name => ({ name, current: name === 'main' })) }
    if (name === 'project-commits') {
      const subject = 'subject-' + (input.branch || (input.projectId === blue.id ? 'blue' : 'main'))
      const sha = input.branch === 'beta' ? 'def5678' : 'abc1234'
      return { commits: [{ subject, sha, shortSha: sha, timestamp: 1750000000000 }] }
    }
    return dispatchRpc(name, input, ...rest)
  }
  const web = createStandaloneServer({ core, log: {} })
  defer(() => web.close())
  const { port } = await web.listen(0)
  const base = `http://127.0.0.1:${port}`
  const browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
  defer(() => stop(browser.proc))
  defer(killOnAbort(signal, () => [browser.proc]))
  const page = await openPage(browser.debugPort)
  defer(() => page.close())
  const { send, evaluate: run } = page
  await send('Page.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageHooks})(${createDeferredGate})` })
  const wait = expr => waitFor(() => run(`Boolean(${expr})`), 15_000, expr)
  let visit = 0
  const scenario = (name, body, todoId = '') => t.test(name, async () => {
    const url = `${base}/?theme=light&welcome=0&topic=${topic.id}&todo=${todoId}&visit=${++visit}`
    await send('Page.navigate', { url })
    await wait(`location.href === ${q(url)} && window.stream?.readyState === EventSource.OPEN && at('todo-card-${deep}') && one('[data-ic-ready=true]')`)
    try {
      await body()
      assert.deepEqual(await run('errors'), [])
    } catch (err) {
      t.diagnostic(await run('JSON.stringify({calls, errors, text:document.body.innerText.slice(-380)})').catch(() => name))
      throw err
    } finally {
      await run('Object.values(gates).forEach(g => g.gate.release())')
    }
  })
  const hold = async (name, match, trigger, key = 'old') => {
    await run(`hold(${q(key)}, ${q(name)}, ${q(match)}); ${trigger}`)
    await wait(`gates.${key}.gate.parkedCount === 1`)
  }
  const drain = async (remaining = 0) => {
    await waitUntil(() => run(`calls.filter(c => !c.done).length === ${remaining}`), { signal, label: 'response bodies consumed' })
    await settleFrames(run)
  }
  const release = async (key = 'old', remaining = 0, failure = '') => {
    await run(`gates.${key}.gate.release(${q(failure)})`)
    await drain(remaining)
  }
  const capture = async (name, selector, marks, maxHeight = 900) => {
    if (!out) return
    mkdirSync(out, { recursive: true })
    await waitCssSettled(run, selector)
    const clip = await run(`(() => {
      const box = one(${q(selector)}).getBoundingClientRect()
      for (const el of document.querySelectorAll(${q(marks)})) {
        const { left, top, width, height } = el.getBoundingClientRect()
        const mark = document.createElement('div')
        mark.className = 'capture-mark'
        mark.style.cssText = 'position:fixed;pointer-events:none;z-index:99999;border:2px solid ${phase === 'before' ? '#ca423b' : '#008763'};border-radius:6px'
        Object.assign(mark.style, { left: left-4+'px', top: top-3+'px', width: width+8+'px', height: height+6+'px' })
        document.body.append(mark)
      }
      return { x: box.left, y: box.top, width: box.width, height: Math.min(box.height, ${maxHeight}), scale: 1 }
    })()`)
    const { data } = await send('Page.captureScreenshot', { format: 'png', clip })
    writeFileSync(join(out, `k531-${name}-${phase}.png`), Buffer.from(data, 'base64'))
    await run("document.querySelectorAll('.capture-mark').forEach(el => el.remove())")
  }

  const openWhileHeld = async (id, viaDependency = false) => {
    await run(viaDependency ? `one('[data-dependency-id="${id}"]').click()` : `at('todo-card-${id}').click()`)
    await wait(`titleOfDrawer() === ${q(db.getTodo(id).title)} && at('drawer-note')`)
    await drain(1)
  }
  const close = async () => {
    await run("at('drawer-close').click()")
    await wait("!at('drawer-close')")
  }
  const closeA = async () => {
    await hold('todo-action', { todoId: a, action: 'close' }, "at('btn-close-todo').click()")
    assert.equal(db.getTodo(a).phase, 'closed')
  }
  const readCount = () => run("calls.filter(c => c.name === 'get-todo-detail').length")
  await scenario('A06 关闭 A 的回执到达时 B 的标题、备注与下一次操作仍属于 B', async () => {
    await wait("at('btn-close-todo')")
    await closeA()
    await close()
    await openWhileHeld(b)
    await run("put(at('drawer-note'), 'B-NOTE')")
    const enabled = await run("!at('btn-close-todo').disabled")
    const count = await readCount()
    await release()
    await capture('drawer', '.ic-drawer', '.ic-drawer .ic-modal-title, [data-testid=drawer-note]', 510)
    assert.deepEqual(await run("[titleOfDrawer(), at('drawer-note').value, at('btn-close-todo')?.disabled, !!reopen()]"),
      ['临时草稿', 'B-NOTE', false, false])
    assert.equal(enabled, true, '切到 B 时就应允许操作')
    await wait(`one('[data-testid=lane-done] [data-testid=todo-card-${a}]')`)
    assert.equal(await readCount(), count, 'A 的旧闭包不得重新读取详情')
    await run("at('btn-close-todo').click()")
    await wait('reopen() && !reopen().disabled')
    assert.deepEqual(await run("calls.filter(c => c.name === 'todo-action').at(-1).input"), { todoId: b, action: 'close' })
    assert.equal(db.getTodo(b).phase, 'closed')
  }, a)

  for (const viaB of [true, false]) {
    if (db.getTodo(a).phase === 'closed') await rpc(base, 'todo-action', { todoId: a, action: 'reopen' })
    db.updateTodo(b, { dependsOn: viaB ? [a] : [] })
    await scenario(`A06 ${viaB ? 'A → B → A' : '关闭再打开 A'} 后上一轮不能结束当前忙态`, async () => {
      await wait("at('btn-close-todo')")
      await closeA()
      if (viaB) await openWhileHeld(b, true)
      else await close()
      await openWhileHeld(a, viaB)
      await wait('reopen()')
      assert.equal(await run('reopen().disabled'), false, '不继承前一次打开的忙态')
      await hold('todo-action', { todoId: a, action: 'reopen' }, 'reopen().click()', 'current')
      await run("put(at('drawer-note'), '新一轮备注')")
      const count = await readCount()
      await release('old', 1)
      assert.deepEqual(await run("[titleOfDrawer(), at('drawer-note').value, reopen()?.disabled]"),
        ['绘制等高线', '新一轮备注', true])
      assert.equal(await readCount(), count)
      await release('current')
      await wait("at('btn-close-todo') && !at('btn-close-todo').disabled")
      assert.equal(await run("at('drawer-note').value"), '新一轮备注')
    }, a)
  }

  await scenario('A06 刷新收到其他卡的详情时不替换当前标题和操作', async () => {
    await wait("at('drawer-note')")
    await hold('get-todo-detail', { todoId: deep }, "one('.ic-drawer [aria-label=刷新详情]').click()")
    const { todo } = await dispatchRpc('get-todo-detail', { todoId: b })
    await run(`gates.old.other = ${q(todo)}; void 0`)
    await release()
    assert.deepEqual(await run("[titleOfDrawer(), !!at('btn-close-todo')]"), ['核对坐标系', true])
  }, deep)

  const sync = async todoId => {
    const before = await run('syncCount()')
    web.broadcast({ type: 'core.todo.model.applied', data: { todoId, timestamp: Date.now() } })
    await wait(`syncCount() > ${before}`)
  }
  await scenario('A07 深链卡片只收到无关帧，两次同步内收起过期操作，保留页签与输入', async () => {
    await wait("at('btn-close-todo') && at('drawer-note')")
    await run("put(at('drawer-note'), '未发出的备注'); at('drawer-tab-run').click()")
    await wait("one('[data-drawer-tab=run]')")
    const count = await readCount()
    for (const action of ['close', 'reopen', 'close']) {
      await rpc(base, 'todo-action', { todoId: deep, action })
      assert.equal(db.getTodo(deep).phase, action === 'close' ? 'closed' : 'todo')
    }
    await sync(a)
    await wait(`one('[data-testid=lane-done] [data-testid=todo-card-${deep}]')?.innerText.includes('已关闭')`)
    await sync(b)
    await drain()
    await capture('phase', '.ic-drawer', '.ic-drawer .ic-badge:nth-child(2), .ic-drawer .ic-subtabs > .ic-row', 405)
    assert.deepEqual(await run(`[!!one('[data-drawer-tab=run]'), !!reopen(), !!at('btn-close-todo'),
      one('.ic-drawer').innerText.includes('启动构建'), one('.ic-drawer .ic-modal-head').innerText.includes('已关闭')]`),
      [true, true, false, false, true])
    assert.equal(await readCount(), count + 1, '只刷新一次变更的卡')
    await run("one('.ic-drawer .ic-tab-btn').click()")
    await wait("at('drawer-note')")
    assert.equal(await run("at('drawer-note').value"), '未发出的备注')
    await hold('get-todo-detail', { todoId: deep }, "one('.ic-drawer [aria-label=刷新详情]').click()")
    db.updateTodo(deep, { title: '核对新坐标系' })
    await sync(a)
    await wait("titleOfDrawer() === '核对新坐标系'")
    await release()
    assert.deepEqual(await run("[titleOfDrawer(), at('drawer-note').value]"), ['核对新坐标系', '未发出的备注'])
  }, deep)

  const sch = core.orchestrator.saveSchedule({ target: 'topic', topicId: topic.id, frequency: 'daily', hour: 10, minute: 0, enabled: true })
  const holdRefresh = async () => {
    await run("one('.ic-sb-foot [aria-label=定时调度]').click()")
    await wait(`at('schedule-row-${sch.id}')`)
    await run(`window.toggle = () => at('schedule-row-${sch.id}').querySelector('input[type=checkbox]')`)
    await hold('list-schedules', {}, "at('btn-new-schedule').previousElementSibling.click()")
  }
  await scenario('A11 写后重读完成再放行旧列表，停用状态与数据库一致', async () => {
    await holdRefresh()
    assert.equal(await run('toggle().checked'), true)
    await run('toggle().click()')
    await wait("!toggle().checked && calls.filter(c => c.name === 'list-schedules' && c.done).length >= 2")
    await release()
    await capture('schedule', '.ic-sched-list', '.ic-sched-list .ic-switch')
    assert.deepEqual([await run('toggle().checked'), db.listSchedules({}).find(row => row.id === sch.id).enabled], [false, false])
  })

  await scenario('A11 旧列表失败不报错也不结束新读取的加载态', async () => {
    await holdRefresh()
    await hold('list-schedules', {}, 'toggle().click()', 'current')
    await release('old', 1, '过期列表错误')
    assert.deepEqual(await run("[!!at('schedules-load-failed'), at('btn-new-schedule').previousElementSibling.disabled]"), [false, true])
    await release('current')
    await wait("toggle().checked && !at('btn-new-schedule').previousElementSibling.disabled")
  })

  const repo = "[...document.querySelectorAll('.ic-tab-btn')].find(el => el.innerText.includes('仓库')).click()"
  const openHistory = async () => {
    await run(repo)
    await wait("one('.ic-repo-tree')")
    await run('historyTab().click()')
    await wait('branch()?.options.length === 3')
  }
  await scenario('A12 切换分支后，上一分支的提交差异不得出现在当前列表旁', async () => {
    await openHistory()
    await hold('project-commit-diff', { sha: 'abc1234' }, "one('.ic-repo-tree button').click()")
    await run("put(branch(), 'beta')")
    await wait("one('.ic-repo-tree').innerText.includes('subject-beta')")
    await release()
    assert.equal(await run("one('.ic-repo-viewer').innerText.includes('旧分支提交差异')"), false)
  })
  await scenario('A12 手动刷新仓库后切换分支，旧批量读取不得重置选中项', async () => {
    await openHistory()
    await hold('project-commits', { projectId: stars.id }, "branch().nextElementSibling.click()")
    await run("put(branch(), 'beta')")
    await wait("one('.ic-repo-tree').innerText.includes('subject-beta')")
    await release()
    assert.deepEqual(await run("[branch().value, branch().nextElementSibling.disabled, one('.ic-repo-tree').innerText.includes('subject-beta')]"),
      ['beta', false, true])
  })
  for (const switchProject of [false, true]) {
    for (const failure of ['', '过期仓库错误']) {
      await scenario(`A12 ${switchProject ? '切换项目' : '切换分支'}忽略迟到${failure ? '错误' : '提交'}`, async () => {
        if (switchProject) {
          await hold('project-commits', { projectId: stars.id }, repo)
          await run("project('蓝海').click()")
          await wait("one('.ic-repo-tree') && project('蓝海').classList.contains('active')")
          await run('historyTab().click()')
        } else {
          await openHistory()
          await hold('project-commits', { branch: 'alpha' }, "put(branch(), 'alpha')")
          await run("put(branch(), 'beta')")
        }
        const expected = switchProject ? 'blue' : 'beta'
        await wait(`one('.ic-repo-tree')?.innerText.includes('subject-${expected}')`)
        await release('old', 0, failure)
        if (!failure && !switchProject) await capture('branch', 'div:has(> .ic-repo-layout)', '.ic-subtabs select, .ic-repo-tree button', 245)
        assert.deepEqual(await run(`[project('${switchProject ? '蓝海' : '星图'}').classList.contains('active'),
          branch().value, one('.ic-repo-tree button > div:last-child').innerText,
          document.body.innerText.includes('过期仓库错误')]`), [true, switchProject ? 'main' : 'beta', 'subject-' + expected, false])
      })
    }
  }

  for (const reopen of [false, true]) {
    await scenario(`A13 ${reopen ? '关闭重开' : '同窗跳转'}只回填最后有效路径`, async () => {
      await run("at('sidebar-new-btn').click()")
      await wait("at('new-menu-project')")
      await run("at('new-menu-project').click()")
      await wait("at('source-local')")
      await run("at('source-local').click()")
      await wait("at('project-path-input')")
      const browse = async () => {
        await run("at('project-path-input').nextElementSibling.click()")
        await wait("picker()?.innerText.includes('alpha') && !useFolder().disabled")
      }
      await browse()
      await hold('list', { path: '/alpha' }, "quick('alpha').click()")
      const blocked = await run('useFolder().disabled')
      if (reopen) {
        await run("picker().querySelector('.ic-modal-head button').click()")
        await wait('!picker()')
        await browse()
      }
      await run("quick('beta').click()")
      await wait("picker().querySelector('input').value === '/beta' && !useFolder().disabled")
      await release()
      if (!reopen) await capture('directory', '[data-testid=directory-picker-modal]', '[data-testid=directory-picker-modal] :is(input, .ic-modal-foot .ic-hint)')
      const shown = await run("picker().querySelector('input').value")
      await run("put(picker().querySelector('input'), '/未跳转')")
      const editing = await run('useFolder().disabled')
      await run(`put(picker().querySelector('input'), ${q(shown)})`)
      await wait('!useFolder().disabled')
      await run('useFolder().click()')
      await wait('!picker()')
      assert.deepEqual([blocked, editing, shown, await run("at('project-path-input').value")], [true, true, '/beta', '/beta'])
    })
  }
})
