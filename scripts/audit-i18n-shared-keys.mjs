// Inventory the literal keys and the closed lookup tables used by this frontend.
// Parse before scanning so comments, including JSX comments, cannot add callers.
// esbuild is already part of the frontend build. Source maps recover original lines.
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire, SourceMap } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'

const root = fileURLToPath(new URL('../frontend/src/', import.meta.url))
const { transform } = createRequire(new URL('../frontend/package.json', import.meta.url))('esbuild')

export function frontendSources() {
  return readdirSync(root, { recursive: true })
    .filter(file => /\.[jt]sx?$/.test(file) && !/i18n[\\/](zh|en)\.js$/.test(file))
    .sort().map(file => ({
      file: 'frontend/src/' + file.replaceAll('\\', '/'),
      source: readFileSync(join(root, file), 'utf8'),
    }))
}

export async function auditKeys(sources = frontendSources(), chinese = zh, english = en) {
  const rows = Object.keys(chinese).map(key => ({ key, zh: chinese[key], en: english[key], sites: [] }))
  const byKey = new Map(rows.map(row => [row.key, row]))
  const parsed = await Promise.all(sources.map(({ source, file }) => transform(source, {
    sourcefile: file, loader: file.split('.').pop(), sourcemap: 'external',
    treeShaking: false, charset: 'utf8', legalComments: 'none',
  })))
  for (const [i, { code, map }] of parsed.entries()) {
    const { file } = sources[i]
    const lines = new SourceMap(JSON.parse(map))
    for (const [index, line] of code.split('\n').entries()) {
      const site = column => ({ file, line: lines.findEntry(index, column).originalLine + 1 })
      // Includes t(), tZh(), translate(), getters, bracket access and the literal
      // registrations for role presets, role names, stream state and get label().
      for (const match of line.matchAll(/(["'`])([\w]+(?:\.[\w]+)+)\1/g)) {
        const row = byKey.get(match[2])
        if (row) row.sites.push(site(match.index))
        else if (/\b(?:translate|t|tZh)\(\s*$/.test(line.slice(0, match.index))) {
          throw Error('Missing dictionary key ' + match[2] + ' in ' + file)
        }
      }
      // Kernel error/repair text and built-in provider names use prefix lookups.
      if (file === 'frontend/src/lib/i18n/kernel.js' && line.includes('return t(id, vars)')) {
        for (const row of rows) {
          if (row.key.startsWith('kernelFormat.')) row.sites.push(site(line.indexOf('t(id, vars)')))
        }
      }
      if (file === 'frontend/src/lib/i18n/kernel.js' && line.includes('return t(key)')) {
        const prefix = line.includes('provider') ? /^quotaProvider\./ : /^(kernel|remedy)\./
        for (const row of rows) {
          if (prefix.test(row.key)) row.sites.push(site(line.indexOf('t(key)')))
        }
      }
    }
  }
  return rows
}

export function sharedKeys(rows) {
  return rows.flatMap(({ key, sites }) => {
    const modules = [...new Set(sites.map(site => site.file))].sort()
    return modules.length > 1 ? [{ key, modules }] : []
  })
}

// Approval is for the reviewed module set only, never for an entire key prefix.
// A new module using a previously approved key still needs a review.
export function unapprovedSharing(rows, allowed) {
  return sharedKeys(rows).filter(({ key, modules }) =>
    modules.some(file => !allowed[key]?.includes(file.replace(/^frontend\/src\//, ''))))
}

// The CLI emits a fresh inventory. --verify compares it with the recorded
// source locations, ignoring the explicitly retired pre-split keys.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const live = await auditKeys()
  if (process.argv.includes('--verify')) {
    const { default: assert } = await import('node:assert/strict')
    const { allowedSharedKeys } = await import('../test/helpers/i18n-shared-allowlist.mjs')
    const report = JSON.parse(readFileSync(new URL('../test/fixtures/recorded/k36-i18n-shared-keys.json', import.meta.url), 'utf8'))
    const current = new Map()
    for (const row of report) {
      assert.ok(['keep', 'split'].includes(row.verdict) && row.reason?.trim(), row.key)
      if (!row.retired) current.set(row.key, row)
      if (row.verdict === 'split') assert.ok(row.replacements?.length && row.replacements.every(key => Object.hasOwn(en, key)), row.key)
    }
    assert.equal(current.size, live.length)
    for (const row of live) {
      const { key, zh, en, sites } = current.get(row.key) || {}
      assert.deepEqual({ key, zh, en, sites }, row, row.key)
    }
    assert.deepEqual(unapprovedSharing(live, allowedSharedKeys), [])
    console.log(JSON.stringify({
      active: live.length, sites: live.reduce((n, row) => n + row.sites.length, 0),
      shared: sharedKeys(live).length, split: report.filter(row => row.verdict === 'split').length,
      keep: report.filter(row => row.verdict === 'keep').length,
      retired: report.filter(row => row.retired).length, introduced: report.filter(row => row.introduced).length,
    }))
  } else {
    console.log(JSON.stringify(live, null, 2))
  }
}
