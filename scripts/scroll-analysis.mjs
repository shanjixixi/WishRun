// #475 The arithmetic of .agents/tools/scroll-bench, without a browser: from one traced gesture to its numbers.

const pct = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0)
export const r1 = n => Math.round(n * 10) / 10
const r2 = n => Math.round(n * 100) / 100

/** What the names of the late frames say, in ms: a frame counts when it took longer than this, not as long. */
export const LATE = { over16: 16.7, over33: 33, over50: 50 }
const share = (n, of) => r2(n / Math.max(1, of) * 100)

/** Frame times in ms → percentiles and late frames. Late frames are whole frames; a percentage is only ever made from them. */
export function frameStats(gaps) {
  const sorted = [...gaps].sort((a, b) => a - b)
  const late = Object.fromEntries(Object.entries(LATE).map(([key, ms]) => [key, gaps.filter(gap => gap > ms).length]))
  return {
    frames: gaps.length, frameP50: r1(pct(sorted, 0.5)), frameP95: r1(pct(sorted, 0.95)), frameP99: r1(pct(sorted, 0.99)), frameMax: r1(sorted.at(-1) || 0),
    ...late, over16Pct: share(late.over16, gaps.length), over33Pct: share(late.over33, gaps.length),
  }
}

/** Several rounds as one line: frames are added up, the worst round counts for what must never happen, else the median. */
export function summarise(rounds) {
  const summary = {}
  for (const key of Object.keys(rounds[0]).filter(key => typeof rounds[0][key] === 'number')) {
    const all = rounds.map(round => round[key]).sort((a, b) => a - b)
    summary[key] = ['frames', 'blankFrames', ...Object.keys(LATE)].includes(key) ? all.reduce((n, x) => n + x, 0)
      : ['frameMax', 'mainMaxGap', 'reversals', 'rasterBurst'].includes(key) ? all.at(-1) : all[Math.floor(all.length / 2)]
  }
  return { ...summary, over16Pct: share(summary.over16, summary.frames), over33Pct: share(summary.over33, summary.frames) }
}

/** Everything on one gesture. Frame times are the gaps between frames the compositor showed while the box moved. */
export function analyse(events, d, dir) {
  const mark = name => events.find(e => e.name === name && /user_timing/.test(e.cat))
  const from = mark('probe-start').ts, to = mark('probe-stop').ts, pid = mark('probe-start').pid
  const toTrace = t => from + (t - d.at) * 1000
  // What the app did before the finger came down is not part of the gesture.
  const held = d.touchStart || d.at
  const moving = d.frames.filter(([t, top], i, all) => i && t >= held - 1 && top !== all[i - 1][1]).map(([t]) => t)
  const start = moving.length ? toTrace(moving[0]) - 17_000 : from
  const end = moving.length ? toTrace(moving.at(-1)) + 17_000 : to
  const mine = events.filter(e => e.pid === pid && e.ts >= start && e.ts <= end)
  const sum = names => mine.filter(e => e.ph === 'X' && names.includes(e.name)).reduce((n, e) => n + (e.dur || 0), 0) / 1000
  // One reporter per frame of the page's compositor; the end of its async slice is when it was presented or given up.
  const open = new Map()
  const shown = []
  let dropped = 0
  let reported = 0
  let blank = 0
  for (const e of events) {
    if (e.name !== 'PipelineReporter' || e.pid !== pid) continue
    const key = `${e.id2?.local || e.id}`
    if (e.ph === 'b') { open.set(key, e); continue }
    if (e.ph !== 'e') continue
    const b = open.get(key)
    open.delete(key)
    const info = b?.args?.chrome_frame_reporter || b?.args?.frame_reporter || {}
    if (!b || e.ts < start || e.ts > end) continue
    const state = info.state || e.args?.chrome_frame_reporter?.state || ''
    if (/PRESENTED/.test(state)) { shown.push(e.ts); reported += 1; if (info.checkerboarded_needs_raster || info.checkerboarded_needs_record || info.has_missing_content) blank += 1 }
    else if (/DROPPED/.test(state) && info.affects_smoothness !== false) { dropped += 1; reported += 1 }
  }
  const draws = mine.filter(e => e.name === 'DrawFrame').map(e => e.ts)
  const stamps = [...new Set((shown.length > 10 ? shown : draws).sort((a, b) => a - b))].filter((t, i, all) => !i || t - all[i - 1] > 1000)
  // Only frames shown while the box was moving count. Between two swipes nothing has to be drawn.
  const runs = []
  for (const t of moving.map(toTrace)) { if (runs.length && t - runs.at(-1)[1] < 120_000) runs.at(-1)[1] = t; else runs.push([t - 17_000, t]) }
  const pairs = stamps.slice(1).map((t, i) => [stamps[i], t]).filter(([a, b]) => runs.some(([from, to]) => a >= from && b <= to + 9_000))
  const gaps = pairs.map(([a, b]) => (b - a) / 1000)
  const movingMs = runs.reduce((n, [a, b]) => n + (b - a), 0) / 1000
  const mainGaps = d.frames.map(([t], i, all) => (i ? t - all[i - 1][0] : 0)).filter((_, i) => toTrace(d.frames[i][0]) >= start && toTrace(d.frames[i][0]) <= end)
  // The switches of data-offscreen, and the spikes that come right behind one.
  const flips = d.offscreen.map(toTrace)
  const spikes = pairs.filter(([a, b]) => b - a > 25_000 && flips.some(f => b >= f && b - f < 60_000)).length
  // After the finger has left: distance and time until the box stands still, and any step against the finger's direction (`dir`).
  const released = d.touchEnd ? d.frames.filter(([t]) => t >= d.touchEnd) : []
  const steps = d.frames.slice(1).map(([t, top], i) => [t, top - d.frames[i][1]])
  const lastMove = steps.filter(([t, by]) => by && t >= d.touchEnd).at(-1)?.[0] || d.touchEnd
  // Only while the box moves, not while it stands still between two swipes.
  const inMove = t => runs.some(([a, b]) => toTrace(t) >= a && toTrace(t) <= b + 17_000)
  // A scene with a feed: the same stretch of time from the finger's landing in every tree, whether the box moves or not.
  const inFeed = d.feed && (t => t >= held && t < held + d.feed.window)
  const feed = d.feed && {
    windowMs: d.feed.window, windowFed: d.feed.at.filter(at => inFeed(at - d.origin)).length, windowWrites: d.scrollWrites.filter(([t]) => inFeed(t)).length,
    windowReversals: steps.filter(([t, by]) => inFeed(t) && Math.sign(by) === -dir && Math.abs(by) > 0.5).length,
  }
  const ghostMs = d.ghosts.reduce((n, t, i) => n + d.frames.reduce((ms, [at], k) => ms + (k && at > t && at < (d.ghostGone[i] ?? Infinity) && at >= held && d.frames[k][1] !== d.frames[k - 1][1] ? at - d.frames[k - 1][0] : 0), 0), 0)
  // What one shown frame costs the display compositor (all layers of all processes are put together there).
  const draw = events.filter(e => e.name === 'Display::DrawAndSwap' && e.ph === 'X' && e.ts >= start && e.ts <= end).map(e => e.dur / 1000).sort((a, b) => a - b)
  const busy = events.filter(e => e.name === 'ThreadControllerImpl::RunTask' && e.pid === pid && e.tid === mark('probe-start').tid && e.ts >= start && e.ts <= end).reduce((n, e) => n + (e.dur || 0), 0) / 1000
  const raster = events.filter(e => e.name === 'RasterTask' && e.ph === 'X' && e.pid === pid && e.ts >= start && e.ts <= end)
  // The busiest 100 ms of raster work: what a phone has to get done while text scrolls in.
  const work = raster.map(e => [e.ts, (e.dur || 0) / 1000]).sort((a, b) => a[0] - b[0])
  let burst = 0
  for (let i = 0, j = 0, sum = 0; i < work.length; i += 1) { sum += work[i][1]; while (work[i][0] - work[j][0] > 100_000) sum -= work[j++][1]; burst = Math.max(burst, sum) }
  return {
    seconds: r1(movingMs / 1000), fps: r1(gaps.length / (movingMs / 1000)), ...frameStats(gaps),
    blankFrames: blank, droppedPct: r1(dropped / Math.max(1, reported) * 100), mainMaxGap: r1(Math.max(0, ...mainGaps)),
    longTasks: d.long.filter(([t]) => inMove(t)).length, longTaskMs: r1(d.long.filter(([t]) => inMove(t)).reduce((n, [, ms]) => n + ms, 0)),
    styleMs: r1(sum(['UpdateLayoutTree'])), layoutMs: r1(sum(['Layout'])), paintMs: r1(sum(['Paint', 'PrePaint'])), layerizeMs: r1(sum(['Layerize', 'Commit'])),
    rasterBurst: r1(burst), rasterTasks: raster.length, rasterMs: r1(raster.reduce((n, e) => n + (e.dur || 0), 0) / 1000),
    drawP50: r2(pct(draw, 0.5)), drawP95: r2(pct(draw, 0.95)), mainMsPerFrame: r2(busy / Math.max(1, gaps.length)),
    styleWrites: d.styleWrites, scrollWrites: d.scrollWrites.filter(([t]) => inMove(t)).length, scrollEvents: d.scrollEvents, viewportEvents: d.viewportEvents,
    offscreenFlips: d.offscreen.filter(inMove).length, fxNodes: d.fx.filter(inMove).length, ghosts: d.ghosts.length, ghostScrollMs: r1(ghostMs), spikesAfterFlip: spikes,
    glidePx: r1(released.length ? Math.abs(released.at(-1)[1] - released[0][1]) : 0), glideMs: r1(Math.max(0, lastMove - d.touchEnd)),
    reversals: steps.filter(([t, by]) => t > held && by && Math.sign(by) === -dir && Math.abs(by) > 0.5).length,
    ...feed,
    // A toast can lie under the finger: the box scrolls, but the touch is not one on the list.
    outsideTouches: d.outside.length, outsideOn: d.outside.join(' | '),
    from: r1(d.frames[0]?.[1] ?? 0), to: r1(d.scrollTop), max: d.max,
    // Every frame time in µs, as traced: whoever doubts a percentage can count again.
    gapsUs: pairs.map(([a, b]) => b - a),
    curve: released.filter(([t]) => t - d.touchEnd <= 1300).map(([t, top]) => [r1(t - d.touchEnd), r1(top)]),
    flipTimes: d.offscreen.map(t => r1(t - held)), runTimes: runs.map(([a, b]) => [r1((a - toTrace(held)) / 1000), r1((b - toTrace(held)) / 1000)]),
    // Where the late frames were: ms after the finger came down, how long, and px the box moved during it.
    late: pairs.filter(([a, b]) => b - a > 25_000).map(([a, b]) => { const at = t => d.frames.findLast(([f]) => toTrace(f) <= t)?.[1] ?? 0; return [r1((a - toTrace(held)) / 1000), r1((b - a) / 1000), r1(at(b) - at(a))] }),
    writes: d.scrollWrites.filter(([t]) => inMove(t)).slice(0, 40).map(([t, how, v, was]) => [r1(t - held), how, v === undefined ? null : r1(v), r1(was)]),
  }
}
