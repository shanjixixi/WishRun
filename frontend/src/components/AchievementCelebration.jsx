// Non-blocking daily achievement celebration banner with paired full-viewport Canvas fireworks
// (or static ornamental starburst under prefers-reduced-motion). Never steals focus or blocks interaction.
import React, { useEffect, useRef } from 'react'
import { X } from 'lucide-react'
import { t as translate, useI18n } from '../lib/i18n/index.js'
import { selectAchievementCopy } from '../lib/achievements.js'
import { launchFireworks, stopFireworks } from '../lib/fireworks.js'
import { isReducedMotion, usePresence } from '../lib/motion.js'
import { OrbitTrophyIcon } from './Icons.jsx'

export const ACHIEVEMENT_AUTO_CLOSE_MS = 4200

export default function AchievementCelebration({ event, onClose }) {
  useI18n()
  const open = Boolean(event?.milestone)
  const { mounted, closing, onAnimationEnd } = usePresence(open, 180, 'ic-achievement-exit')
  const lastEventRef = useRef(event)
  if (event?.milestone) lastEventRef.current = event
  const shown = event || lastEventRef.current

  const timerRef = useRef(0)
  const pausedRef = useRef(false)
  const remainingRef = useRef(ACHIEVEMENT_AUTO_CLOSE_MS)
  const startedAtRef = useRef(0)
  const openedAtRef = useRef(0)

  // Launch fireworks once per new achievement event id; clean up on unmount or dismiss.
  useEffect(() => {
    if (!event?.milestone) return undefined
    const reduced = isReducedMotion()
    launchFireworks({ tier: event.tier || 'first', reduced })
    return () => {
      stopFireworks()
    }
  }, [event?.id, event?.milestone, event?.tier])

  // Auto-dismiss timer with intentional hover/focus pause.
  useEffect(() => {
    if (!open) return undefined
    remainingRef.current = ACHIEVEMENT_AUTO_CLOSE_MS
    pausedRef.current = false
    openedAtRef.current = Date.now()
    const startTimer = () => {
      startedAtRef.current = Date.now()
      timerRef.current = setTimeout(() => {
        timerRef.current = 0
        onClose?.()
      }, remainingRef.current)
    }
    startTimer()
    const onKey = e => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      // Yield Esc to open modal dialogs/drawers underneath.
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      onClose?.()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = 0
      window.removeEventListener('keydown', onKey)
    }
  }, [open, event?.id, onClose])

  const pauseTimer = (fromHover = false) => {
    if (!open || pausedRef.current) return
    // Ignore synthetic mouseenter fired immediately on mount when the toast appears beneath a stationary cursor.
    if (fromHover && Date.now() - openedAtRef.current < 250) return
    pausedRef.current = true
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = 0
      const elapsed = Date.now() - startedAtRef.current
      remainingRef.current = Math.max(800, remainingRef.current - elapsed)
    }
  }

  const resumeTimer = () => {
    if (!open || !pausedRef.current) return
    pausedRef.current = false
    startedAtRef.current = Date.now()
    timerRef.current = setTimeout(() => {
      timerRef.current = 0
      onClose?.()
    }, remainingRef.current)
  }

  if (!mounted || !shown?.milestone) return null
  const copy = selectAchievementCopy(shown.milestone, { day: shown.day, cardTitle: shown.cardTitle })

  return (
    <div className="ic-achievement-layer" aria-live="polite" aria-atomic="true">
      <div
        className={`ic-achievement-card is-tier-${copy.tier}${closing ? ' is-closing' : ''}`}
        role="status"
        data-testid="achievement-celebration"
        data-milestone={shown.milestone}
        data-tier={copy.tier}
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
        onMouseEnter={() => pauseTimer(true)}
        onMouseLeave={resumeTimer}
        onFocus={() => pauseTimer(false)}
        onBlur={resumeTimer}
        onClick={() => onClose?.()}
      >
        <span className="ic-achievement-crest" aria-hidden="true">
          <OrbitTrophyIcon size={20} strokeWidth={1.7} />
        </span>
        <div className="ic-achievement-body">
          <div className="ic-achievement-top">
            <span className="ic-achievement-badge">{copy.badge}</span>
            <span className="ic-achievement-count ic-mono">#{shown.milestone}</span>
          </div>
          <div className="ic-achievement-title">{copy.title}</div>
          <p className="ic-achievement-quote">{copy.quote}</p>
          {copy.cardMeta && <div className="ic-achievement-meta">{copy.cardMeta}</div>}
        </div>
        <button
          type="button"
          className="ic-btn icon sm ghost ic-achievement-close"
          onClick={e => {
            e.stopPropagation()
            onClose?.()
          }}
          aria-label={translate('achievement.dismiss')}
          data-testid="achievement-dismiss"
        >
          <X size={14} />
        </button>
        <span className="ic-achievement-progress" aria-hidden="true" />
      </div>
    </div>
  )
}
