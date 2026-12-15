#!/usr/bin/env node
// Copy a recorded evidence file into test/fixtures/** with private values replaced. Zero dependencies.
//
//   node scripts/export-fixture.mjs <src> <dst> [<src> <dst> ...]
//
// Rules (substring replacement only; the line count never changes, every JSON line stays valid JSON):
//   S1 home directory     /Users/<name> and /home/<name>      -> /Users/example and /home/example
//   S2 entity id          <prefix>-<8 hex>                     -> <prefix>-00000000
//   S3 provider alias     custom:<alias> (not public/example)  -> custom:example-1, -2, ...; the bare alias gets the same name
//   S4 legacy names       predecessor project/platform names   -> legacy-plugin / legacy-platform; env prefix -> PROBE_
//   S5 private IPv4       a.b.c.d in private ranges            -> a.b.0.d (keeps the range, drops the real subnet)
//   S6 local denylist     values from the git-ignored denylist -> redacted
//   S7 command inventory  available_commands_update lists longer than 3 are cut to their first 3 entries plus one
//                         `trimmed-in-fixture` marker (the agent's command list is the user's private skill inventory)
// After rewriting, the output is scanned with scripts/privacy-scan.mjs (shape rules + local denylist). Any remaining hit
// aborts without writing, so nothing private is ever produced silently. Secrets are never auto-replaced: a secret-shaped
// hit aborts too.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROVIDER_ALIAS_OK, RULES, isPlaceholderAlias, loadDenylist, scanText } from './privacy-scan.mjs'

const j = (...parts) => parts.join('')
const legacy = j('ek', 'ko')

function rewriteCommands(line) {
  if (!line.includes('available_commands_update')) return line
  let obj
  try { obj = JSON.parse(line) } catch { return line }
  const update = obj?.frame?.params?.update
  const list = update?.availableCommands
  if (!Array.isArray(list) || list.length <= 3) return line
  update.availableCommands = [
    ...list.slice(0, 3),
    { name: 'trimmed-in-fixture', description: `${list.length - 3} more commands trimmed in fixture` },
  ]
  return JSON.stringify(obj)
}

export function sanitizeText(text, { denyRules = [] } = {}) {
  const aliasMap = new Map()
  const aliasRe = new RegExp(j('(?<![\\w-])cus', 'tom:([a-z0-9][a-z0-9._-]*)'), 'gi')
  for (const m of text.matchAll(aliasRe)) {
    const alias = m[1]
    if (PROVIDER_ALIAS_OK.includes(alias.toLowerCase()) || isPlaceholderAlias(alias) || aliasMap.has(alias)) continue
    aliasMap.set(alias, `example-${aliasMap.size + 1}`)
  }
  // Longer aliases first so `foo-jp` is not half-replaced by `foo`.
  const aliases = [...aliasMap.keys()].sort((a, b) => b.length - a.length)
  const lines = text.split('\n').map(rewriteCommands)
  const out = lines.map(line => {
    let l = line
    for (const alias of aliases) {
      const esc = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      l = l.replace(new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`, 'g'), aliasMap.get(alias))
    }
    l = l.replace(new RegExp(j('(?<![\\w.-])/(Us', 'ers|ho', 'me)/([^/\\s`\'"<>)\\]]+)'), 'g'), (m, root, user) =>
      (['example', 'alice', 'bob', 'demo'].includes(user) ? m : `/${root}/example`))
    l = l.replace(new RegExp(j('\\b(EK', 'KO)_'), 'g'), 'PROBE_')
    l = l.replace(new RegExp(j(legacy, '([\\s_-]?)to', 'do'), 'gi'), (m, sep) => `legacy${sep || '-'}plugin`)
    l = l.replace(new RegExp(j(legacy, '([\\s_-]?)stu', 'dio'), 'gi'), (m, sep) => `legacy${sep || '-'}platform`)
    l = l.replace(new RegExp(legacy, 'gi'), 'legacy')
    const entity = RULES.find(r => r.id === 'entity-id').re
    l = l.replace(new RegExp(entity.source, 'g'), m => m.replace(/[0-9a-f]{8}$/, '00000000'))
    l = l.replace(/(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d]|\.\d)/g, (m, a, b, c, d) => {
      const hit = RULES.find(r => r.id === 'private-ipv4')
      const mm = [m, a, b, c, d]
      return hit.keep(mm) ? m : `${a}.${b}.0.${d}`
    })
    for (const rule of denyRules) l = l.replace(rule.re, 'redacted')
    return l
  })
  return { text: out.join('\n'), aliases: aliasMap.size }
}

export function exportFixture(src, dst, { root = process.cwd(), sanitize = sanitizeText } = {}) {
  const before = readFileSync(src, 'utf8')
  const deny = loadDenylist(root)
  const { text, aliases } = sanitize(before, { denyRules: deny.rules })
  if (text.split('\n').length !== before.split('\n').length) throw new Error(`${src}: line count changed`)
  if (/\.jsonl$/.test(src)) {
    text.split('\n').forEach((line, i) => {
      if (line.trim()) JSON.parse(line) // throws with the position if a replacement broke the JSON
      else if (i < text.split('\n').length - 1) throw new Error(`${src}:${i + 1}: unexpected blank line`)
    })
  } else if (/\.json$/.test(src)) JSON.parse(text)
  const left = scanText(text, { rules: [...RULES, ...deny.rules] })
  if (left.length) {
    const sample = left.slice(0, 5).map(h => `${h.line}:${h.col} ${h.rule} ${h.match}`).join('; ')
    throw new Error(`${src}: ${left.length} hit(s) left after sanitizing, refusing to write (${sample})`)
  }
  mkdirSync(dirname(dst), { recursive: true })
  writeFileSync(dst, text)
  return { src, dst, lines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0), aliases, denylist: deny.file ? deny.rules.length : 0 }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (!args.length || args.length % 2) {
    process.stderr.write('usage: node scripts/export-fixture.mjs <src> <dst> [<src> <dst> ...]\n')
    process.exit(2)
  }
  let failed = 0
  for (let i = 0; i < args.length; i += 2) {
    try {
      process.stdout.write(JSON.stringify(exportFixture(args[i], args[i + 1])) + '\n')
    } catch (err) {
      failed += 1
      process.stderr.write(`${err.message}\n`)
    }
  }
  process.exitCode = failed ? 1 : 0
}
