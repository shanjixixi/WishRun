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

export async function hermesDefault(bin, bytes, { cwd, env, signal, timeoutMs }) {
  if (!bytes?.length || signal?.aborted) return
  const deadline = AbortSignal.timeout(Math.min(5000, timeoutMs))
  const options = {
    cwd, env, windowsHide: true, maxBuffer: 64 * 1024, killSignal: 'SIGKILL',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  }
  try {
    // Hermes owns its isolated interpreter and dependency generation. Supply
    // the selected profile snapshot on stdin, never via argv or a CLI dump.
    const runtime = await jsonOutput(bin, ['--print-runtime-command', '--module', 'hermes_yaml'], options)
    if (!Array.isArray(runtime) || runtime.length !== 4) return
    const [python, isolated, flag, bootstrap] = runtime
    if (!isAbsolute(python) || isolated !== '-I' || flag !== '-c' || typeof bootstrap !== 'string') return
    const args = ['-I', '-B', '-c', bootstrap + "\nimport runpy, sys; runpy.run_path(sys.argv[1], run_name='__main__')", helper]
    const pair = await jsonOutput(python, args, options, bytes)
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(v => typeof v === 'string')) return
    const [provider, model] = pair
    if (hermesProviderRows({ [provider]: { models: [model] } })[0]?.[1].length) return pair
  } catch { /* Unsupported runtime, unreadable configuration, timeout or cancellation. */ }
}
