import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(new URL('../../frontend/package.json', import.meta.url))
const { transform } = require('esbuild')
const root = fileURLToPath(new URL('../../frontend/src/', import.meta.url))
const dictionary = 'lib/i18n/zh.js'

// Parse each file independently, without bundling or tree shaking. esbuild strips
// comments and preserves Unicode literals including JSX attributes and CSS content.
export async function scanFrontend() {
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(root.length).replaceAll('\\', '/'))
    .sort()
  const results = await Promise.all(files.map(async file => {
    const source = readFileSync(join(root, file), 'utf8')
    const loader = extname(file).slice(1)
    const parsed = ['js', 'jsx', 'ts', 'tsx', 'css'].includes(loader)
      ? (await transform(source, { loader, charset: 'utf8', legalComments: 'none', minifyWhitespace: true, treeShaking: false })).code
      : source
    const remaining = parsed.split('\n').filter(line => /\p{Script=Han}/u.test(line))
    return {
      file,
      rawHanLines: source.split('\n').filter(line => /\p{Script=Han}/u.test(line)).length,
      ...(file === dictionary ? { excluded: '中文词典及固定协议匹配式' } : { remaining }),
    }
  }))
  const violations = results.filter(row => row.remaining?.length)
  return { root: 'frontend/src', scanned: results.length, violations, results }
}
