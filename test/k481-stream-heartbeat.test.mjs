// @tier integration @area server
// #481 服务端心跳：声明了 hb=data 的连接，两条实时流都用不带事件名的 data 帧报「我是哪个内核进程、哪个前端构建」；没有声明的
// （升级前就打开着的页面）照旧只收注释帧。真 HTTP，周期由可控定时器推进。
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { mock, test } from 'node:test'
import { createOrchestrator } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { SSE_HEARTBEAT_MS, WB_HEARTBEAT_TYPE } from '../src/shared/stream-heartbeat.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const isBeat = frame => frame.type === WB_HEARTBEAT_TYPE

/** An SSE connection as it is on the wire: `raw`, and the parsed data frames. */
function listen(port, path) {
  const stream = { raw: '', frames: () => [...stream.raw.matchAll(/^data: (.*)\n\n/gm)].map(m => JSON.parse(m[1])) }
  stream.req = request({ hostname: '127.0.0.1', port, path }, res => {
    res.setEncoding('utf8')
    res.on('data', chunk => { stream.raw += chunk })
    res.on('error', () => {})
  })
  stream.req.on('error', () => {})
  stream.req.end()
  return stream
}

/** A kernel with both streams, whose periods pass when the test says so. */
function kernels(t) {
  const { root, defer } = tempDir(t, 'ic-k481-heartbeat-')
  mock.timers.enable({ apis: ['setInterval'] })
  defer(() => mock.timers.reset())
  const dist = join(root, 'dist')
  mkdirSync(dist)
  const publish = build => writeFileSync(join(dist, 'index.html'), `<html><head>${build && `<meta name="infinite-code:web-build" content="${build}" />`}</head></html>`)
  publish('aa11')
  const runtime = createSessionRuntime({ dataDir: root, log: {}, emitPluginEvent() {}, adapter: { onUpdate: () => () => {}, createSession: async s => s, prompt: async () => ({}), cancel: async () => {} } })
  const core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent() {} })
  defer(() => runtime.close())
  defer(() => core.dispose())
  const start = async () => {
    const server = createStandaloneServer({ core, runtime, webDistDir: dist, log: {} })
    const { port } = await server.listen(0)
    defer(() => server.close())
    return {
      async open(path, beats = 1) {
        const stream = listen(port, path)
        defer(() => stream.req.destroy())
        await waitUntil(() => stream.frames().filter(isBeat).length >= beats, { label: `heartbeat on ${path}` })
        return stream
      },
    }
  }
  return { runtime, start, publish, root }
}

test('#481 声明 hb=data 的连接：连上就有一帧，之后每个周期一帧；换进程换 instanceId，换前端构建换 webBuild；会话流先 resumed 后心跳', async t => {
  const { runtime, start, publish, root } = kernels(t)
  const first = await start()
  const wb = await first.open('/api/messages?hb=data')
  const [switches, beat] = wb.frames()
  assert.equal(switches.type, 'core.settings.updated', 'what changed before the connection still comes first')
  assert.deepEqual(Object.keys(beat).sort(), ['at', 'instanceId', 'type', 'webBuild'])
  assert.match(beat.instanceId, /^[0-9a-f-]{36}$/)
  assert.equal(beat.webBuild, 'aa11')
  assert.ok(Math.abs(Date.now() - beat.at) < 60_000)

  for (let n = 2; n <= 4; n += 1) {
    mock.timers.tick(SSE_HEARTBEAT_MS)
    await waitUntil(() => wb.frames().filter(isBeat).length === n, { label: `heartbeat ${n}` })
  }
  assert.equal(new Set(wb.frames().filter(isBeat).map(f => f.instanceId)).size, 1, 'one kernel, one name')
  assert.equal(wb.frames().length, 5, 'nothing else was sent')
  assert.doesNotMatch(wb.raw, /^event:/m, 'a named event would not reach onmessage')
  assert.doesNotMatch(wb.raw, /: ping/)

  // The session stream: `resumed` stays the first frame, the heartbeat names the same kernel.
  const session = runtime.createSession({ title: 's', agent: 'fake', cwd: root })
  const chat = await first.open(`/api/sessions/${session.id}/stream?hb=data`)
  assert.deepEqual(chat.frames().map(f => f.event ?? f.type), ['resumed', WB_HEARTBEAT_TYPE])
  assert.equal(chat.frames()[1].instanceId, beat.instanceId)
  mock.timers.tick(SSE_HEARTBEAT_MS)
  await waitUntil(() => chat.frames().filter(isBeat).length === 2, { label: 'session heartbeat' })
  assert.doesNotMatch(chat.raw, /^event:/m)

  // A frontend that is built under a running kernel, and one without a name.
  publish('bb22')
  assert.equal((await first.open('/api/messages?hb=data')).frames().find(isBeat).webBuild, 'bb22')
  publish('')
  assert.equal((await first.open('/api/messages?hb=data')).frames().find(isBeat).webBuild, '')

  const second = await start()
  assert.notEqual((await second.open('/api/messages?hb=data')).frames().find(isBeat).instanceId, beat.instanceId, 'another process says so')
})

test('#481 没有声明的连接（升级前的旧页面）：两条流都和以前一模一样，只有注释帧，不会被心跳触发任何刷新', async t => {
  const { runtime, start, root } = kernels(t)
  const kernel = await start()
  const session = runtime.createSession({ title: 's', agent: 'fake', cwd: root })
  for (const [path, first] of [['/api/messages', 'core.settings.updated'], [`/api/sessions/${session.id}/stream`, 'resumed']]) {
    for (const query of ['', '?hb=', '?hb=comment']) {
      const old = await kernel.open(path + query, 0)
      await waitUntil(() => old.frames().length === 1, { label: `the first frame of ${path}${query}` })
      for (let n = 1; n <= 3; n += 1) {
        mock.timers.tick(SSE_HEARTBEAT_MS)
        await waitUntil(() => old.raw.split(': ping\n\n').length - 1 === n, { label: `comment ${n} on ${path}${query}` })
      }
      assert.deepEqual(old.frames().map(f => f.event ?? f.type), [first], `${path}${query}: no data frame but the first`)
      old.req.destroy()
    }
    const both = await kernel.open(`${path}?after=7&hb=data`)
    assert.doesNotMatch(both.raw, /: ping/, 'next to another parameter')
    both.req.destroy()
  }
})
