import { localeTag, t as translate, useI18n } from '../lib/i18n/index.js'
import React, { memo, useMemo } from 'react'
import { ChevronRight, Gauge, RefreshCw } from 'lucide-react'
import { QUOTA_STRIP_LIMIT, selectVisibleQuotaProviders } from '../lib/quota-strip.js'

/**
 * #39 Slim single-row workbench quota strip (demotes Diagnostics & Quota from primary nav).
 * Renders only enabled quotaProviders from state; every click opens the 额度与用量 page (#78), never Settings.
 */
const QuotaStrip = memo(function QuotaStrip({
  providers = [],
  refreshing = false,
  onOpenQuota,
  onRefreshAll,
}) {
  useI18n()
  const { visible, extraCount } = useMemo(
    () => selectVisibleQuotaProviders(providers, QUOTA_STRIP_LIMIT),
    [localeTag(), providers],
  )

  return (
    <div className="ic-quota-strip" role="region" aria-label={translate('quotaStrip.quotaAndCredentialStatus')} data-testid="workbench-quota-strip">
      <button
        type="button"
        className="ic-quota-lead"
        onClick={onOpenQuota}
        title={translate('quotaStrip.openQuotaUsage')}
        data-testid="quota-strip-open"
      >
        <Gauge size={14} strokeWidth={1.7} />
        <span>{translate('nav.quotaShort')}</span>
      </button>

      <div className="ic-quota-chips">
        {visible.length === 0 ? (
          <button
            type="button"
            className="ic-quota-chip is-muted"
            onClick={onOpenQuota}
            title={translate('quotaStrip.addOrEnableAMonitorIn')}
            data-testid="quota-strip-empty"
          >
            <span className="ic-quota-dot is-muted" aria-hidden="true" />
            <span>{translate('quotaStrip.configureQuotaMonitoring')}</span>
          </button>
        ) : (
          visible.map(item => (
            <button
              key={item.id}
              type="button"
              className={`ic-quota-chip is-${item.tone}`}
              onClick={onOpenQuota}
              title={item.tooltip}
              data-testid={`quota-strip-chip-${item.id}`}
            >
              <span className={`ic-quota-dot is-${item.tone}`} aria-hidden="true" />
              <span className="ic-quota-name">{item.shortName}</span>
              <strong className="ic-quota-val">{item.metric}</strong>
              {item.pct !== null && (
                <span className="ic-quota-mini-bar" aria-hidden="true">
                  <span
                    className={`ic-quota-mini-fill is-${item.tone}`}
                    style={{ width: `${Math.max(4, Math.min(100, item.pct))}%` }}
                  />
                </span>
              )}
            </button>
          ))
        )}

        {extraCount > 0 && (
          <button
            type="button"
            className="ic-quota-chip is-muted"
            onClick={onOpenQuota}
            title={translate('quotaStrip.viewAllActiveMonitorsInQuota')}
            data-testid="quota-strip-more-count"
          >
            <span>+{extraCount}</span>
          </button>
        )}
      </div>

      <div className="ic-quota-acts">
        {onRefreshAll && (
          <button
            type="button"
            className="ic-quota-action-btn"
            onClick={onRefreshAll}
            disabled={refreshing}
            title={translate('quotaStrip.refreshCredentialsAndQuotaChecks')}
            aria-label={translate('quotaStrip.refreshQuota')}
            data-testid="quota-strip-refresh"
          >
            <RefreshCw size={13} strokeWidth={1.7} className={refreshing ? 'ic-spin' : ''} />
          </button>
        )}
        <button
          type="button"
          className="ic-quota-more"
          onClick={onOpenQuota}
          title={translate('quotaStrip.openQuotaUsage')}
          aria-label={translate('quotaStrip.openQuotaUsageDetails')}
          data-testid="quota-strip-detail"
        >
          <span>{translate('quotaStrip.details')}</span>
          <ChevronRight size={13} strokeWidth={1.7} />
        </button>
      </div>
    </div>
  )
})

export default QuotaStrip
