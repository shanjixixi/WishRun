import { t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, TriangleAlert, Unlink, X } from 'lucide-react'
import { usePresence, useRetainedValue } from '../lib/motion.js'
import { formatTopicOwnershipBadge, ownershipMenuPosition, topicOwnershipOptions } from '../lib/topic-ownership.js'
import ProjectAvatar from './ProjectAvatar.jsx'

// Chat header pill: which project the active topic belongs to, and a menu to change it or keep the topic
// independent. The menu is portaled to <body> with fixed viewport coordinates (the view panel clips overflow) and
// reuses the sidebar's assignment popover styles; focus moves into it on open and back to the pill on Escape.
export default function TopicOwnershipPill({ topic, projects, onAssign }) {
  const [menu, setMenu] = useState(null) // { left, top, width, maxHeight } while open
  const presence = usePresence(Boolean(menu), 130, 'ic-pop-exit')
  const shown = useRetainedValue(menu)
  const pillRef = useRef(null)
  const menuRef = useRef(null)
  const badge = formatTopicOwnershipBadge(topic, projects)
  const options = shown ? topicOwnershipOptions(topic, projects) : []

  const place = useCallback(() => {
    const el = pillRef.current
    if (!el) return null
    const vw = window.innerWidth || document.documentElement.clientWidth || 0
    const vh = window.innerHeight || document.documentElement.clientHeight || 0
    return ownershipMenuPosition(el.getBoundingClientRect(), { width: vw, height: vh })
  }, [])

  const close = useCallback((restoreFocus = true) => {
    setMenu(null)
    if (restoreFocus) pillRef.current?.focus?.()
  }, [])

  // A different topic (switched, archived, deleted) closes the menu.
  useEffect(() => { setMenu(null) }, [topic?.id])

  useEffect(() => {
    if (!menu) return undefined
    const items = [...(menuRef.current?.querySelectorAll('[role="menuitemradio"]') || [])]
    ;(items.find(el => el.getAttribute('aria-checked') === 'true') || items[0])?.focus?.()
    const onDown = e => {
      if (menuRef.current?.contains(e.target) || pillRef.current?.contains(e.target)) return
      close(false)
    }
    const onMove = () => setMenu(prev => (prev ? place() || prev : prev))
    document.addEventListener('pointerdown', onDown, true)
    window.addEventListener('resize', onMove)
    window.addEventListener('scroll', onMove, true)
    window.visualViewport?.addEventListener('resize', onMove)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('resize', onMove)
      window.removeEventListener('scroll', onMove, true)
      window.visualViewport?.removeEventListener('resize', onMove)
    }
  }, [Boolean(menu), close, place])

  if (!topic || badge.kind === 'none') return null

  const onMenuKeyDown = e => {
    const items = [...(menuRef.current?.querySelectorAll('[role="menuitemradio"]') || [])]
    const at = items.indexOf(document.activeElement)
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close(true)
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? 1 : -1
      items[(at + step + items.length) % items.length]?.focus?.()
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault()
      items[e.key === 'Home' ? 0 : items.length - 1]?.focus?.()
    } else if (e.key === 'Tab') {
      // Close and let Tab move on from the pill: the menu sits at the end of <body>, so moving on from inside it
      // would jump to the start of the page.
      close(true)
    }
  }

  const choose = projectId => {
    const next = String(projectId || '')
    close(true)
    if (next !== String(topic.projectId || '')) onAssign?.(topic, next)
  }

  const compact = badge.compactLabel && badge.compactLabel !== badge.label
  return (
    <>
      <button
        ref={pillRef}
        type="button"
        className="ic-topic-owner-pill"
        data-kind={badge.kind}
        data-testid="chat-topic-owner"
        aria-haspopup="menu"
        aria-expanded={Boolean(menu)}
        aria-label={translate('topicOwnershipPill.ariaLabel', { label: badge.label })}
        title={badge.title}
        onClick={() => (menu ? close(false) : setMenu(place()))}
      >
        {badge.kind === 'project'
          ? <ProjectAvatar project={badge.project} size={16} className="ic-topic-owner-avatar" />
          : badge.kind === 'missing'
            ? <TriangleAlert size={12} aria-hidden="true" />
            : <Unlink size={12} aria-hidden="true" />}
        <span className={`ic-topic-owner-label${compact ? ' is-full' : ''}`} aria-hidden="true">{badge.label}</span>
        {compact && <span className="ic-topic-owner-label is-compact" aria-hidden="true">{badge.compactLabel}</span>}
        <ChevronDown size={12} aria-hidden="true" className="ic-topic-owner-caret" />
      </button>
      {presence.mounted && shown && createPortal(
        <div
          ref={menuRef}
          className={`ic-rail-pop ic-topic-assign-pop ic-topic-owner-menu${presence.closing ? ' is-closing' : ''}`}
          role="menu"
          aria-label={translate('topicOwnershipPill.menuLabel')}
          data-testid="chat-topic-owner-menu"
          data-presence={presence.closing ? 'closing' : 'open'}
          inert={presence.closing ? true : undefined}
          onAnimationEnd={presence.onAnimationEnd}
          onKeyDown={onMenuKeyDown}
          style={{ left: shown.left, top: shown.top, width: shown.width, maxHeight: shown.maxHeight }}
        >
          <div className="ic-rail-pop-head">
            <span>{translate('topicOwnershipPill.menuHead')}</span>
          </div>
          <div className="ic-rail-pop-list">
            {options.map(opt => (
              <button
                key={opt.projectId || 'independent'}
                type="button"
                role="menuitemradio"
                aria-checked={opt.current}
                className={`ic-nav-item${opt.current ? ' active' : ''}${opt.independent ? ' ic-topic-assign-clear' : ''}`}
                data-testid={opt.independent ? 'chat-topic-owner-independent' : `chat-topic-owner-option-${opt.projectId}`}
                onClick={() => choose(opt.projectId)}
              >
                <span className="ic-nav-item-left">
                  {opt.independent ? <X size={13} aria-hidden="true" /> : <ProjectAvatar project={opt.project} size="sm" />}
                  <span className="ic-nav-item-label">{opt.label}</span>
                </span>
                {opt.current && <Check size={13} aria-label={translate('topicOwnershipPill.current')} />}
              </button>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}
