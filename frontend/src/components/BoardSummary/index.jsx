import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { rpc } from '../../lib/api.js'
import { DONE_WINDOW_MS } from '../../lib/board-view.js'
import { t } from '../../lib/i18n/index.js'
import { usePresence } from '../../lib/motion.js'
import { boardSummary } from './summary.js'

function ProgressCount({ progress, testId }) {
  return (
    <span className="ic-tab-count" data-testid={testId}>
      {progress.done}/{progress.total}
    </span>
  )
}

// Terminal pages are newest update first. Only read beyond the current page
// when it might still contain completions in the window. Leave the board page intact.
function usePagedCompletions({ state, projectId, todos, filtered, progress }, now) {
  const page = state?.page?.todos
  const cursor = !filtered && page?.hasMore && page.projectId === projectId ? page.nextCursor : ''
  const [extra, setExtra] = useState(null)
  const needsMore = cursor && !todos.some(td => (td.phase === 'done' || td.phase === 'closed') && td.updatedAt < now - DONE_WINDOW_MS)
  useEffect(() => {
    if (!needsMore) return
    let cancelled = false
    async function load() {
      let next = cursor
      const cutoff = Date.now() - DONE_WINDOW_MS
      const times = []
      while (next && !cancelled) {
        const result = await rpc('list-todos-page', { projectId, phase: 'done', cursor: next })
        for (const td of result.todos) times.push(td.laneEnteredAt)
        next = result.hasMore && result.todos.at(-1)?.updatedAt >= cutoff ? result.nextCursor : ''
      }
      if (!cancelled) setExtra({ cursor, projectId, times })
    }
    load().catch(() => {}) // Keep the lower bound visible while offline.
    return () => { cancelled = true }
  }, [cursor, needsMore, projectId, progress.done])
  if (!needsMore) return 0
  if (extra?.cursor !== cursor || extra.projectId !== projectId) return null
  return extra.times.filter(time => time >= now - DONE_WINDOW_MS && time <= now).length
}

function Summary({ model, inlineCount }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60000)
    return () => clearInterval(timer)
  }, [])
  const asOf = Math.max(now, model.state?.updatedAt || 0)
  const summary = boardSummary(model, asOf)
  const extra = usePagedCompletions(model, asOf)
  const recent = extra === null
    ? t('board.summary.recentPartial', { count: summary.recent })
    : t('board.summary.recent', { count: summary.recent + extra })
  return (
    <>
      <div className="ic-summary-heading">
        <strong>{t('board.summary.title')}</strong>
        <span>{t('board.summary.total', { count: summary.total })}</span>
      </div>
      <div className="ic-summary-progress">
        <div role="progressbar" aria-label={t('board.summary.title')} aria-valuenow={summary.percent}>
          <div style={{ width: `${summary.percent}%` }} />
        </div>
        {!inlineCount && <ProgressCount progress={summary} testId="board-summary-progress" />}
      </div>
      {summary.lanes.map(({ col, count, percent }) => (
        <div className="ic-summary-row" key={col.id} data-summary-lane={col.id}>
          <span className="ic-summary-dot" aria-hidden="true" />
          <span>
            {col.id === 'review' ? t('board.summary.review') : col.title}
            {col.id === 'done' && <small>{recent}</small>}
          </span>
          <b>{count}</b>
          <span>{percent}%</span>
        </div>
      ))}
      <dl className="ic-summary-stats">
        <div><dt>{t('board.summary.waiting')}</dt><dd>{summary.waiting}</dd></div>
        <div><dt>{t('board.summary.running')}</dt><dd>{summary.running}</dd></div>
        <div><dt>{t('board.summary.errors')}</dt><dd>{summary.errors}</dd></div>
      </dl>
    </>
  )
}

// `short` leaves no room beside the tab's name, so the count moves into the popover, as it does for a mouse.
export default function BoardSummaryTab({ active, onSelect, children, title, tapMode, short, ...model }) {
  const inlineCount = tapMode && !short
  const [open, setOpen] = useState(false)
  const { mounted, closing, onAnimationEnd } = usePresence(open, 130, 'ic-pop-exit')
  const anchor = useRef(null)
  const panel = useRef(null)
  const id = useId()

  useLayoutEffect(() => {
    if (!open) return
    const button = anchor.current
    const card = panel.current
    const toolbar = button?.closest('.ic-subtabs')
    if (!button || !card || !toolbar) return
    const viewport = window.visualViewport
    const place = () => {
      const r = button.getBoundingClientRect()
      if (!r.width) return setOpen(false)
      const gap = 8
      // Stay on the board side of the split, even on a short, narrow desktop.
      const left = Math.max(viewport?.offsetLeft || 0, toolbar.getBoundingClientRect().left) + gap
      const top = (viewport?.offsetTop || 0) + gap
      const width = (viewport?.offsetLeft || 0) + (viewport?.width ?? window.innerWidth) - left - gap
      if (width <= 0) return setOpen(false)
      const bottom = top + (viewport?.height ?? window.innerHeight) - gap * 2
      card.style.maxWidth = `${width}px`
      const below = bottom - r.bottom - gap
      const above = r.top - top - gap
      const flip = below < card.scrollHeight && above > below
      card.style.maxHeight = `${Math.max(0, flip ? above : below)}px`
      card.style.left = `${Math.max(left, Math.min(r.left, left + width - card.offsetWidth))}px`
      card.style.top = `${flip ? r.top - gap - card.offsetHeight : r.bottom + gap}px`
    }
    const outside = e => {
      if (!button.contains(e.target) && !card.contains(e.target)) setOpen(false)
    }
    const escape = e => { if (e.key === 'Escape') setOpen(false) }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(button)
    observer.observe(toolbar)
    observer.observe(card)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    viewport?.addEventListener('resize', place)
    viewport?.addEventListener('scroll', place)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      viewport?.removeEventListener('resize', place)
      viewport?.removeEventListener('scroll', place)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open])

  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={`ic-tab-btn ${active ? 'active' : ''}`}
        data-testid="board-tab"
        title={open ? undefined : title}
        aria-label={inlineCount ? undefined : title}
        aria-expanded={open}
        aria-describedby={open ? id : undefined}
        onPointerEnter={e => { if (!tapMode && e.pointerType === 'mouse') setOpen(true) }}
        onPointerLeave={e => { if (!tapMode && e.pointerType === 'mouse') setOpen(false) }}
        onFocus={e => { if (e.currentTarget.matches(':focus-visible')) setOpen(true) }}
        onBlur={() => setOpen(false)}
        onClick={() => {
          onSelect()
          if (tapMode) setOpen(value => !value)
        }}
      >
        {children}
        {inlineCount && <ProgressCount progress={model.progress} testId="board-progress" />}
      </button>
      {mounted && createPortal(
        <div
          ref={panel}
          className={`ic-board-summary${closing ? ' is-closing' : ''}`}
          role="region"
          id={id}
          aria-label={t('board.summary.title')}
          data-testid="board-summary"
          data-presence={closing ? 'closing' : 'open'}
          inert={closing ? true : undefined}
          onAnimationEnd={onAnimationEnd}
        >
          <Summary model={model} inlineCount={inlineCount} />
        </div>,
        document.body,
      )}
    </>
  )
}
