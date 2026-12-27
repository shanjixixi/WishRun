import { t as translate } from '../lib/i18n/index.js'
import React from 'react'
import { AlertTriangle } from 'lucide-react'
import { LoadingSproutIllustration } from './BrandIllustrations.jsx'

// #456 A list has three states that must not look alike: still being read, could not be read, read and empty. Each page
// draws its own empty state, and only for an answer that says so. The other two are drawn here.

/** What a count says while its number is not known. */
export const UNKNOWN_COUNT = '—'

export function LoadingState({ testId }) {
  return (
    <div className="ic-empty ic-empty-stage" role="status" data-testid={testId}>
      <LoadingSproutIllustration size={60} />
      <div className="ic-empty-title">{translate('load.loading')}</div>
    </div>
  )
}

/**
 * A read that failed, in the look of the error block of the quota page. `stale`: the page still shows what was read
 * before. It stays on the page until a read works, so `busy` only marks the button.
 */
export function LoadFailed({ title, error, stale = false, busy = false, onRetry, testId }) {
  return (
    <div className="ic-quota-problem is-banner" role="alert" style={{ textAlign: 'left' }} data-testid={testId}>
      <AlertTriangle size={14} strokeWidth={1.8} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div className="ic-quota-problem-reason">{title}</div>
        <div className="ic-quota-problem-remedy">{error}</div>
        {stale && <div className="ic-quota-problem-remedy">{translate('load.stale')}</div>}
      </div>
      {/* aria-disabled instead of disabled: the button just pressed keeps the focus while the read is on its way. */}
      <button type="button" className="ic-btn sm" style={{ flexShrink: 0, alignSelf: 'center' }} aria-disabled={busy}
        onClick={() => { if (!busy) onRetry() }} data-testid={testId && `${testId}-retry`}>
        {translate(busy ? 'load.retrying' : 'load.retry')}
      </button>
    </div>
  )
}
