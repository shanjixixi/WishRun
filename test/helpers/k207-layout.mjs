// What the knowledge header may do between two samples of window.__k207Measure(). Pure, so its 0.01px counterexample
// runs on the unit track (test/k207-layout-audit.test.mjs) and the browser test only supplies the samples.

export function rectDiff(a, b) {
  if (!a || !b) return { missing: true }
  return Object.fromEntries(['left', 'right', 'top', 'bottom', 'width', 'height']
    .map(side => [side, Math.round((b[side] - a[side]) * 100) / 100]))
}

const maxAbsDelta = diff => (diff.missing ? Infinity : Math.max(...Object.values(diff).map(v => Math.abs(v))))

/** Only the sides that moved: a report shows the first 120 characters of a failure or so. */
const moved = diff => JSON.stringify(Object.fromEntries(Object.entries(diff).filter(([, delta]) => delta !== 0)))

/** The runner prints a failure as one short line at the end of a run (#391), so the count and the first culprit lead. */
export const failureMessage = failures => `failures=${failures.length}: ${failures.join(' || ')}`

const FIXED = {
  'tab "memories"': sample => sample.tabs.memories,
  'tab "documents"': sample => sample.tabs.documents,
  'tab "artifacts"': sample => sample.tabs.artifacts,
  'refresh button': sample => sample.actions.refresh,
}

/**
 * The parts of the header that are not where they were in `base`, to the last 0.01px. Another font explains a width. The
 * same font points at the layout around the part. `now.first` tells a restyle (frame 1) from data that came in later.
 */
export function drifts(tag, base, now) {
  return Object.entries(FIXED).flatMap(([part, of]) => {
    const from = of(base)
    const to = of(now)
    const diff = rectDiff(from.rect, to.rect)
    if (maxAbsDelta(diff) === 0) return []
    const font = from.font === to.font ? from.font : `${from.font} → ${to.font}`
    const first = now.first?.[part]
    return [`${tag}: ${part} shifted vs baseline: delta=${moved(diff)} font=${font}`
      + (first ? ` first=frame ${first.frame}, ${first.ms}ms` : '')
      + ` (base=${JSON.stringify(from.rect)} now=${JSON.stringify(to.rect)})`]
  })
}

export function auditScenario(name, samples) {
  const failures = []
  const byTab = Object.fromEntries(samples.map(s => [s.activeTab, s]))
  const base = byTab.memories
  if (!base) return [`${name}: missing memories baseline sample`]

  for (const s of samples) {
    const tag = `${name} [${s.tag || s.activeTab}]`
    if (s.docOverflowX > 0) failures.push(`${tag}: document horizontal overflow ${s.docOverflowX}px`)
    if (s.scrollOverflowX > 0) failures.push(`${tag}: page-scroll horizontal overflow ${s.scrollOverflowX}px`)
    if (s.tabGroupOverflowX > 0) failures.push(`${tag}: tab-group horizontal overflow ${s.tabGroupOverflowX}px`)
    if (s.overlapPairs.length > 0) failures.push(`${tag}: overlapping header buttons ${JSON.stringify(s.overlapPairs)}`)
    if (s.clippedButtons.length > 0) failures.push(`${tag}: clipped header buttons ${JSON.stringify(s.clippedButtons)}`)
    if (s.occludedButtons.length > 0) failures.push(`${tag}: occluded header buttons ${JSON.stringify(s.occludedButtons)}`)

    // Relative order & same single horizontal line for the 3 primary tabs
    const m = s.tabs.memories.rect
    const d = s.tabs.documents.rect
    const a = s.tabs.artifacts.rect
    if (!m || !d || !a) {
      failures.push(`${tag}: missing primary tab rect`)
      continue
    }
    if (!(m.left < d.left && d.left < a.left && m.right <= d.left + 0.5 && d.right <= a.left + 0.5)) {
      failures.push(`${tag}: primary tabs order/adjacency broken (${JSON.stringify({ m, d, a })})`)
    }
    if (Math.abs(m.top - d.top) > 0 || Math.abs(d.top - a.top) > 0) {
      failures.push(`${tag}: primary tabs wrapped to different rows (tops=${m.top},${d.top},${a.top})`)
    }

    // Strict 0px stability of the 3 primary tabs and the refresh button vs baseline
    failures.push(...drifts(tag, base, s))
    if (!s.actions.refresh.visible) failures.push(`${tag}: refresh button is not visible`)

    // Touch targets stay >= 40px on mobile/tablet breakpoints (<= 860px)
    if (s.vw <= 860) {
      for (const key of ['memories', 'documents', 'artifacts']) {
        if (s.tabs[key].rect.height < 40) {
          failures.push(`${tag}: mobile tab "${key}" height ${s.tabs[key].rect.height} < 40px`)
        }
      }
      if (s.actions.refresh.rect.height < 40 || s.actions.refresh.rect.width < 40) {
        failures.push(`${tag}: mobile refresh touch box ${s.actions.refresh.rect.width}x${s.actions.refresh.rect.height} < 40px`)
      }
      if (s.actions.primary.visible && s.actions.primary.rect.height < 40) {
        failures.push(`${tag}: mobile primary CTA height ${s.actions.primary.rect.height} < 40px`)
      }
    }
  }

  // Primary CTA slot consistency between memories ("新增记忆") and documents ("新建文档")
  const memPrim = byTab.memories?.actions?.primary
  const docPrim = byTab.documents?.actions?.primary
  if (!memPrim?.visible || !docPrim?.visible) {
    failures.push(`${name}: primary CTA missing on memories or documents tab`)
  } else {
    const pDiff = rectDiff(memPrim.rect, docPrim.rect)
    if (Math.abs(pDiff.top) > 0 || Math.abs(pDiff.bottom) > 0 || Math.abs(pDiff.right) > 0) {
      failures.push(`${name}: primary CTA ("新建文档" vs "新增记忆") slot shifted: delta=${moved(pDiff)} (mem=${JSON.stringify(memPrim.rect)} doc=${JSON.stringify(docPrim.rect)})`)
    }
    if (Math.abs(pDiff.left) > 0 || Math.abs(pDiff.width) > 0) {
      failures.push(`${name}: primary CTA box size/left drifted ("新建文档" vs "新增记忆"): delta=${moved(pDiff)} (mem=${JSON.stringify(memPrim.rect)} doc=${JSON.stringify(docPrim.rect)})`)
    }
  }

  // Artifacts tab hides primary CTA without moving tabs or refresh button
  if (byTab.artifacts?.actions?.primary?.visible) {
    failures.push(`${name}: artifacts tab should not display primary create CTA`)
  }

  return failures
}
