// A cold cache has no ordinary rows to disambiguate a named endpoint. Keep Hermes' built-in
// CANONICAL_PROVIDERS and BUILTIN_PROVIDER_IDS, plus the legacy openai alias, on their ordinary route.
export const HERMES_BUILTIN_PROVIDERS = new Set([
  'actual', 'ai-gateway', 'alibaba', 'alibaba-coding-plan', 'anthropic', 'arcee', 'azure-foundry',
  'bedrock', 'deepseek', 'fireworks', 'gmi', 'huggingface', 'kilocode', 'kimi-coding', 'kimi-coding-cn',
  'lmstudio', 'minimax', 'minimax-cn', 'minimax-oauth', 'moa', 'nous', 'novita', 'nvidia', 'ollama-cloud',
  'openai', 'openai-api', 'openai-codex', 'opencode-go', 'opencode-zen', 'openrouter', 'qwen-oauth',
  'stepfun', 'tencent-tokenhub', 'tencent-tokenplan', 'vertex', 'xai', 'xai-oauth', 'xiaomi', 'zai',
])
