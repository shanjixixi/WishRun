// Shared by doctor, discovery and both harness families. Never let cmd.exe interpret a prompt or MCP JSON.
import { execFile, spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { basename, dirname, posix, resolve, win32 } from 'node:path'

export function pathDirs(env, platform = process.platform) {
  const windows = platform === 'win32'
  const value = env.PATH ?? (windows ? env.Path ?? env.path ?? '' : '')
  return String(value).split(windows ? win32.delimiter : posix.delimiter)
    .map(dir => windows ? dir.trim().replace(/^"(.*)"$/, '$1') : dir).filter(Boolean)
}

function extensions(cmd, env) {
  if (/\.(?:com|exe|cmd|bat)$/i.test(cmd)) return ['']
  // npm installs an extensionless POSIX script beside the Windows launcher. Never select it first.
  const configured = String(env.PATHEXT ?? env.PathExt ?? '').toLowerCase().split(';')
  const supported = ['.exe', '.com', '.cmd', '.bat']
  return [...new Set([...configured.filter(ext => supported.includes(ext)), ...supported])]
}

export function findExecutable(command, env = process.env, platform = process.platform, {
  cwd = process.cwd(), dirs = pathDirs(env, platform), requireMode = true,
} = {}) {
  const cmd = String(command || '').trim()
  if (!cmd) return null
  const windows = platform === 'win32'
  const suffixes = windows ? extensions(cmd, env) : ['']
  const explicit = cmd.includes('/') || (windows && cmd.includes('\\'))
  for (const dir of explicit ? [''] : dirs) {
    const base = resolve(cwd, dir, cmd)
    for (const ext of suffixes) {
      try {
        const st = statSync(base + ext)
        if (st.isFile() && (windows || !requireMode || (st.mode & 0o111))) return base + ext
      } catch {}
    }
  }
  return null
}

// Recognise the standard npm cmd-shim and the npx.cmd shipped with Node. Run their JS entry point
// directly, preserving arbitrary argv (including multiline prompts) and avoiding cmd's 8191-char limit.
function npmEntry(file) {
  if (statSync(file).size > 64 * 1024) return null
  const script = readFileSync(file, 'utf8')
  const shim = /"%_prog%"\s+"%dp0%[\\/]([^"\r\n%]+)"\s+%\*\s*$/i.exec(script)
  let target
  if (shim && /SET "_prog=node"/i.test(script)) target = shim[1]
  else if (/^np[mx]\.cmd$/i.test(basename(file)) && /"%NODE_EXE%"\s+"%NP[MX]_CLI_JS%"\s+%\*/i.test(script)) {
    target = 'node_modules/npm/bin/' + basename(file).slice(0, 3).toLowerCase() + '-cli.js'
  }
  if (!target) return null
  const entry = resolve(dirname(file), ...target.split(/[\\/]/))
  return statSync(entry, { throwIfNoEntry: false })?.isFile() ? entry : null
}

export function cliInvocation(command, args, options = {}, platform = process.platform) {
  if (platform !== 'win32') return [command, args, options]
  const env = options.env ?? process.env
  const file = findExecutable(command, env, platform, { cwd: options.cwd })
  if (!file) throw new Error(`spawn ${command} ENOENT`)
  const opts = { ...options, windowsHide: true, shell: false }
  if (!/\.(cmd|bat)$/i.test(file)) return [file, args, opts]
  const entry = npmEntry(file)
  if (entry) return [process.execPath, [entry, ...args], opts]

  // Unknown batch wrappers may re-expand %* or strip quotes. Refuse unsafe arguments, even quoted.
  if (/["\x00-\x1f%!^&|<>]/.test(file) || args.some(arg => !/^[\w .@:/=,+\\-]*$/u.test(arg) || arg.endsWith('\\'))) {
    throw new Error('Windows 批处理入口无法安全传递这些参数，请改用原生 .exe 或 Node.js 入口')
  }
  const line = [file, ...args].map(value => `"${value}"`).join(' ')
  if (line.length > 8100) throw new Error('Windows 批处理参数过长，请改用原生 .exe 或 Node.js 入口')
  return [windowsShell(), ['/d', '/v:off', '/s', '/c', `"${line}"`], { ...opts, windowsVerbatimArguments: true }]
}

const systemTool = name => win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name)
export const windowsShell = () => systemTool('cmd.exe')

export function spawnCli(command, args, options) {
  return spawn(...cliInvocation(command, args, options))
}

export function killTree(child, signal, { platform = process.platform, group = true, run = execFile } = {}) {
  if (!child?.pid) return
  const direct = () => { try { child.kill(signal) } catch {} }
  if (platform !== 'win32') {
    if (group) {
      try { process.kill(-child.pid, signal); return } catch {}
    }
    return direct()
  }
  // Killing the wrapper first loses the parent PID that taskkill needs to traverse descendants.
  const alive = () => child.exitCode == null && child.signalCode == null
  if (!alive()) return
  try {
    run(systemTool('taskkill.exe'), ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, timeout: 2500 },
      err => { if (err && alive()) direct() })
  } catch { direct() }
}

// execFile's built-in timeout and AbortSignal terminate only the wrapper on Windows.
export function execCli(command, args, options, callback) {
  if (process.platform !== 'win32') return execFile(command, args, options, callback)
  const { timeout, signal, ...rest } = options
  let timer, failure
  const child = execFile(...cliInvocation(command, args, rest), (err, stdout, stderr) => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    callback(failure || err, stdout, stderr)
  })
  function stop(message) {
    if (failure) return
    failure = new Error(message)
    killTree(child, 'SIGKILL')
    // A wrapper may have exited while descendants still hold its inherited handles.
    child.stdout?.destroy()
    child.stderr?.destroy()
  }
  const abort = () => stop('discovery aborted')
  if (timeout) timer = setTimeout(() => stop(`CLI timed out after ${timeout} ms`), timeout)
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  return child
}
