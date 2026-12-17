import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execCli } from './cli-process.mjs'
import { hermesProviderRows } from './detect-specs.mjs'

const helper = fileURLToPath(new URL('./hermes-default.py', import.meta.url))

// Never surface subprocess errors: YAML diagnostics can quote arbitrary lines.
function jsonOutput(bin, args, options, input) {
  return new Promise((resolve, reject) => {
    const child = execCli(bin, args, options, (err, stdout) => {
      if (err) return reject(err)
      try { resolve(JSON.parse(stdout)) } catch (error) { reject(error) }
    })
    child.stdin?.on('error', reject)
    child.stdin?.end(input)
  })
}

/**
 * Run a read-only helper script in the isolated interpreter of the installed Hermes and return its JSON
 * output. Hermes owns that interpreter and its dependency generation. Input goes on stdin, never argv.
 * Rejects on any failure. Callers must not surface the error, which can quote local files.
 */
export async function runHermesHelper(bin, script, input, { cwd, env, signal, timeoutMs, budgetMs = 5000, maxBuffer = 64 * 1024 }) {
  if (signal?.aborted) throw new Error('aborted')
  const deadline = AbortSignal.timeout(Math.min(budgetMs, timeoutMs))
  const options = {
    cwd, env, windowsHide: true, maxBuffer, killSignal: 'SIGKILL',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  }
  const runtime = await jsonOutput(bin, ['--print-runtime-command', '--module', 'hermes_yaml'], options)
  if (!Array.isArray(runtime) || runtime.length !== 4) throw new Error('unsupported runtime')
  const [python, isolated, flag, bootstrap] = runtime
  if (!isAbsolute(python) || isolated !== '-I' || flag !== '-c' || typeof bootstrap !== 'string') throw new Error('unsupported runtime')
  const args = ['-I', '-B', '-c', bootstrap + "\nimport runpy, sys; runpy.run_path(sys.argv[1], run_name='__main__')", script]
  return jsonOutput(python, args, options, input)
}

export async function hermesDefault(bin, bytes, options) {
  if (!bytes?.length || options.signal?.aborted) return
  try {
    // Supply the selected profile snapshot on stdin, never via argv or a CLI dump.
    const pair = await runHermesHelper(bin, helper, bytes, options)
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(v => typeof v === 'string')) return
    const [provider, model] = pair
    if (hermesProviderRows({ [provider]: { models: [model] } })[0]?.[1].length) return pair
  } catch { /* Unsupported runtime, unreadable configuration, timeout or cancellation. */ }
}
