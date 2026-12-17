// First-open "Welcome back" orbital transition: restrained, non-blocking (pointer-events: none stage),
// plays once per browser/session via storage flag, skips immediately on click/key, and degrades to instant under reduced motion.
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { t as translate, useI18n } from '../lib/i18n/index.js'
import { BrandMark } from './BrandIllustrations.jsx'
import {
  WELCOME_DURATION_MS,
  WELCOME_EXIT_MS,
  WELCOME_STORAGE_KEY,
  shouldPlayWelcome,
} from '../lib/welcome-gate.js'

export { WELCOME_DURATION_MS, WELCOME_EXIT_MS, WELCOME_STORAGE_KEY, shouldPlayWelcome }

export default function WelcomeTransition({ ready = false, suppressed = false }) {
  useI18n()
  const [phase, setPhase] = useState('idle') // 'idle' | 'showing' | 'leaving' | 'done'
  const checkedRef = useRef(false)
  const timerRef = useRef(0)
  const exitTimerRef = useRef(0)

  const clearTimers = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current)
    if (exitTimerRef.current) clearTimeout(exitTimerRef.current)
    timerRef.current = 0
    exitTimerRef.current = 0
  }, [])

  const finish = useCallback((skipped = false) => {
    clearTimers()
    if (skipped) {
      setPhase('done')
      if (typeof window !== 'undefined' && window.__icWelcome) {
        window.__icWelcome.active = false
        window.__icWelcome.skipped = true
      }
      return
    }
    setPhase('leaving')
    exitTimerRef.current = setTimeout(() => {
      exitTimerRef.current = 0
      setPhase('done')
      if (typeof window !== 'undefined' && window.__icWelcome) {
        window.__icWelcome.active = false
      }
    }, WELCOME_EXIT_MS)
  }, [clearTimers])

  const startPlayback = useCallback(() => {
    clearTimers()
    setPhase('showing')
    if (typeof window !== 'undefined') {
      window.__icWelcome = {
        played: (window.__icWelcome?.played || 0) + 1,
        skipped: false,
        active: true,
        replay: () => startPlayback(),
        skip: () => finish(true),
      }
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = 0
      finish(false)
    }, WELCOME_DURATION_MS - WELCOME_EXIT_MS)
  }, [clearTimers, finish])

  // Expose stable test hook immediately even when suppressed/already seen.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    if (!window.__icWelcome) {
      window.__icWelcome = { played: 0, skipped: false, active: false, replay: () => startPlayback(), skip: () => finish(true) }
    } else {
      window.__icWelcome.replay = () => startPlayback()
      window.__icWelcome.skip = () => finish(true)
    }
    return undefined
  }, [startPlayback, finish])

  useEffect(() => {
    if (!ready || suppressed || checkedRef.current) return
    checkedRef.current = true
    if (shouldPlayWelcome()) startPlayback()
    else setPhase('done')
  }, [ready, suppressed, startPlayback])

  useEffect(() => {
    if (phase !== 'showing') return undefined
    const onSkip = () => finish(true)
    window.addEventListener('pointerdown', onSkip, { passive: true, capture: true })
    window.addEventListener('keydown', onSkip, { passive: true, capture: true })
    return () => {
      window.removeEventListener('pointerdown', onSkip, { capture: true })
      window.removeEventListener('keydown', onSkip, { capture: true })
    }
  }, [phase, finish])

  useEffect(() => clearTimers, [clearTimers])

  if (phase !== 'showing' && phase !== 'leaving') return null

  return (
    <div
      className={`ic-welcome-overlay${phase === 'leaving' ? ' is-leaving' : ''}`}
      role="status"
      aria-label={translate('welcome.ariaLabel')}
      data-testid="welcome-transition"
      data-welcome-phase={phase}
    >
      <div className="ic-welcome-card">
        <div className="ic-welcome-emblem" aria-hidden="true">
          <span className="ic-welcome-orbit-ring" />
          <BrandMark size={40} />
        </div>
        <div className="ic-welcome-copy">
          <div className="ic-welcome-title">{translate('welcome.title')}</div>
          <div className="ic-welcome-sub">{translate('welcome.subtitle')}</div>
        </div>
        <button
          type="button"
          className="ic-welcome-skip"
          onClick={() => finish(true)}
          data-testid="welcome-skip"
        >
          {translate('welcome.skip')}
        </button>
      </div>
    </div>
  )
}
