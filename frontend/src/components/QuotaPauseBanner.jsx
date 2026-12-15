import { localeTag, t as translate, useI18n } from '../lib/i18n/index.js'
import React, { memo, useMemo, useState } from 'react'
import { AlertTriangle, Gauge, Play } from 'lucide-react'
import { quotaPauseLines } from '../lib/quota-pause.js'

/**
 * #75 Workbench warning banner: an agent's builds are paused because every model config is in quota cooldown.
 * Renders nothing when no pause is active. 继续 = resume-quota-pause (user), 查看额度 = the 额度与用量 page (#78; the test id keeps its old name for existing probes).
 */
const QuotaPauseBanner = memo(function QuotaPauseBanner({ pauses = [], onResume, onOpenQuota }) {
  useI18n()
  const lines = useMemo(() => quotaPauseLines(pauses), [localeTag(), pauses])
  const [busy, setBusy] = useState('')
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
    <div className="ic-quota-pause" role="alert" data-testid="quota-pause-banner">
      {lines.map(line => (
        <div key={line.agentId} className="ic-quota-pause-row" data-testid={`quota-pause-${line.agentId}`} title={line.reason}>
          <AlertTriangle size={15} strokeWidth={1.8} className="ic-quota-pause-icon" aria-hidden="true" />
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
  )
})

export default QuotaPauseBanner
