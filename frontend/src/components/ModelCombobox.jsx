import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useMemo, useState } from 'react'
import { ChevronDown, X } from 'lucide-react'
import ModelSelectModal from './ModelSelectModal.jsx'
import { formatHarnessLabel } from '../lib/agent-avatar.js'
import { formatModelDisplayName } from '../lib/api.js'
import { configIds, modelIdentity, uniqueModels } from '../lib/model-picker.js'
import { modelProviderLabel } from '../lib/model-providers.js'
import { usePresence } from '../lib/motion.js'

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
  provider = '',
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
  const identity = useMemo(() => modelIdentity(models), [models])
  const options = useMemo(() => uniqueModels(models, identity).map(normalizeOption).filter(Boolean), [localeTag(), models, identity])
  const current = useMemo(() => configIds({ harness, provider, model: value }, models)
    .map(id => options.find(o => identity.idOf(harness, o.id) === identity.idOf(harness, id)))
    .find(Boolean), [options, identity, harness, provider, value, models])

  const getGroups = useCallback(query => {
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
    const items = []
    for (const o of options) {
      const isCurrent = o === current
      const fullModel = isCurrent ? value : o.id
      const spellings = identity.spellings(harness, o.id)
      const searchText = `${o.searchText} ${fullModel} ${spellings.join(' ')}`.toLowerCase()
      if (!tokens.every(word => searchText.includes(word))) continue
      items.push({
        id: `model:${o.id}`,
        source: 'catalog',
        harness,
        fullModel,
        spellings,
        short: o.title,
        sub: o.subtitle,
        tooltip: [fullModel, o.description].filter(Boolean).join(' · '),
        providerLabel: o.providerLabel,
        contextWindow: o.contextWindow ?? identity.windowOf(harness, o.id),
        isCurrent,
      })
    }
    // "Engine default" and a saved id the engine did not report are not discovered models: no provider, nothing to hide.
    const fixed = query ? [] : [
      { id: 'default', fullModel: '', short: translate('models.useEngineDefault'), sub: translate('models.followsTheCurrentEngineDefault'), providerLabel: '', isCurrent: !value },
      ...(value && !current
        ? [{ id: 'saved', fullModel: value, short: value, sub: translate('modelCombobox.savedCustomId'), providerLabel: '', isCurrent: true }]
        : []),
    ]
    return [
      { harness: 'fixed', items: fixed },
      { harness, label: formatHarnessLabel(harness), items },
    ].filter(group => group.items.length)
  }, [localeTag(), options, identity, current, harness, value])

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
          className={`ic-input ic-combobox-input${value ? ' ic-mono' : ' is-empty'}`}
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
            // Updating an unchanged route would clear its label/provider and mark the agent draft dirty.
            if (!item.isCurrent && !(item.isCustom && item.fullModel === value)) onChange?.(item.fullModel)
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
