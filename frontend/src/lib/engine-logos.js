// Local artwork is embedded by esbuild through engine-logos.css. See frontend/assets/engines/NOTICE.md
// for exact upstream files, copyright notices and the distinction between code and trademark rights.
function logo(key, brand, owner, aliases, source, license = 'Brand asset') {
  return Object.freeze({ key, brand, owner, aliases: Object.freeze(aliases), source, license })
}

export const ENGINE_LOGO_SPECS = Object.freeze(Object.fromEntries([
  logo('amp-cli', 'Amp', 'Amp', ['amp'], 'amp.svg'),
  logo('antigravity-cli', 'Antigravity', 'Google', ['antigravity', 'agy'], 'antigravity.svg'),
  logo('auggie-acp', 'Auggie', 'Augment Code', ['auggie', 'augment'], 'auggie.svg'),
  logo('claude-acp', 'Claude Code', 'Anthropic', ['claude', 'claude-code'], 'claude.svg'),
  logo('cline-acp', 'Cline', 'Cline', ['cline'], 'cline.svg'),
  logo('codex-acp', 'Codex', 'OpenAI', ['codex', 'openai'], 'codex.png'),
  logo('cursor-cli', 'Cursor CLI', 'Anysphere', ['cursor'], 'cursor.svg'),
  logo('devin-acp', 'Devin', 'Cognition', ['devin', 'cognition'], 'devin.svg'),
  logo('dsh-acp', 'DeepSeek Harness', 'DeepSeek', ['dsh', 'deepseek'], 'dsh.svg', 'MIT'),
  logo('grok-acp', 'Grok Build', 'xAI', ['grok', 'grok-build', 'xai'], 'grok.png'),
  logo('hermes-acp', 'Hermes Agent', 'Nous Research', ['hermes'], 'hermes.png', 'MIT'),
  logo('kimi-acp', 'Kimi Code', 'Moonshot AI', ['kimi', 'moonshot'], 'kimi.svg', 'MIT'),
  logo('opencode-acp', 'OpenCode', 'Anomaly', ['opencode'], 'opencode.svg'),
  logo('pi-rpc', 'Pi', 'Earendil', ['pi', 'earendil-works'], 'pi.svg'),
  logo('qoder-cli', 'Qoder CLI', 'Qoder', ['qoder'], 'qoder.svg'),
  logo('qwen-acp', 'Qwen Code', 'Qwen', ['qwen'], 'qwen.svg', 'Apache-2.0'),
  logo('zcode-cli', 'ZCode', 'Z.ai', ['zcode', 'zai'], 'zcode.png', 'Apache-2.0'),
].map(spec => [spec.key, spec])))

export const FALLBACK_ENGINE_LOGO = Object.freeze({
  key: 'fallback',
  brand: 'CLI Engine',
  owner: 'WishRun',
  source: 'local-svg:wishrun-fallback',
  license: 'Apache-2.0',
  isFallback: true,
})

export const ENGINE_LOGO_KEYS = Object.freeze(Object.keys(ENGINE_LOGO_SPECS))

const ALIAS_LOOKUP = new Map()
for (const spec of Object.values(ENGINE_LOGO_SPECS)) {
  ALIAS_LOOKUP.set(spec.key.toLowerCase(), spec)
  for (const alias of spec.aliases) ALIAS_LOOKUP.set(alias.toLowerCase(), spec)
}

/**
 * Resolve a local logo spec by harness id, engine id, or vendor.
 * Always returns a valid spec (falling back to FALLBACK_ENGINE_LOGO for unknown/custom engines).
 */
export function resolveEngineLogoSpec({ harnessId = '', id = '', engine = '', vendor = '' } = {}) {
  const candidates = [harnessId, id, engine, vendor]
    .map(v => String(v || '').trim().toLowerCase())
    .filter(Boolean)
  for (const c of candidates) {
    if (ALIAS_LOOKUP.has(c)) return ALIAS_LOOKUP.get(c)
    const stripped = c.replace(/(?:-acp|-cli)$/i, '')
    if (stripped && ALIAS_LOOKUP.has(stripped)) return ALIAS_LOOKUP.get(stripped)
  }
  return FALLBACK_ENGINE_LOGO
}
