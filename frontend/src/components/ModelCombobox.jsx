import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useMemo, useState } from 'react'
import { ChevronDown, X } from 'lucide-react'
import ModelSelectModal from './ModelSelectModal.jsx'
import useBackLayer from './useBackLayer.js'
import { formatHarnessLabel } from '../lib/agent-avatar.js'
import { formatModelDisplayName } from '../lib/api.js'
import { modelProviderLabel } from '../lib/model-providers.js'
import { usePresence } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'

function normalizeOption(raw) {
  if (!raw) return null
  if (typeof raw === 'string') {
    const id = raw.trim()
    if (!id) return null
    const title = formatModelDisplayName(id) || id
    return {
      id,
      title,
      subtitle: '',
      providerLabel: modelProviderLabel({ id }),
      provider: '',
      description: '',
      contextWindow: null,
      searchText: [id, title].filter(Boolean).join(' ').toLowerCase(),
    }
  }
  const id = String(raw.id || raw.model || '').trim()
  if (!id) return null
  const parsed = formatModelDisplayName(id) || id
  const name = String(raw.name || '').trim()
  const title = (id.startsWith('[') && name && name !== id)
    ? name
    : (name && name.toLowerCase() === parsed.toLowerCase() ? name : (parsed || name))
  const provider = String(raw.provider || '').trim()
  const providerLabel = modelProviderLabel({ id, provider })
  const subtitleParts = []
  if (providerLabel && providerLabel !== translate('models.engineDefault')) subtitleParts.push(providerLabel)
  if (name && name !== id && name.toLowerCase() !== title.toLowerCase()) subtitleParts.push(name)
  if (!subtitleParts.length && !id.startsWith('[') && id !== title) subtitleParts.push(id)
  return {
    id,
    title,
    subtitle: subtitleParts.join(' · '),
    providerLabel,
    provider,
    description: String(raw.description || '').trim(),
    contextWindow: raw.contextWindow ?? raw._meta?.totalContextTokens ?? null,
    searchText: [id, parsed, name, provider, providerLabel, raw.description].filter(Boolean).join(' ').toLowerCase(),
  }
}

/**
 * Model field of an agent's route (AgentsView). The field is a button that opens the shared centred dialog, which
 * lists the engine's discovered models and "engine default", and accepts any typed model id.
 */
export default function ModelCombobox({
  value = '',
  harness = '',
  models = [],
  placeholder = translate('models.selectOrEnterAModelBlank'),
  refreshing = false,
  refreshDisabled = false,
  onChange,
  onOpen,
  onRefresh,
  testId = 'model-combobox',
}) {
  const [open, setOpen] = useState(false)
  const presence = usePresence(open, 150, 'ic-modal-exit')
  useBackLayer(open, LAYER.dialog, () => setOpen(false))
  const options = useMemo(() => (Array.isArray(models) ? models.map(normalizeOption).filter(Boolean) : []), [localeTag(), models])
  const current = options.find(o => o.id === value) || null

  const getGroups = useCallback(query => {
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
    const items = options.filter(o => tokens.every(word => o.searchText.includes(word))).map(o => ({
      id: `model:${o.id}`,
      source: 'catalog',
      harness,
      fullModel: o.id,
      short: o.title,
      sub: o.subtitle,
      tooltip: [o.id, o.description].filter(Boolean).join(' · '),
      providerLabel: o.providerLabel,
      contextWindow: o.contextWindow,
      isCurrent: o.id === value,
    }))
    // "Engine default" and a saved id the engine did not report are not discovered models: no provider, nothing to hide.
    const fixed = query ? [] : [
      { id: 'default', fullModel: '', short: translate('models.useEngineDefault'), sub: translate('models.followsTheCurrentEngineDefault'), providerLabel: '', isCurrent: !value },
      ...(value && !options.some(o => o.id === value)
        ? [{ id: 'saved', fullModel: value, short: value, sub: translate('modelCombobox.savedCustomId'), providerLabel: '', isCurrent: true }]
        : []),
    ]
    return [
      { harness: 'fixed', items: fixed },
      { harness, label: formatHarnessLabel(harness), items },
    ].filter(group => group.items.length)
  }, [localeTag(), options, harness, value])

  const toggle = () => {
    if (!open) onOpen?.()
    setOpen(!open)
  }
  const shown = current && value.startsWith('[') ? current.title : value
  return (
    <div className={`ic-combobox${open ? ' is-open' : ''}`} data-testid={testId}>
      <div className="ic-combobox-control">
        <button
          type="button"
          className={`ic-input ic-combobox-input ic-model-field${value ? ' ic-mono' : ' is-empty'}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={translate('modelCombobox.chooseModel', { model: shown || translate('models.useEngineDefault') })}
          title={current ? `${current.title}${current.provider ? ` · ${current.provider}` : ''}` : value}
          onClick={toggle}
          data-testid={`${testId}-input`}
        >
          {shown || placeholder}
        </button>
        {value && (
          <button
            type="button"
            className="ic-combobox-btn"
            aria-label={translate('models.clearModel')}
            title={translate('models.restoreEngineDefault')}
            onClick={() => onChange?.('')}
            data-testid={`${testId}-clear`}
          >
            <X size={13} />
          </button>
        )}
        <button
          type="button"
          className="ic-combobox-btn ic-combobox-caret"
          aria-label={open ? translate('models.hideModelList') : translate('models.showAllModels')}
          title={open ? translate('models.hideModelList') : translate('models.showAllModels2', { count: options.length })}
          onClick={toggle}
          data-testid={`${testId}-toggle`}
        >
          <ChevronDown size={14} />
        </button>
      </div>
      {presence.mounted && (
        <ModelSelectModal
          testId={`${testId}-dialog`}
          title={translate('modelCombobox.title')}
          subtitle={formatHarnessLabel(harness)}
          getGroups={getGroups}
          allowCustom
          refreshing={refreshing}
          refreshDisabled={refreshDisabled}
          onRefresh={onRefresh}
          onSelect={item => {
            onChange?.(item.fullModel)
            setOpen(false)
          }}
          onClose={() => setOpen(false)}
          closing={presence.closing}
          onAnimationEnd={presence.onAnimationEnd}
        />
      )}
    </div>
  )
}
