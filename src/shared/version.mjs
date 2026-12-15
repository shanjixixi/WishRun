// Single version source (E3): package.json is the only place the kernel's version is written.
//
// readFileSync + JSON.parse instead of `import ... with { type: 'json' }`: JSON-module stability has moved
// across the Node 22 line (engines >=22.13.0) while a plain file read has been stable since long before it,
// needs no loader support, and works the same under `node --test` and plain `node`.
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))

if (typeof pkg.version !== 'string' || !pkg.version) throw new Error('package.json has no version field')

export const VERSION = pkg.version
