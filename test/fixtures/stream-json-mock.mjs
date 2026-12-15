#!/usr/bin/env node
// Minimal stream-json CLI SIMULATOR for #65 parser/adapter tests. It is NOT a real harness: every line it prints
// is scripted below so tests can hit the boundaries a real CLI produces (chunk-split lines, a UTF-8 character cut in
// half, log lines mixed in, blank lines, CRLF, a giant line, a trailing line without newline, early exit, silence,
// SIGTERM ignored). Real-CLI evidence lives in evidence/k65/ and is labelled separately.
//
// Usage: stream-json-mock.mjs --scenario <name> [--argv-file <path>] [prompt]
//        stream-json-mock.mjs --version
// The prompt is the last positional argument, or stdin when there is none (stdin mode).
import { writeFileSync } from 'node:fs'

const argv = process.argv.slice(2)
if (argv.includes('--version')) {
  if (process.env.MOCK_VERSION_FAIL === '1') { process.stderr.write('mock: cannot start\n'); process.exit(2) }
  process.stdout.write('mock-cli 9.8.7 (simulator)\n')
  process.exit(0)
}
const opt = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
const scenario = opt('--scenario') || 'ok'
const argvFile = opt('--argv-file')
const known = new Set(['--scenario', '--argv-file'])
const positional = []
for (let i = 0; i < argv.length; i += 1) {
  if (known.has(argv[i])) { i += 1; continue }
  if (argv[i].startsWith('--')) continue
  positional.push(argv[i])
}

const sleep = ms => new Promise(r => setTimeout(r, ms))
const out = s => new Promise(r => process.stdout.write(s, r))
const line = o => out(JSON.stringify(o) + '\n')

async function readStdin() {
  if (positional.length) return positional[positional.length - 1]
  let s = ''
  for await (const c of process.stdin) s += c
  return s
}

const init = { type: 'system', subtype: 'init', session_id: 'mock-sess-1', model: 'mock-model-1', tools: ['Bash'], mcp_servers: [] }
const result = (text, extra = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 11, output_tokens: 7 }, ...extra })

const scenarios = {
  // Everything a well-behaved claude-dialect CLI does, with hostile chunking.
  async ok(prompt) {
    await out('npm warn some log line before the stream starts\n') // non-JSON log
    await line(init)
    await out('\n\r\n') // blank lines, one CRLF
    const delta = JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好，' } } }) + '\n'
    // cut the line in the middle of the 3-byte UTF-8 "你" (half line + half character)
    const buf = Buffer.from(delta, 'utf8')
    const cut = buf.indexOf(Buffer.from('你', 'utf8')) + 1
    await out(buf.subarray(0, cut)); await sleep(20); await out(buf.subarray(cut))
    await out(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'world' } } }) + '\r\n') // CRLF
    await line({ type: 'assistant', message: { content: [{ type: 'text', text: '你好，world' }] } }) // already streamed → skipped
    await line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo hi' } }] } })
    await out('[1,2,3]\n') // JSON but not an object → text
    await line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'hi', is_error: false }] } })
    await line({ type: 'assistant', message: { content: [{ type: 'text', text: `echo:${prompt.length}` }] } })
    await out(JSON.stringify(result('done'))) // trailing line WITHOUT newline, then exit
  },
  async echo(prompt) {
    await line(init)
    await line({ type: 'assistant', message: { content: [{ type: 'text', text: `ECHO<${prompt.split('\n').pop()}>` }] } })
    await line(result('ok'))
  },
  async oversize() {
    await line(init)
    await out(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(200000) }] } }) + '\n')
    await line({ type: 'assistant', message: { content: [{ type: 'text', text: 'after-giant' }] } })
    await line(result('after-giant'))
  },
  async 'early-exit'() {
    await line(init)
    await line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial' } } })
    process.stderr.write('fatal: simulated crash in the middle of the turn\n')
    process.exit(3)
  },
  async 'error-result'() {
    await line(init)
    await line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Failed to authenticate. API Error: 401 Invalid API key' }] } })
    await line({ type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate. API Error: 401 Invalid API key' })
    process.exit(1)
  },
  async 'not-logged-in'() {
    process.stderr.write('Error: Authentication required. Please run \'agent login\' first.\n')
    process.exit(1)
  },
  async exit127() {
    process.stderr.write('sh: mock-tool: command not found\n')
    process.exit(127)
  },
  async silent() { await sleep(600000) },
  async stall() { await line(init); await sleep(600000) },
  async slow() {
    await line(init)
    for (let i = 0; ; i += 1) { await line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: `.${i}` } } }); await sleep(50) }
  },
  async 'ignore-term'() {
    process.on('SIGTERM', () => {}) // a CLI that ignores SIGTERM: only SIGKILL ends it
    await line(init)
    for (;;) { await line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '.' } } }); await sleep(50) }
  },
  async 'no-result'() { await line(init); await line({ type: 'assistant', message: { content: [{ type: 'text', text: 'bye' }] } }) },
}

const prompt = await readStdin()
if (argvFile) writeFileSync(argvFile, JSON.stringify({ argv, prompt, pid: process.pid }))
const fn = scenarios[scenario]
if (!fn) { process.stderr.write(`unknown scenario ${scenario}\n`); process.exit(64) }
await fn(prompt)
