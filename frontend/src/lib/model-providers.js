import { localeTag, t as translate } from './i18n/index.js'
// Provider labels are for discovery only. Preserve the exact model ID and route in RPC payloads.
const names = new Map([
  ['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['deepseek', 'DeepSeek'], ['google', 'Google'],
  ['deepseek-official', 'DeepSeek API'],
  ['moonshot', 'Kimi Code'], ['kimi-code', 'Kimi Code'],
  ['openrouter', 'OpenRouter'], ['opencode', 'OpenCode'], ['qwen', 'Qwen'], ['ollama', 'Ollama'],
  ['hermes', 'Hermes'], ['devin', 'Devin'], ['mistral', 'Mistral'], ['xai', 'xAI'],
])

export function modelProviderLabel(item, fallback = '') {
  const id = String(item?.fullModel ?? item?.model ?? item?.id ?? '').trim()
  let provider = String(item?.provider || '').trim()
  // Hermes custom:<endpoint>:<model> can arrive with only 'custom' in the provider field.
  const custom = /^custom:([^:/]+)[:/]/i.exec(id)
  if (custom) provider = custom[1]
  else if (/^custom:/i.test(provider)) provider = provider.slice(7)
  if (!provider && id.startsWith('[')) {
    try {
      const tuple = JSON.parse(id)
      if (Array.isArray(tuple) && typeof tuple[0] === 'string') provider = tuple[0].trim()
    } catch {}
  }
  if (!provider && !id.startsWith('[')) provider = /^([^:/\s]+)[:/]/.exec(id)?.[1] || ''
  const label = provider || fallback || translate('models.engineDefault')
  if (label.toLowerCase() === 'deepseek-account') return translate('modelProviders.deepseekAccount')
  return names.get(label.toLowerCase()) || label
}

export function providerChoices(items) {
  const providers = new Map()
  for (const item of items) {
    const label = item.providerLabel
    const key = label.toLowerCase()
    if (!providers.has(key)) providers.set(key, { key, label, count: 0 })
    providers.get(key).count++
  }
  return [...providers.values()].sort((a, b) => a.label.localeCompare(b.label, localeTag(), { sensitivity: 'base' }))
}

export function filterPickerProviders(groups, provider) {
  if (!provider) return groups
  return groups.map(group => ({
    ...group, items: group.items.filter(item => item.providerLabel.toLowerCase() === provider),
  })).filter(group => group.items.length)
}
