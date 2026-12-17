import { t as translate } from '../lib/i18n/index.js'
import React, { useState } from 'react'
import { Check } from 'lucide-react'
import { rpc } from '../lib/api.js'
import { stopReasonKey } from '../lib/stop-reasons.js'

// #130: maintenance sessions (memory tidy-up, harness probes; get-state maintenanceStopUnconfirmed) whose engine turn
// is unconfirmed. Nothing of that kind runs again until the user, having checked the engine, confirms the exact
// session here (confirm-maintenance-stopped).
export default function MaintenanceStopNotice({ items = [], onStateUpdated, notify }) {
  const [busy, setBusy] = useState('')
  if (!items.length) return null

  const confirm = async item => {
    setBusy(item.sessionId)
    try {
      const res = await rpc('confirm-maintenance-stopped', { kind: item.kind, sessionId: item.sessionId })
      if (res?.state) onStateUpdated?.(res.state)
      notify?.(translate('maintenanceStop.confirmed'), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setBusy('')
    }
  }

  const mono = { display: 'inline-block', maxWidth: '100%', overflowWrap: 'anywhere' }
  return items.map(item => (
    <div key={item.kind} className="ic-card" role="status" data-testid="maintenance-stop-unconfirmed" data-kind={item.kind}
      style={{ borderColor: 'var(--ic-warn-border)', background: 'var(--ic-warn-soft)', marginBottom: '12px' }}>
      <div className="ic-between" style={{ gap: '8px', alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <div className="ic-card-title" style={{ color: 'var(--ic-warn)', minWidth: 0 }}>
          {item.kind === 'tidy'
            ? translate('maintenanceStop.tidyTitle')
            : translate('maintenanceStop.probeTitle', { engine: item.kind.replace(/^probe:/, '') })}
        </div>
        <button
          type="button"
          className="ic-btn primary sm"
          style={{ flexShrink: 0 }}
          data-testid="maintenance-confirm-stopped"
          disabled={Boolean(busy) || !item.acknowledgeable}
          onClick={() => confirm(item)}
        >
          <Check size={13} />
          {translate('maintenanceStop.confirm')}
        </button>
      </div>
      <ul className="ic-hint" style={{ margin: '6px 0', paddingLeft: '18px' }}>
        {(item.held || []).map((h, i) => (
          <li key={`${h.acpSessionId}:${i}`}>
            {translate(stopReasonKey(h.reason))}
            {h.acpSessionId ? <>{' · '}<span className="ic-mono" style={mono}>{h.acpSessionId}</span></> : null}
          </li>
        ))}
        <li>
          {translate('maintenanceStop.session')}
          {' '}
          <span className="ic-mono" style={mono} data-testid="maintenance-stop-session">{item.sessionId}</span>
        </li>
      </ul>
      <div className="ic-hint">{translate(item.acknowledgeable ? 'maintenanceStop.hint' : 'maintenanceStop.pending')}</div>
    </div>
  ))
}
