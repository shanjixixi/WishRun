// @tier integration @area engine runtime todos
// Audit B, scripts 2/4/5. Real POSIX process groups, local CLI simulators only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { runDeterministicTestGate } from '../src/core/gate-runner.mjs'
import { createPiRpcProcess } from '../src/harness/pi-rpc/process.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { createStreamJsonAdapter } from '../src/harness/stream-json/adapter.mjs'
import { createHarnessUpdateService } from '../src/harness/update-service.mjs'
import { createSessionRuntime, TERMINAL_CONNECT_EVENTS } from '../src/session-runtime.mjs'
import { createFileGate, waitUntil } from './helpers/deterministic.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const posix = { skip: process.platform === 'win32' && 'POSIX process groups' }
const log = { info() {}, warn() {}, error() {}, debug() {} }
const now = () => Number(process.hrtime.bigint() / 1_000_000n)

// Observe the entire group independently of production code. A zombie cannot hold a pipe or write files.
function members(pgid) {
  const ps = execFileSync('/bin/ps', ['-axo', 'pid=,pgid=,stat='], { encoding: 'utf8' })
  return ps.trim().split('\n').map(line => line.trim().split(/\s+/))
    .filter(([, group, state]) => Number(group) === pgid && !state.startsWith('Z')).map(([pid]) => Number(pid))
}

async function withGroup(run) {
  const root = makeTempRoot('ic-k524-group-')
  const file = name => join(root, name)
  const number = name => Number(readFileSync(file(name), 'utf8'))
  const gate = createFileGate(root, 'helper')
  const group = () => members(number('leader'))
  const drained = (timeoutMs = 2000) => waitUntil(() => !group().length, { timeoutMs, intervalMs: 80, label: 'no live group members' })
  const start = (mode = 'ignore', redirect = '>/dev/null 2>&1') => `
    echo $$ > leader
    ./node "$PWD/helper.cjs" ${mode} ${redirect} &
    echo $! > pid
    ${gate.shWait('', { ready: false })}
  `
  const ready = async () => {
    await gate.waitReleased()
    assert.equal(number('helper.release'), number('leader'), 'the wrapper must lead a private process group')
  }
  const checkGrace = ms => {
    assert.ok(existsSync(file('term')), 'the helper received SIGTERM')
    assert.ok(now() - number('term') >= ms - 100, 'SIGTERM grace was preserved')
  }
  try {
    symlinkSync(process.execPath, file('node'))
    writeFileSync(file('helper.cjs'), `
      const fs = require('node:fs')
      if (process.argv[2] === 'ignore') process.on('SIGTERM', () => {
        fs.writeFileSync('term', String(process.hrtime.bigint() / 1_000_000n))
      })
      const pgid = require('node:child_process').execFileSync('/bin/ps', ['-p', String(process.pid), '-o', 'pgid='])
      fs.writeFileSync('pgid.tmp', pgid)
      fs.renameSync('pgid.tmp', 'helper.release')
      setTimeout(() => process.exit(1), 60000)
    `)
    await run({ root, file, start, group, drained, checkGrace, ready })
  } finally {
    // Never signal the test runner's group, even if the private-group assertion itself failed.
    if (existsSync(file('pid'))) {
      const pgid = number('leader')
      const pid = number('pid')
      const owned = () => {
        let identity
        try { identity = execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'ppid=,lstart=,command='], { encoding: 'utf8' }) }
        catch (err) { if (err.status === 1) return false; throw err }
        return identity.includes('helper.cjs') && identity.includes(basename(root))
      }
      if (owned()) {
        const left = group()
        const target = pgid > 1 && left.includes(pid) && !left.includes(process.pid) ? -pgid : pid
        if (!existsSync(file('term'))) process.kill(target, 'SIGTERM')
        try { await waitUntil(() => !owned(), 250) } catch {
          if (owned()) process.kill(target, 'SIGKILL')
          await waitUntil(() => !owned(), 2000)
        }
      }
    }
    removeTempRoot(root)
  }
}

const graceMs = 650
for (const mode of ['none', 'stderr', 'stdout', 'stop-after-exit', 'idle', 'stop']) {
  test(`A2/A7 stream-json (模拟器): ${mode}`, posix, () => withGroup(async f => {
    const stop = mode.startsWith('stop')
    const redirect = mode === 'stop' ? '>/dev/null 2>&1' : mode === 'stdout' ? '2>/dev/null' : '>/dev/null'
    const script = [
      mode === 'none' ? '' : f.start(mode === 'stderr' ? 'normal' : 'ignore', redirect),
      `echo '{"type":"system","subtype":"init","session_id":"s","model":"m","tools":[],"mcp_servers":[]}'`,
      mode === 'stop' ? 'wait' : mode === 'idle' ? '' :
        `${mode === 'stdout' ? 'printf' : 'echo'} '{"type":"result","subtype":"success","result":"done","is_error":false}'`,
    ]
    writeFileSync(f.file('engine.sh'), script.join('\n'))
    const manifest = {
      id: 'mock-cli', name: 'Mock', version: '1.2.3', description: 'simulator', license_url: 'https://example.invalid/l',
      launch: { command: '/bin/sh', args: ['engine.sh', '{{prompt}}'] },
      _meta: { 'infinite-code': {
        engine: 'mock', vendor: 'mock', protocol: 'stream-json', modes: ['global'], mcp: { transport: 'http', verifyListed: false }, permission: 'allow',
        capabilities: { loadSession: false, resumeSession: false, usage: false, http_mcp: false, interject: false, checkpoint: 'restart', compaction: true },
        timeouts: { initializeMs: 5000, idleMs: mode === 'idle' ? 150 : 5000, exitGraceMs: graceMs },
        streamJson: { dialect: 'claude', prompt: 'arg', versionArgs: ['-c', 'echo 1.2.3'] },
      } },
    }
    let cli
    const frameLog = f.file('frames.jsonl')
    const adapter = createStreamJsonAdapter({ cwd: f.root, log, manifest, frameLog, spawnImpl(command, args, opts) {
      const child = spawn(command, args, opts)
      if (args[0] === 'engine.sh') cli = child
      return child
    } })
    const terminal = []
    const rt = createSessionRuntime({ dataDir: f.file('data'), adapter, log })
    const sid = rt.createSession({ cwd: f.root }).id
    const stream = rt.connect(sid, e => { if (TERMINAL_CONNECT_EVENTS.includes(e.event)) terminal.push(e) })
    try {
      rt.run(sid, 'hi')
      if (mode !== 'none') await f.ready()
      if (mode !== 'stop') await waitUntil(() => cli?.exitCode === 0, 'CLI exit')
      if (stop) {
        assert.deepEqual(await rt.stop(sid), { ok: true, stopped: true })
        const runningAtStop = rt.isRunning(sid)
        await f.drained()
        assert.equal(runningAtStop, false, 'stop returned while the turn was running')
      }
      await waitUntil(() => !rt.isRunning(sid) && terminal.length, { timeoutMs: 2200, label: 'turn settlement after exit' })
      if (!stop && mode !== 'none') await f.drained()
      if (stop || mode === 'idle') f.checkGrace(graceMs)
      assert.deepEqual(terminal.map(e => e.event), [stop ? 'abort.completed' : mode === 'idle' ? 'run.failed' : 'run.completed'])
      if (mode === 'idle') assert.match(terminal[0].error, /idle/)
      else if (!stop) {
        assert.equal(terminal[0].stop_reason, 'end_turn')
        assert.equal(rt.messages(sid).messages.at(-1).content, 'done')
      }
      const frames = readFileSync(frameLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      assert.equal(frames.filter(e => e.dir === 'exit').length, 1, 'a late close must not reprocess exit')
      assert.equal(adapter.sessionTurns(sid).length, 1)
      assert.ok(cli.stdout.destroyed && cli.stderr.destroyed)
      assert.equal(adapter.busySummary().busy, false)
    } finally {
      stream.close()
      await adapter.dispose()
      rt.close()
    }
  }))
}

for (const [mode, rc] of [['timeout-pipe', 124], ['pass', 0], ['timeout', 124], ['abort', 130]]) {
  test(`A6 gate: ${mode}`, posix, () => withGroup(async f => {
    const ac = new AbortController()
    const command = f.start(rc ? 'ignore' : 'normal', mode === 'timeout-pipe' ? '' : undefined) + (rc ? 'wait' : 'exit 0')
    const gate = runDeterministicTestGate({ command, cwd: f.root, todoNumber: 524, signal: ac.signal, timeoutMs: rc === 124 ? 1500 : 15000 })
    try {
      await f.ready()
      if (mode === 'abort') ac.abort()
      const result = await gate
      const left = f.group()
      assert.equal(result.executed, true)
      assert.equal(result.exitCode, rc)
      await f.drained()
      assert.deepEqual(left, [], 'the gate must drain its group before returning')
      if (rc) f.checkGrace(1500)
    } finally {
      ac.abort()
      await gate
    }
  }))
}

for (const mode of ['normal', 'ignore']) {
  test(`A7 update timeout (模拟器): ${mode}`, posix, () => withGroup(async f => {
    writeFileSync(f.file('kimi'), `#!/bin/sh
# kimi-version: 1.0.0
if [ "$1" != upgrade ]; then echo 'kimi 1.0.0'; exit 0; fi
cd "$HOME" || exit 1
${f.start(mode)}
wait
`, { mode: 0o755 })
    // Keep macOS's first execution scan of a new script outside the simulated upgrade timeout.
    execFileSync(f.file('kimi'), ['--version'])
    let atUnlock
    const service = createHarnessUpdateService({
      registry: createHarnessRegistry({ log }), getAdapter: () => ({}), log,
      home: f.root, env: { PATH: f.root + ':/usr/bin:/bin', HOME: f.root }, commandTimeoutMs: 1500,
      onLockReleased() { atUnlock = f.group() },
    })
    try {
      const { update } = await service.updateHarness({ id: 'kimi-acp', wait: true })
      assert.equal(update.state, 'failed')
      assert.match(update.error, /超时/)
      await f.ready()
      await f.drained(3600)
      assert.deepEqual(atUnlock, [], 'update lock released with live installer')
      if (mode === 'ignore') f.checkGrace(3000)
    } finally { service.dispose() }
  }))
}

test('A7 Pi terminate (模拟器): leader exits on SIGTERM, helper ignores it', posix, () => withGroup(async f => {
  const pi = createPiRpcProcess({
    id: 'mock', command: '/bin/sh', args: ['-c', f.start() + 'wait'], cwd: f.root,
    env: { PATH: '/usr/bin:/bin' }, log, onFrame() {},
  })
  try {
    await f.ready()
    assert.equal(await pi.terminate(graceMs), true)
    await f.drained()
    f.checkGrace(graceMs)
  } finally { await pi.terminate(graceMs) }
}))
