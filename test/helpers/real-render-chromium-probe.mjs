import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { launchChromium, stop } from './real-render.mjs'
import { sweepTemp } from '../../src/core/hygiene.mjs'
import { readTempRegistry } from '../../src/shared/temp-registry.mjs'
import { makeTempRoot } from './temp-dir.mjs'

const freePort = () => new Promise((resolve, reject) => {
  const server = createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const value = server.address().port
    server.close(err => err ? reject(err) : resolve(value))
  })
})

const fakeBinary = (root, mode, extraEnv = {}) => {
  const marker = join(root, `${mode}.signals`)
  const binary = join(root, `fake-${mode}`)
  const sourceFile = fileURLToPath(new URL('./fake-chromium.cjs', import.meta.url))
  const extra = Object.entries(extraEnv).map(([k, v]) => `process.env.${k}=${JSON.stringify(v)}\n`).join('')
  writeFileSync(binary, `#!/usr/bin/env node\nprocess.env.IC_FAKE_CHROMIUM_MODE=${JSON.stringify(mode)}\nprocess.env.IC_FAKE_CHROMIUM_MARKER=${JSON.stringify(marker)}\n${extra}require(${JSON.stringify(sourceFile)})\n`, { mode: 0o755 })
  chmodSync(binary, 0o755)
  return { binary, marker }
}

export async function runLaunchChromiumHookProbe() {
  const root = makeTempRoot('ic-launch-chromium-probe-')
  try {
    const ok = fakeBinary(root, 'success')
    const browser = await launchChromium({ binary: ok.binary, debugPort: await freePort(), userDataDir: join(root, 'profile-ok') })
    assert.equal(browser.proc.gracefulStop, true)
    assert.equal(browser.proc.processGroup, process.platform !== 'win32')
    await stop(browser.proc, 'SIGKILL')
    assert.equal(browser.proc.signalCode, null)
    assert.equal(readFileSync(ok.marker, 'utf8'), 'SIGTERM')

    const failing = fakeBinary(root, 'failure')
    await assert.rejects(launchChromium({ binary: failing.binary, debugPort: await freePort(), userDataDir: join(root, 'profile-fail') }), /timed out after 25000ms waiting for chromium/)
    assert.equal(readFileSync(failing.marker, 'utf8'), 'SIGTERM\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/** launchChromium starts the browser muted: page audio (e.g. the notification chime that a simulated click unlocks)
 *  must never reach the host's speakers. The fake records the switches it was started with. */
export async function runLaunchChromiumMuteAudioProbe() {
  const root = makeTempRoot('ic-launch-chromium-args-probe-')
  const argvFile = join(root, 'argv.json')
  const ok = fakeBinary(root, 'success', { IC_FAKE_CHROMIUM_ARGV: argvFile })
  let browser
  try {
    browser = await launchChromium({ binary: ok.binary, debugPort: await freePort(), userDataDir: join(root, 'profile') })
    const argv = JSON.parse(readFileSync(argvFile, 'utf8'))
    assert.ok(argv.includes('--headless=new'), `not a headless launch: ${argv.join(' ')}`)
    assert.ok(argv.includes('--mute-audio'), `headless Chromium must be started with --mute-audio: ${argv.join(' ')}`)
  } finally {
    if (browser) await stop(browser.proc)
    rmSync(root, { recursive: true, force: true })
  }
}

/** #150: launchChromium registers the browser's own process-singleton dir (found through <profile>/SingletonSocket)
 *  under the browser pid; the hygiene sweep keeps it while the browser runs, and stop() removes the leftover once the
 *  browser has exited (the fake, like a killed Chromium, never removes it itself). */
export async function runChromeSingletonProbe() {
  const root = realpathSync(makeTempRoot('ic-chrome-singleton-probe-'))
  const systemTemp = join(root, 'system-temp')
  mkdirSync(systemTemp)
  const singleton = join(systemTemp, 'com.google.chrome.for.testing.AbC123')
  const ok = fakeBinary(root, 'success', { IC_FAKE_CHROMIUM_SINGLETON: singleton })
  let browser
  try {
    browser = await launchChromium({ binary: ok.binary, debugPort: await freePort(), userDataDir: join(root, 'profile'), tempRoots: [systemTemp] })
    const entries = readTempRegistry(systemTemp)
    assert.equal(entries.length, 1, 'one registry entry')
    assert.equal(entries[0].valid, true)
    assert.equal(entries[0].entry.kind, 'chrome-singleton')
    assert.equal(entries[0].entry.path, singleton)
    assert.equal(entries[0].entry.pid, browser.proc.pid, 'owned by the browser pid')
    const live = await sweepTemp({ roots: [systemTemp], now: Date.now() + 60 * 60 * 1000, registeredMinAgeMs: 0 })
    assert.deepEqual(live.skipped.map(s => [s.name, s.reason]), [['com.google.chrome.for.testing.AbC123', 'active-pid']])
    assert.equal(live.removed.length, 0)
    assert.ok(existsSync(singleton), 'kept while the browser runs')
    await stop(browser.proc)
    assert.equal(readFileSync(ok.marker, 'utf8'), 'SIGTERM')
    assert.equal(browser.proc.chromeSingletonCleanup?.removed, true)
    assert.equal(existsSync(singleton), false, 'leftover singleton dir removed after the browser exited')
    assert.equal(readTempRegistry(systemTemp).length, 0, 'registry entry dropped')
  } finally {
    if (browser) await stop(browser.proc)
    rmSync(root, { recursive: true, force: true })
  }
}

/** #150: a SingletonSocket that points outside the allowed temp roots is neither registered nor removed. */
export async function runChromeSingletonOutsideProbe() {
  const root = realpathSync(makeTempRoot('ic-chrome-outside-probe-'))
  const systemTemp = join(root, 'system-temp')
  const elsewhere = join(root, 'elsewhere')
  mkdirSync(systemTemp)
  mkdirSync(elsewhere)
  const singleton = join(elsewhere, 'com.google.chrome.for.testing.Out123')
  const ok = fakeBinary(root, 'success', { IC_FAKE_CHROMIUM_SINGLETON: singleton })
  let browser
  try {
    browser = await launchChromium({ binary: ok.binary, debugPort: await freePort(), userDataDir: join(root, 'profile'), tempRoots: [systemTemp] })
    assert.deepEqual(browser.proc.chromeSingletonCleanup, { name: 'com.google.chrome.for.testing.Out123', reason: 'outside-temp-root' })
    assert.equal(readTempRegistry(elsewhere).length, 0, 'nothing registered next to the foreign dir')
    assert.equal(readTempRegistry(systemTemp).length, 0)
    await stop(browser.proc)
    assert.equal(readFileSync(ok.marker, 'utf8'), 'SIGTERM')
    assert.ok(existsSync(join(singleton, 'SingletonSocket')), 'the dir outside the temp roots is left alone')
  } finally {
    if (browser) await stop(browser.proc)
    rmSync(root, { recursive: true, force: true })
  }
}

/** #150: when the leftover cannot be removed, the registration stays (the sweep can reclaim it) and the failure is
 *  recorded on the process. */
export async function runChromeSingletonRemoveFailureProbe() {
  const root = realpathSync(makeTempRoot('ic-chrome-rmfail-probe-'))
  const systemTemp = join(root, 'system-temp')
  mkdirSync(systemTemp)
  const singleton = join(systemTemp, 'com.google.chrome.for.testing.Rmf123')
  const locked = join(singleton, 'locked')
  const ok = fakeBinary(root, 'success', { IC_FAKE_CHROMIUM_SINGLETON: singleton })
  let browser
  try {
    browser = await launchChromium({ binary: ok.binary, debugPort: await freePort(), userDataDir: join(root, 'profile'), tempRoots: [systemTemp] })
    mkdirSync(locked)
    writeFileSync(join(locked, 'held'), 'x')
    chmodSync(locked, 0o500)
    await stop(browser.proc)
    assert.equal(readFileSync(ok.marker, 'utf8'), 'SIGTERM')
    assert.equal(browser.proc.chromeSingletonCleanup?.reason, 'remove-failed')
    assert.ok(existsSync(singleton), 'still there')
    const entries = readTempRegistry(systemTemp)
    assert.equal(entries.length, 1, 'registration kept for the sweep')
    assert.equal(entries[0].entry.path, singleton)
  } finally {
    if (browser) await stop(browser.proc)
    try { chmodSync(locked, 0o700) } catch {}
    rmSync(root, { recursive: true, force: true })
  }
}
