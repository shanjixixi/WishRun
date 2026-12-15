// #84 clip judge: evaluated inside the rendered page (Node CDP test + evidence/k84/render-probe.py).
// This file is one function expression on purpose (no module syntax) so both callers can send its
// text to the browser unchanged.
//
// Why: `document.scrollWidth === clientWidth` stays true when a descendant is cut off by an ancestor
// with overflow-x hidden/clip/auto/scroll, so it cannot prove "nothing overflows". This judge walks
// every ancestor of each item and reports every non-visible-overflow ancestor whose box the item
// sticks out of (at the current scroll position = what the user sees without interacting).
(function clipJudge(rootSelector, itemSelector) {
  const root = document.querySelector(rootSelector)
  if (!root) return { found: false }
  const round = n => Math.round(n * 10) / 10
  const label = e => String(e.className || e.tagName).trim().split(/\s+/)[0].slice(0, 48)
  const main = document.querySelector('.ic-main')
  const mainRect = main ? main.getBoundingClientRect() : null
  const ancestorChain = []
  for (let p = root; p; p = p.parentElement) {
    const b = p.getBoundingClientRect()
    ancestorChain.push({ el: label(p), overflowX: getComputedStyle(p).overflowX, left: round(b.left), right: round(b.right) })
  }
  const items = []
  for (const e of root.querySelectorAll(itemSelector)) {
    const r = e.getBoundingClientRect()
    if (r.width < 1 || r.height < 1) continue
    const clippedBy = []
    for (let p = e.parentElement; p; p = p.parentElement) {
      const pcs = getComputedStyle(p)
      const ox = pcs.overflowX
      // display: contents generates no box, so its overflow value clips nothing.
      if (ox === 'visible' || pcs.display === 'contents') continue
      const pr = p.getBoundingClientRect()
      if (r.right > pr.right + 0.5 || r.left < pr.left - 0.5) {
        clippedBy.push({ el: label(p), overflowX: ox, left: round(pr.left), right: round(pr.right), silent: ox === 'hidden' || ox === 'clip' })
      }
    }
    // Clickable: the centre of the item's box must hit the item itself.
    const cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2
    const t = cx >= 0 && cx < window.innerWidth ? document.elementFromPoint(cx, cy) : null
    items.push({
      el: label(e),
      testid: e.getAttribute('data-testid') || '',
      text: e.textContent.replace(/\s+/g, ' ').trim().slice(0, 32),
      left: round(r.left), right: round(r.right), top: round(r.top), width: round(r.width), height: round(r.height),
      clipped: clippedBy.length > 0,
      silentlyClipped: clippedBy.some(c => c.silent),
      pastMainRight: mainRect ? r.right > mainRect.right + 0.5 : null,
      clickable: Boolean(t && (t === e || e.contains(t))),
      clippedBy,
    })
  }
  const de = document.documentElement
  return {
    found: true,
    viewport: window.innerWidth,
    mainRight: mainRect ? round(mainRect.right) : null,
    // The old (insufficient) criterion, kept for the record.
    docScrollWidth: de.scrollWidth,
    docClientWidth: de.clientWidth,
    clippedCount: items.filter(i => i.clipped).length,
    silentlyClippedCount: items.filter(i => i.silentlyClipped).length,
    items,
    ancestorChain,
  }
})
