import { t as translate } from '../lib/i18n/index.js'
import React from 'react'
import { ChevronDown } from 'lucide-react'

export default function ModelProviderSelect({ choices, value, onChange, testId }) {
  if (choices.length < 2) return null
  return (
    <label className="ic-model-provider">
      <select
        aria-label={translate('modelProviderSelect.filterModelProviders')}
        data-testid={testId}
        value={value}
        title={choices.find(c => c.key === value)?.label || translate('modelProviderSelect.chooseAProviderThenAModel')}
        onChange={e => onChange(e.target.value)}
      >
        <option value="">{translate('modelProviderSelect.allProviders')}</option>
        {choices.map(c => <option key={c.key} value={c.key}>{c.label} · {c.count}</option>)}
      </select>
      <ChevronDown size={13} aria-hidden="true" />
    </label>
  )
}
