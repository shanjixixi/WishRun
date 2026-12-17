// Zero-dependency local model catalog reader for DeepSeek Harness (dsh-acp).
// Reads DSH's profile and shared home Cordis patch layers without spawning ACP `session/new`,
// matching `@deepseek-ai/dsh-llm-pi-ai`'s volatile `providers` override and credential checks.
// Never exposes, logs, or stores credential values from `.credentials.yaml`.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readDiscoveryFile } from './detect-specs.mjs'
import { normalizeEfforts } from '../shared/reasoning-effort.mjs'

function stripInlineComment(raw, { allowOpenQuote = false } = {}) {
  let quote = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote === '"') {
      if (ch === '\\') { i++; continue }
      if (ch === '"') quote = ''
    } else if (quote === "'") {
      if (ch === "'") {
        if (raw[i + 1] === "'") { i++; continue }
        quote = ''
      }
    } else if ((ch === '"' || ch === "'") && (i === 0 || /[\s:,[{]/.test(raw[i - 1]))) {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd()
    }
  }
  if (quote && !allowOpenQuote) throw new Error('unterminated quoted string')
  return raw.trimEnd()
}

function splitTopLevel(text, delimiter) {
  const parts = []
  let quote = ''
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote === '"') {
      if (ch === '\\') { i++; continue }
      if (ch === '"') quote = ''
    } else if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") { i++; continue }
        quote = ''
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '[' || ch === '{') {
      depth++
    } else if (ch === ']' || ch === '}') {
      depth--
      if (depth < 0) throw new Error('unbalanced flow delimiter')
    } else if (depth === 0 && ch === delimiter) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  if (quote || depth !== 0) throw new Error('unterminated flow collection')
  parts.push(text.slice(start))
  return parts
}

function findMappingColon(text) {
  let quote = ''
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote === '"') {
      if (ch === '\\') { i++; continue }
      if (ch === '"') quote = ''
    } else if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") { i++; continue }
        quote = ''
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '[' || ch === '{') {
      depth++
    } else if (ch === ']' || ch === '}') {
      depth--
    } else if (depth === 0 && ch === ':' && (i === text.length - 1 || /\s/.test(text[i + 1]))) {
      return i
    }
  }
  return -1
}

function parseScalar(raw) {
  const s = raw.trim()
  if (!s) return ''
  // Cordis allows `!!js ...` loader expressions; never evaluate them.
  if (s.startsWith('!!')) return { __yamlTag: s }
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) throw new Error('unterminated double-quoted scalar')
    return JSON.parse(s)
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) throw new Error('unterminated single-quoted scalar')
    return s.slice(1, -1).replace(/''/g, "'")
  }
  if (s.startsWith('[')) {
    if (!s.endsWith(']')) throw new Error('unterminated flow array')
    const inner = s.slice(1, -1).trim()
    if (!inner) return []
    return splitTopLevel(inner, ',').filter(p => p.trim() !== '').map(parseScalar)
  }
  if (s.startsWith('{')) {
    if (!s.endsWith('}')) throw new Error('unterminated flow object')
    const inner = s.slice(1, -1).trim()
    if (!inner) return {}
    const obj = {}
    for (const part of splitTopLevel(inner, ',')) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const idx = findMappingColon(trimmed)
      if (idx < 0) throw new Error('invalid flow mapping entry')
      const key = String(parseKey(trimmed.slice(0, idx)))
      obj[key] = parseScalar(trimmed.slice(idx + 1))
    }
    return obj
  }
  if (s === 'null' || s === '~') return null
  if (s === 'true') return true
  if (s === 'false') return false
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) {
    const n = Number(s)
    if (Number.isFinite(n)) return n
  }
  return s
}

function parseKey(raw) {
  const s = raw.trim()
  if (!s) throw new Error('empty YAML key')
  if (s.startsWith('"') || s.startsWith("'")) return String(parseScalar(s))
  return s
}

const BLOCK_SCALAR_RE = /^[|>][+-]?\d*$|^[|>]\d+[+-]?$/

/**
 * Minimal fail-closed YAML parser for DSH `cordis.patch.yml` and `.credentials.yaml`.
 * Supports block/flow mappings & sequences, comments, quoted strings, block scalars,
 * and safe passthrough of `!!js` tags without code execution.
 */
export function parseDshYaml(source) {
  const rawLines = String(source ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)
  const tokens = []
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]
    if (/^\t/.test(line)) throw new Error(`YAML tabs are not supported (line ${i + 1})`)
    const indent = line.match(/^ */)[0].length
    const trimmed = line.slice(indent)
    if (!trimmed || trimmed.startsWith('#')) continue
    if (indent === 0 && (trimmed === '---' || trimmed === '...')) continue
    // Cordis `!!js` expressions can span multiple indented lines with quotes inside.
    if (/(?:^|:\s+|-\s+)!![A-Za-z0-9_-]+/.test(trimmed)) {
      const cleaned = stripInlineComment(trimmed, { allowOpenQuote: true })
      tokens.push({ indent, text: cleaned, rawLine: i })
      // Consume indented continuation lines belonging to this tagged expression.
      let j = i + 1
      while (j < rawLines.length) {
        const nextLine = rawLines[j]
        if (!nextLine.trim()) { j++; continue }
        if (/^\t/.test(nextLine)) throw new Error(`YAML tabs are not supported (line ${j + 1})`)
        const nextIndent = nextLine.match(/^ */)[0].length
        if (nextIndent <= indent) break
        j++
      }
      i = j - 1
      continue
    }
    const cleaned = stripInlineComment(trimmed)
    if (!cleaned) continue
    // If this line opens a block scalar (`key: |` or `- >`), capture its indented body raw.
    let blockValue
    const colonForBlock = findMappingColon(cleaned)
    const seqForBlock = cleaned.startsWith('- ') ? cleaned.slice(2).trim() : ''
    const isBlockMap = colonForBlock >= 0 && BLOCK_SCALAR_RE.test(cleaned.slice(colonForBlock + 1).trim())
    const isBlockSeq = !isBlockMap && BLOCK_SCALAR_RE.test(seqForBlock)
    if (isBlockMap || isBlockSeq) {
      const out = []
      let minIndent = -1
      let j = i + 1
      while (j < rawLines.length) {
        const raw = rawLines[j]
        if (!raw.trim()) { out.push(''); j++; continue }
        const ind = raw.match(/^ */)[0].length
        if (ind <= indent) break
        if (minIndent < 0) minIndent = ind
        out.push(raw.slice(Math.min(ind, minIndent)))
        j++
      }
      blockValue = out.join('\n').trimEnd()
      tokens.push({ indent, text: cleaned, rawLine: i, blockValue })
      i = j - 1
      continue
    }
    tokens.push({ indent, text: cleaned, rawLine: i })
  }
  if (!tokens.length) return null

  let pos = 0

  function isSeqItem(text) {
    return text === '-' || text.startsWith('- ')
  }

  function parseNode(minIndent) {
    if (pos >= tokens.length || tokens[pos].indent < minIndent) return null
    const tok = tokens[pos]
    if (isSeqItem(tok.text)) return parseSeq(tok.indent)
    if (findMappingColon(tok.text) >= 0) return parseMap(tok.indent)
    pos++
    return parseScalar(tok.text)
  }

  function parseSeq(seqIndent) {
    const list = []
    while (pos < tokens.length) {
      const tok = tokens[pos]
      if (tok.indent < seqIndent) break
      if (tok.indent > seqIndent || !isSeqItem(tok.text)) {
        throw new Error(`unexpected indentation in sequence at line ${tok.rawLine + 1}`)
      }
      const afterDash = tok.text.slice(1)
      const leadSpaces = afterDash.match(/^ */)[0].length
      const rest = afterDash.slice(leadSpaces)
      const itemIndent = tok.indent + 1 + leadSpaces
      pos++
      if (!rest) {
        if (pos < tokens.length && tokens[pos].indent > seqIndent) {
          list.push(parseNode(tokens[pos].indent))
        } else {
          list.push(null)
        }
        continue
      }
      if (BLOCK_SCALAR_RE.test(rest)) {
        list.push(tok.blockValue ?? '')
        continue
      }
      const colonIdx = findMappingColon(rest)
      if (colonIdx >= 0) {
        // Inline mapping starts on the `- key: val` line; subsequent siblings sit at `itemIndent`.
        const obj = {}
        const key = parseKey(rest.slice(0, colonIdx))
        const valText = rest.slice(colonIdx + 1).trim()
        obj[key] = parseMapValue(valText, itemIndent, tok.blockValue)
        parseMapContinuation(obj, itemIndent)
        list.push(obj)
      } else {
        list.push(parseScalar(rest))
      }
    }
    return list
  }

  function parseMapValue(valText, parentIndent, blockValue) {
    if (!valText) {
      if (pos < tokens.length) {
        const next = tokens[pos]
        if (next.indent > parentIndent) return parseNode(next.indent)
        // YAML allows a nested block sequence at the same indentation as its parent mapping key.
        if (next.indent === parentIndent && isSeqItem(next.text)) return parseSeq(next.indent)
      }
      return null
    }
    if (BLOCK_SCALAR_RE.test(valText)) {
      return blockValue ?? ''
    }
    return parseScalar(valText)
  }

  function parseMapContinuation(obj, mapIndent) {
    while (pos < tokens.length) {
      const tok = tokens[pos]
      if (tok.indent < mapIndent) break
      if (tok.indent > mapIndent) {
        throw new Error(`unexpected indentation in mapping at line ${tok.rawLine + 1}`)
      }
      if (isSeqItem(tok.text)) break
      const colonIdx = findMappingColon(tok.text)
      if (colonIdx < 0) throw new Error(`expected mapping key at line ${tok.rawLine + 1}`)
      const key = parseKey(tok.text.slice(0, colonIdx))
      const valText = tok.text.slice(colonIdx + 1).trim()
      pos++
      obj[key] = parseMapValue(valText, mapIndent, tok.blockValue)
    }
    return obj
  }

  function parseMap(mapIndent) {
    return parseMapContinuation({}, mapIndent)
  }

  const root = parseNode(tokens[0].indent)
  if (pos < tokens.length) {
    throw new Error(`unexpected trailing YAML content at line ${tokens[pos].rawLine + 1}`)
  }
  return root
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v) && !Object.hasOwn(v, '__yamlTag'))
}

function hasNonEmptyLeaf(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined || value === false) return false
  if (typeof value === 'string') return value.trim().length > 0
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.some(item => hasNonEmptyLeaf(item, depth + 1))
  if (isPlainObject(value)) return Object.values(value).some(v => hasNonEmptyLeaf(v, depth + 1))
  return false
}

/**
 * Checks whether a parsed `.credentials.yaml` tree contains a non-empty entry for `envName`.
 * Returns only a boolean; secret values never leave this check.
 */
export function hasDshCredential(credentialsData, envName) {
  const key = String(envName || '').trim()
  if (!key || !credentialsData || typeof credentialsData !== 'object') return false
  const walk = (node, depth = 0) => {
    if (depth > 8 || !node || typeof node !== 'object') return false
    if (Array.isArray(node)) return node.some(item => walk(item, depth + 1))
    if (!isPlainObject(node)) return false
    for (const [k, v] of Object.entries(node)) {
      if (k === key && hasNonEmptyLeaf(v)) return true
      if (walk(v, depth + 1)) return true
    }
    return false
  }
  return walk(credentialsData)
}

function extractEfforts(raw) {
  if (Array.isArray(raw)) return normalizeEfforts(raw)
  if (isPlainObject(raw)) return normalizeEfforts(Object.keys(raw))
  return []
}

function tupleId(provider, model) {
  const p = String(provider || '').trim()
  const m = String(model || '').trim()
  return p && m ? JSON.stringify([p, m]) : ''
}

export function dshHomeDir({ env = process.env, home = homedir() } = {}) {
  return env?.DSH_HOME || join(home, '.dsh')
}

export function dshWatchedFiles({ env = process.env, home = homedir() } = {}) {
  const base = dshHomeDir({ env, home })
  return [
    join(base, '.credentials.yaml'),
    join(base, 'cordis.patch.yml'),
    join(base, 'profiles', 'acp', 'cordis.patch.yml'),
    join(base, 'profiles', 'acp', 'cordis.yml'),
  ]
}

/**
 * Reads DSH's local Cordis patch configuration (`profiles/acp/cordis.patch.yml` then `cordis.patch.yml`)
 * and `.credentials.yaml` key presence to extract `@deepseek-ai/dsh-llm-pi-ai` custom provider models.
 * Returns `{ hasConfig, configFailed, models, managedProviders, defaultModelId }`.
 */
export function readDshLocalConfig({ env = process.env, home = homedir(), meta = { harness: 'dsh-acp', engine: 'dsh' } } = {}) {
  const base = dshHomeDir({ env, home })
  const patchPaths = [
    join(base, 'profiles', 'acp', 'cordis.patch.yml'),
    join(base, 'cordis.patch.yml'),
  ]
  const credPath = join(base, '.credentials.yaml')

  let hasConfig = false
  const patches = []
  for (const filePath of patchPaths) {
    if (!existsSync(filePath)) continue
    hasConfig = true
    let bytes
    try {
      bytes = readDiscoveryFile(filePath)
    } catch {
      return { hasConfig: true, configFailed: true, models: [], managedProviders: [], defaultModelId: '' }
    }
    if (!bytes) {
      return { hasConfig: true, configFailed: true, models: [], managedProviders: [], defaultModelId: '' }
    }
    try {
      const parsed = parseDshYaml(bytes.toString('utf8'))
      if (parsed !== null && !Array.isArray(parsed)) {
        return { hasConfig: true, configFailed: true, models: [], managedProviders: [], defaultModelId: '' }
      }
      if (Array.isArray(parsed)) patches.push(...parsed)
    } catch {
      return { hasConfig: true, configFailed: true, models: [], managedProviders: [], defaultModelId: '' }
    }
  }

  if (!hasConfig) {
    return { hasConfig: false, configFailed: false, models: [], managedProviders: [], defaultModelId: '' }
  }

  let credentialsData = null
  if (existsSync(credPath)) {
    let bytes
    try {
      bytes = readDiscoveryFile(credPath)
    } catch {
      return { hasConfig: true, configFailed: true, models: [], managedProviders: [], defaultModelId: '' }
    }
    if (!bytes) {
      return { hasConfig: true, configFailed: true, models: [], managedProviders: [], defaultModelId: '' }
    }
    try {
      credentialsData = parseDshYaml(bytes.toString('utf8'))
    } catch {
      return { hasConfig: true, configFailed: true, models: [], managedProviders: [], defaultModelId: '' }
    }
  }

  let disabled = false
  let activeProviders = {}
  const managedProviders = new Set()
  let acpDefault = ''
  let agentDefault = ''

  for (const entry of patches) {
    if (!isPlainObject(entry)) continue
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    const name = typeof entry.name === 'string' ? entry.name.trim() : ''
    const cfg = isPlainObject(entry.config) ? entry.config : null

    if (id === 'acp' || name === '@deepseek-ai/dsh-acp') {
      const def = tupleId(cfg?.provider, cfg?.model)
      if (def) acpDefault = def
      continue
    }
    if (id === 'agent-default-model' || name === '@deepseek-ai/dsh-agent-default-model') {
      const def = tupleId(cfg?.provider, cfg?.model)
      if (def) agentDefault = def
      continue
    }
    if (id !== 'llm-pi-ai' && name !== '@deepseek-ai/dsh-llm-pi-ai') continue

    if (entry.disabled === true) disabled = true
    else if (entry.disabled === false) disabled = false

    if (cfg && Object.hasOwn(cfg, 'providers')) {
      for (const prevKey of Object.keys(activeProviders)) managedProviders.add(prevKey)
      activeProviders = isPlainObject(cfg.providers) ? cfg.providers : {}
      for (const nextKey of Object.keys(activeProviders)) managedProviders.add(nextKey)
    }
  }

  const defaultModelId = acpDefault || agentDefault
  const models = []
  if (!disabled) {
    for (const [providerKey, providerCfg] of Object.entries(activeProviders)) {
      const pid = String(providerKey || '').trim()
      if (!pid || !isPlainObject(providerCfg) || providerCfg.disabled === true) continue
      const apiKeyEnv = typeof providerCfg.apiKeyEnv === 'string' ? providerCfg.apiKeyEnv.trim() : ''
      if (apiKeyEnv) {
        const hasEnvKey = Boolean(String(env?.[apiKeyEnv] || '').trim())
        if (!hasEnvKey && !hasDshCredential(credentialsData, apiKeyEnv)) continue
      }
      const defaultCtx = Number(providerCfg.defaultContextWindow || 0)
      const list = Array.isArray(providerCfg.models) ? providerCfg.models : []
      for (const rawModel of list) {
        const rawId = typeof rawModel === 'string'
          ? rawModel.trim()
          : (isPlainObject(rawModel) && typeof rawModel.id === 'string' ? rawModel.id.trim() : '')
        if (!rawId) continue
        const fullId = JSON.stringify([pid, rawId])
        const name = (isPlainObject(rawModel) && typeof rawModel.name === 'string' && rawModel.name.trim())
          ? rawModel.name.trim() : rawId
        const rawCtx = Number((isPlainObject(rawModel) ? rawModel.contextWindow : 0) || defaultCtx || 0)
        const contextWindow = Number.isFinite(rawCtx) && rawCtx > 0 ? Math.floor(rawCtx) : undefined
        const reasoningEfforts = isPlainObject(rawModel) ? extractEfforts(rawModel.reasoningEfforts) : []
        models.push({
          id: fullId,
          name,
          harness: meta.harness || 'dsh-acp',
          engine: meta.engine || 'dsh',
          provider: pid,
          ...(contextWindow ? { contextWindow } : {}),
          ...(reasoningEfforts.length ? { reasoningEfforts } : {}),
          ...(defaultModelId && fullId === defaultModelId ? { isDefault: true } : {}),
        })
      }
    }
  }

  return {
    hasConfig: true,
    configFailed: false,
    models,
    managedProviders: [...managedProviders],
    defaultModelId,
  }
}

/**
 * Enriches ACP-discovered DSH models with local metadata (`contextWindow`) that `dsh --profile acp`
 * omits from `session/new` `configOptions`, without ever adding back models absent from `models`.
 */
export function enrichDshModels(models, localConfig) {
  if (!Array.isArray(models) || !models.length || !localConfig?.models?.length) return models
  const localById = new Map(localConfig.models.map(m => [m.id, m]))
  return models.map(model => {
    if (!model?.id) return model
    const local = localById.get(model.id)
    if (!local) return model
    const contextWindow = model.contextWindow || local.contextWindow
    return contextWindow && contextWindow !== model.contextWindow
      ? { ...model, contextWindow }
      : model
  })
}
