import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createAcpAdapter, evaluatePermissionPolicy } from '../src/harness/acp/adapter.mjs'

const options = [
  { kind: 'allow_once', optionId: 'yes', name: 'Reject' },
  { kind: 'reject_once', optionId: 'no', name: 'Allow' },
]

// Drive the adapter's ACP callbacks with distinct kernel and wire session IDs.
function harness(t, ...sessionIds) {
  let client
  const decisions = []
  const adapter = createAcpAdapter({
    manifest: {
      id: 'fake-acp', launch: { command: process.execPath },
      _meta: { 'infinite-code': { mcp: { transport: 'stdio' }, permission: 'allow' } },
    },
    log: {},
    clientFactory(handlers) {
      client = handlers
      return {
        async start() {}, async initialize() { return {} }, notify() {}, async dispose() {},
        async request(method) {
          if (method === 'session/prompt') return { stopReason: 'end_turn' }
          assert.equal(method, 'session/new')
          return { sessionId: sessionIds.shift() }
        },
      }
    },
  })
  t.after(() => adapter.dispose())
  adapter.onUpdate(e => {
    if (e.type === 'status' && e.message.startsWith('permission ')) decisions.push(e.message)
  })
  return {
    adapter, decisions,
    get client() { return client },
    open: (sessionId, sessionRole = 'reviewer') => adapter.createSession({ sessionId, sessionRole }),
    update: (sessionId, update) => client.onNotification('session/update', { sessionId, update }),
    async ask(sessionId, toolCall, choices = options) {
      const { outcome } = await client.onRequest('session/request_permission', { sessionId, toolCall, options: choices })
      return outcome.optionId ?? outcome.outcome
    },
  }
}

test('ACP: Devin replay recovers both tool titles and rejects both sparse requests in review', async t => {
  const file = new URL('./fixtures/recorded/harness-frames/devin-acp.jsonl', import.meta.url)
  const rows = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const requests = rows.filter(r => r.frame.method === 'session/request_permission')
  const recorded = requests.map(({ frame }) => rows.find(r => r.dir === 'client->agent' && r.frame.id === frame.id))
  assert.deepEqual(recorded.map(r => r.frame.result.outcome.optionId), ['allow_once', 'allow_once'])

  const h = harness(t, requests[0].frame.params.sessionId)
  await h.open('review')
  const replies = []
  for (const { dir, frame } of rows) {
    if (dir !== 'agent->client') continue
    if (frame.method === 'session/update') h.client.onNotification(frame.method, frame.params)
    if (frame.method === 'session/request_permission') {
      assert.deepEqual(Object.keys(frame.params.toolCall).sort(), ['_meta', 'toolCallId'])
      replies.push((await h.client.onRequest(frame.method, frame.params)).outcome.optionId)
    }
  }
  assert.deepEqual(replies, ['reject_once', 'reject_once'])
  assert.match(h.decisions[0], /Calling whoami from k6_stdio$/)
  assert.match(h.decisions[1], /Calling whoami from k6_http$/)
})

test('ACP: only reviewers fail closed on unknown kinds, regardless of a reassuring title or option name', async t => {
  for (const kind of [undefined, null, '', ' ', 'other', 'unrecognized', ['read']]) {
    const toolCall = { kind, title: 'Read README.md', name: 'read_file' }
    for (const sessionRole of ['reviewer', 'builder', 'chief']) {
      const { effectivePolicy } = evaluatePermissionPolicy({ sessionRole, toolCall })
      assert.equal(effectivePolicy, sessionRole === 'reviewer' ? 'reject' : 'allow')
      assert.equal(evaluatePermissionPolicy({ sessionRole, policy: 'reject', toolCall }).effectivePolicy, 'reject')
    }
  }
  const h = harness(t, 's')
  await h.open('review')
  assert.equal(await h.ask('s', { toolCallId: 'x', title: 'Read' }, [options[0]]), 'cancelled')
  assert.equal(await h.ask('s', { toolCallId: 'x', kind: 'execute', title: 'git status' }), 'no')
})

test('ACP: sparse updates inherit fields, and both notifications and requests can supply new ones', async t => {
  const h = harness(t, 's')
  await h.open('review')
  const call = { toolCallId: 'a' }
  h.update('s', { sessionUpdate: 'tool_call', ...call, title: 'Inspect file' })
  assert.equal(await h.ask('s', call), 'no')
  h.update('s', { sessionUpdate: 'tool_call_update', ...call, kind: 'search' })
  assert.equal(await h.ask('s', call), 'yes')
  assert.match(h.decisions.at(-1), /Inspect file$/)

  h.update('s', { sessionUpdate: 'tool_call', ...call, kind: 'read', title: 'Read file' })
  h.update('s', { sessionUpdate: 'tool_call_update', ...call })
  assert.equal(await h.ask('s', call), 'yes')
  assert.match(h.decisions.at(-1), /Read file$/)

  h.update('s', { sessionUpdate: 'tool_call_update', ...call, kind: 'execute', title: 'Shell' })
  h.update('s', { sessionUpdate: 'tool_call_update', ...call, rawInput: { command: 'git status' } })
  assert.equal(await h.ask('s', call), 'yes')
  assert.match(h.decisions.at(-1), /Shell$/)
  assert.equal(await h.ask('s', { ...call, rawInput: { command: 'git commit' } }), 'no')
  assert.equal(await h.ask('s', call), 'no')
  h.update('s', { sessionUpdate: 'tool_call_update', ...call, rawInput: { command: 'git diff' } })
  assert.equal(await h.ask('s', call), 'yes')
  assert.equal(await h.ask('s', { ...call, kind: 'edit' }), 'no')
})

test('ACP: builder keeps the subagent ban across deltas, a fresh tool_call resets the same ID', async t => {
  const h = harness(t, 's')
  await h.open('build', 'builder')
  const call = { toolCallId: 'a' }
  h.update('s', { sessionUpdate: 'tool_call', ...call, name: 'spawn_subagent' })
  h.update('s', { sessionUpdate: 'tool_call_update', ...call, kind: 'edit' })
  assert.equal(await h.ask('s', call), 'no')
  h.update('s', { sessionUpdate: 'tool_call', ...call, kind: 'edit' })
  assert.equal(await h.ask('s', call), 'yes')
})

test('ACP: permission state is isolated by session and released on completion, discard and client exit', async t => {
  const h = harness(t, 'a', 'b', 'a', 'b')
  await h.open('first')
  await h.open('second')
  const call = { toolCallId: 'shared' }
  const read = { sessionUpdate: 'tool_call', ...call, kind: 'read' }
  h.update('a', read)
  h.update('b', { ...read, kind: 'edit' })
  assert.equal(await h.ask('a', call), 'yes')
  assert.equal(await h.ask('b', call), 'no')
  for (const status of ['completed', 'failed']) {
    h.update('b', read)
    h.update('b', { sessionUpdate: 'tool_call_update', ...call, status })
    assert.equal(await h.ask('b', call), 'no')
  }
  h.adapter.discardSession('first')
  assert.equal(await h.ask('a', call), 'cancelled')
  await h.open('replacement')
  assert.equal(await h.ask('a', call), 'no')
  h.update('b', read)
  const old = h.client
  old.onExit(new Error('restart'))
  await h.open('second')
  old.onNotification('session/update', { sessionId: 'b', update: read })
  const late = await old.onRequest('session/request_permission', { sessionId: 'b', toolCall: read, options })
  assert.equal(late.outcome.outcome, 'cancelled')
  assert.equal(await h.ask('b', call), 'no')
})

test('ACP: an unfinished call cannot grant permission in a later turn', async t => {
  const h = harness(t, 's')
  await h.open('review')
  const call = { toolCallId: 'a' }
  for (const turn of [() => h.adapter.prompt('review', 'review'), () => h.adapter.compact('review')]) {
    h.update('s', { sessionUpdate: 'tool_call', ...call, kind: 'read' })
    assert.equal(await h.ask('s', call), 'yes')
    await turn()
    assert.equal(await h.ask('s', call), 'no')
  }
})
