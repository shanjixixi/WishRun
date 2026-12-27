import { localeTag, t as translate, useI18n } from '../lib/i18n/index.js'
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronUp, Gauge, Play } from 'lucide-react'
import { formatPauseEta, quotaPauseLines } from '../lib/quota-pause.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'

/**
 * #75 Workbench warning banner: an agent's builds are paused because every model config is in quota cooldown.
 * Renders nothing when no pause is active. 继续 = resume-quota-pause (user), 查看额度 = the 额度与用量 page (#78; the test id keeps its old name for existing probes).
 */
const QuotaPauseBanner = memo(function QuotaPauseBanner({ pauses = [], onResume, onOpenQuota }) {
  useI18n()
  const { lines, eta } = useMemo(() => {
    const lines = quotaPauseLines(pauses)
    const first = Math.min(...lines.map(line => line.untilMs).filter(ms => ms > 0))
    return { lines, eta: formatPauseEta(first, { timeOnly: true }) }
  }, [localeTag(), pauses])
  const [busy, setBusy] = useState('')
  const [expanded, setExpanded] = useState(false)
  const banner = useRef(null)
  const toggle = useRef(null)
  const close = useCallback(() => {
    setExpanded(false)
    toggle.current?.focus({ preventScroll: true })
  }, [])
  useBackLayer(expanded, LAYER.sheet, close)
  useEffect(() => {
    if (!expanded) return
    if (!lines.length) {
      setExpanded(false)
      return
    }
    const outside = e => {
      if (banner.current?.contains(e.target)) return
      // Leave focus with a field or link the user deliberately picked.
      if (document.activeElement === document.body || banner.current?.contains(document.activeElement)) close()
      else setExpanded(false)
    }
    const escape = e => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      close()
    }
    const resize = () => { if (!toggle.current?.offsetHeight) setExpanded(false) }
    document.addEventListener('click', outside, true)
    document.addEventListener('keydown', escape)
    window.addEventListener('resize', resize)
    return () => {
      document.removeEventListener('click', outside, true)
      document.removeEventListener('keydown', escape)
      window.removeEventListener('resize', resize)
    }
  }, [expanded, lines.length, close])
  if (!lines.length) return null

  const handleResume = async agentId => {
    if (!onResume || busy) return
    setBusy(agentId)
    try {
      await onResume(agentId)
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="ic-quota-pause" role="alert" data-testid="quota-pause-banner" ref={banner}>
      <div className="ic-quota-pause-summary">
        <button type="button" className="ic-quota-pause-toggle" ref={toggle} data-testid="quota-pause-toggle"
          aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
          <span>{translate('quotaPauseBanner.pausedCount', { count: lines.length })}</span>
          {eta && <span>{translate('quotaPauseBanner.earliest', { eta })}</span>}
          {expanded ? <ChevronUp size={15} aria-hidden="true" /> : <ChevronDown size={15} aria-hidden="true" />}
        </button>
        <button type="button" className="ic-quota-pause-btn" onClick={onOpenQuota} data-testid="quota-pause-settings">
          {translate('quotaPauseBanner.viewQuota')}
        </button>
      </div>
      <div className={`ic-quota-pause-list${expanded ? ' is-open' : ''}`}>
        {lines.map(line => (
          <div key={line.agentId} className="ic-quota-pause-row" data-testid={`quota-pause-${line.agentId}`} title={line.reason}>
            <AlertTriangle size={15} strokeWidth={1.8} className="ic-quota-pause-icon" aria-hidden="true" />
            <strong className="ic-quota-pause-name" title={line.name}>{line.name}</strong>
            <div className="ic-quota-pause-text">
              <strong>{line.title}</strong>
              <span className="ic-quota-pause-sep" aria-hidden="true">·</span>
              <span>{line.queuedText}</span>
              {line.etaText && (
                <>
                  <span className="ic-quota-pause-sep" aria-hidden="true">·</span>
                  <span className="ic-quota-pause-eta">{line.etaText}</span>
                </>
              )}
            </div>
            <div className="ic-quota-pause-acts">
              <button
                type="button"
                className="ic-quota-pause-btn is-primary"
                onClick={() => handleResume(line.agentId)}
                disabled={Boolean(busy)}
                data-testid="quota-pause-resume"
                title={translate('quotaPauseBanner.clearThisAgentsQuotaCooldownAnd')}
              >
                <Play size={13} strokeWidth={1.9} />
                <span>{busy === line.agentId ? translate('quotaPauseBanner.resuming') : translate('quotaPauseBanner.resume')}</span>
              </button>
              <button
                type="button"
                className="ic-quota-pause-btn"
                onClick={onOpenQuota}
                data-testid="quota-pause-settings"
                title={translate('quotaPauseBanner.openQuotaUsageToViewPauses')}
              >
                <Gauge size={13} strokeWidth={1.8} />
                <span>{translate('quotaPauseBanner.viewQuota')}</span>
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
})

export default QuotaPauseBanner
