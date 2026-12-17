#!/usr/bin/env node
// Replay recorded ACP frames through mapSessionUpdate and compare, frame by frame, with the implementation at a
// baseline git ref (default bb62240, the last commit before K6-1 moved the mapper out of src/adapters/hermes-acp.mjs).
//
//   node scripts/replay-map-update.mjs [--baseline <ref>] [--write-golden <path>] [frames.jsonl ...]
//
// The baseline is the real old code, extracted with `git archive` into a scratch dir and imported from there —
// no copy of it lives in this repo. Exit status: 0 when every frame of every *strict* file maps equally, 1 otherwise.
// A file is strict unless prefixed with `info:` (used for frame sets that contain kinds K6-1 newly maps).
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import { makeRegisteredTemp } from '../src/shared/temp-registry.mjs'

const root = resolve(new URL('..', import.meta.url).pathname)
const argv = process.argv.slice(2)
let baseline = 'bb62240'
let writeGolden = null
const files = []
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--baseline') baseline = argv[++i]
  else if (argv[i] === '--write-golden') writeGolden = argv[++i]
  else files.push(argv[i])
}
if (!files.length) files.push('evidence/acp-frames.jsonl')

// #150: registered (this process as holder) so a killed run leaves a dir the hygiene sweep can reclaim.
const scratch = makeRegisteredTemp('ic-replay-map-update-', { base: process.env.TMPDIR || tmpdir(), worktree: root })
try {
  const tar = execFileSync('git', ['-C', root, 'archive', baseline, 'src', 'package.json'], { maxBuffer: 64 * 1024 * 1024 })
  execFileSync('tar', ['-x', '-C', scratch], { input: tar })
  const sha = execFileSync('git', ['-C', root, 'rev-parse', '--short', baseline], { encoding: 'utf8' }).trim()
  const before = (await import(pathToFileURL(join(scratch, 'src/adapters/hermes-acp.mjs')).href)).mapSessionUpdate
  const after = (await import(pathToFileURL(join(root, 'src/harness/acp/map-update.mjs')).href)).mapSessionUpdate
  console.log(`baseline ${baseline} (${sha}): src/adapters/hermes-acp.mjs#mapSessionUpdate`)
  console.log('current  : src/harness/acp/map-update.mjs#mapSessionUpdate')

  let strictFailures = 0
  const golden = []
  for (const spec of files) {
    const info = spec.startsWith('info:')
    const file = resolve(root, info ? spec.slice(5) : spec)
    const rel = relative(root, file)
    const lines = readFileSync(file, 'utf8').split('\n')
    let compared = 0
    let equal = 0
    const diffKinds = {}
    console.log(`\n== ${rel}${info ? ' (informational)' : ' (strict)'}`)
    lines.forEach((line, i) => {
      if (!line.trim()) return
      let row
      try { row = JSON.parse(line) } catch { return }
      const frame = row.frame || row
      if (frame?.method !== 'session/update') return
      const update = frame.params?.update
      const a = before(update)
      const b = after(update)
      const same = isDeepStrictEqual(a, b)
      compared++
      if (same) equal++
      else diffKinds[update?.sessionUpdate] = (diffKinds[update?.sessionUpdate] || 0) + 1
      if (!info) {
        const kind = String(update?.sessionUpdate)
        const status = update?.status ? `/${update.status}` : ''
        console.log(`${rel}:${i + 1} ${kind}${status} ${same ? 'EQUAL' : 'DIFF'} ${JSON.stringify(b)}${same ? '' : ` (baseline ${JSON.stringify(a)})`}`)
        golden.push({ file: rel, line: i + 1, sessionUpdate: kind, events: a })
      }
    })
    console.log(`-- ${rel}: ${equal}/${compared} equal${Object.keys(diffKinds).length ? `, differing kinds ${JSON.stringify(diffKinds)}` : ''}`)
    if (!info && equal !== compared) strictFailures++
  }
  if (writeGolden) {
    writeFileSync(resolve(root, writeGolden), JSON.stringify({ baseline: sha, generatedBy: 'scripts/replay-map-update.mjs', frames: golden }, null, 2) + '\n')
    console.log(`\ngolden (baseline output) written to ${writeGolden}`)
  }
  console.log(`\nresult: ${strictFailures ? `FAIL (${strictFailures} strict file(s) differ)` : 'PASS (strict files equal frame by frame)'}`)
  process.exitCode = strictFailures ? 1 : 0
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
