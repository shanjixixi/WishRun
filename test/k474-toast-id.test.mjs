// @tier integration @area shell
// #474 Toasts are told apart by their id: closing one must not close another that came in the same millisecond.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { tempDir } from './helpers/temp-dir.mjs'

const frontend = fileURLToPath(new URL('../frontend/', import.meta.url))
const skip = !existsSync(join(frontend, 'node_modules')) && 'frontend/node_modules is missing'

test('#474 同一毫秒连发 500 条提示，id 全部不同，也不依赖随机数', { skip }, async t => {
  const { root } = tempDir(t, 'ic-k474-toast-')
  const outfile = join(root, 'toasts.cjs')
  await createRequire(join(frontend, 'package.json'))('esbuild').build({
    stdin: {
      contents: `
        import { renderToStaticMarkup } from 'react-dom/server'
        import { useToasts } from './src/components/ToastStack.jsx'
        export function send(count) {
          let sent = false, seen
          function Page() {
            const { toasts, notify } = useToasts()
            seen = toasts
            if (!sent) for (let i = 0; i < count; i++) notify('n' + i)
            sent = true
            return null
          }
          renderToStaticMarkup(<Page />)
          return seen
        }`,
      resolveDir: frontend,
      loader: 'jsx',
    },
    bundle: true, format: 'cjs', platform: 'node', jsx: 'automatic', outfile, logLevel: 'silent',
  })
  const { send } = createRequire(import.meta.url)(outfile)
  t.mock.method(Date, 'now', () => 1_798_000_000_000)
  t.mock.method(Math, 'random', () => 0.5)
  const toasts = send(500)
  assert.deepEqual(toasts.map(({ message }) => message), Array.from({ length: 500 }, (_, i) => `n${i}`))
  assert.ok(toasts.every(({ id }) => typeof id === 'string' && id))
  assert.equal(new Set(toasts.map(({ id }) => id)).size, 500)
})
