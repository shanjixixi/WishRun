// #59 bench preload (node --import): samples the kernel process from the inside once per second and writes
// { rssMb, heapUsedMb, cpuMs, handles, resources, eld, eldWindow } to $K59_PROBE_FILE. Loaded only by
// scripts/bench-scale.mjs http; a kernel started without --import never sees this file.
import { writeFileSync } from 'node:fs'
import { monitorEventLoopDelay } from 'node:perf_hooks'

const file = process.env.K59_PROBE_FILE
// Live interval count: setInterval minus clearInterval (ref'd and unref'd alike), so a leaked heartbeat / poll
// timer shows up even though getActiveResourcesInfo() omits unref'd timers.
let liveIntervals = 0
if (file) {
  const live = new Set()
  const origSet = globalThis.setInterval
  const origClear = globalThis.clearInterval
  globalThis.setInterval = function (...args) { const t = origSet.apply(this, args); live.add(t); liveIntervals = live.size; return t }
  globalThis.clearInterval = function (t) { live.delete(t); liveIntervals = live.size; return origClear.call(this, t) }
}
if (file) {
  const total = monitorEventLoopDelay({ resolution: 10 })
  const win = monitorEventLoopDelay({ resolution: 10 })
  total.enable()
  win.enable()
  const ms = n => +(n / 1e6).toFixed(1)
  const tick = () => {
    const mem = process.memoryUsage()
    const cpu = process.cpuUsage()
    const resources = {}
    for (const r of process.getActiveResourcesInfo()) resources[r] = (resources[r] || 0) + 1
    const snap = {
      at: Date.now(),
      rssMb: +(mem.rss / 1048576).toFixed(1),
      heapUsedMb: +(mem.heapUsed / 1048576).toFixed(1),
      cpuMs: { user: Math.round(cpu.user / 1000), system: Math.round(cpu.system / 1000) },
      handles: Object.values(resources).reduce((a, b) => a + b, 0),
      liveIntervals: liveIntervals - 1, // minus this probe's own sampler
      resources,
      eld: { p50Ms: ms(total.percentile(50)), p99Ms: ms(total.percentile(99)), maxMs: ms(total.max) },
      eldWindow: { p50Ms: ms(win.percentile(50)), p99Ms: ms(win.percentile(99)), maxMs: ms(win.max) },
    }
    win.reset()
    try { writeFileSync(file, JSON.stringify(snap)) } catch {}
  }
  setInterval(tick, 1000).unref()
}
