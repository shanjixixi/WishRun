// hermes-acp: after a reply was already streamed, the Hermes gateway can re-send "💭 reasoning block + the same reply"
// as one more agent_message_chunk. src/harness/acp/hermes-reasoning-tail.mjs drops that tail frame (or cuts it to the
// unstreamed suffix); the adapter applies it to hermes-acp only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  HERMES_REASONING_CODE_RE, HERMES_REASONING_QUOTE_RE, filterHermesReasoningTail, isHermesAcpManifest,
  newReasoningTailState, stripHermesReasoningBlock,
} from '../src/harness/acp/hermes-reasoning-tail.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'

const msg = (text, messageId = 'm1') => ({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } })
const thought = text => ({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } })
const toolCall = id => ({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Read', status: 'pending' })
const toolDone = id => ({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', content: [] })

const REPLY = '结论：两个分支都已合并 ✅\n\n- **阻塞**：无。\n- **后续**：无需人工处理。'
const ZH_CODE = `\n\n💭 **推理：**\n\`\`\`\nVerifying a merged commit before reporting.\nAll checks green.\n\`\`\`\n\n${REPLY}`
const EN_CODE = `\n\n💭 **Reasoning:**\n\`\`\`text\nChecking the queue.\n\`\`\`\n\n${REPLY}`
const QUOTE = `💭 **推理：**\n> 先核对分支\n> 再汇报\n\n${REPLY}`
const SUBTEXT = `💭 **Reasoning:**\n-# checking the queue\n-# then reporting\n${REPLY}`

/** Stream `text` as several chunks, then run `tail` through the same state; returns what got out. */
function run(chunks, state = newReasoningTailState()) {
  const out = []
  for (const u of chunks) {
    const r = filterHermesReasoningTail(state, u)
    if (r && r.sessionUpdate === 'agent_message_chunk') out.push(r.content.text)
  }
  return out.join('')
}
const streamOf = (text, messageId = 'm1') => [...text.matchAll(/[\s\S]{1,7}/g)].map(x => msg(x[0], messageId))

test('regexes: Chinese/English fenced block and blockquote/subtext blocks are recognised', () => {
  assert.ok(HERMES_REASONING_CODE_RE.test(ZH_CODE))
  assert.ok(HERMES_REASONING_CODE_RE.test(EN_CODE))
  assert.ok(HERMES_REASONING_QUOTE_RE.test(QUOTE))
  assert.ok(HERMES_REASONING_QUOTE_RE.test(SUBTEXT))
  for (const s of [ZH_CODE, EN_CODE, QUOTE, SUBTEXT]) assert.equal(stripHermesReasoningBlock(s).trim(), REPLY)
  assert.equal(stripHermesReasoningBlock('正文里提到 💭 **推理：** 这个前缀'), null)
  assert.equal(stripHermesReasoningBlock(REPLY), null)
})

test('Chinese fenced block + identical reply after streaming → whole tail frame dropped', () => {
  assert.equal(run([...streamOf(REPLY), msg(ZH_CODE)]), REPLY)
})

test('English fenced block (```text) + identical reply → dropped', () => {
  assert.equal(run([...streamOf(REPLY), msg(EN_CODE)]), REPLY)
})

test('blockquote and -# subtext styles + identical reply → dropped', () => {
  assert.equal(run([...streamOf(REPLY), msg(QUOTE)]), REPLY)
  assert.equal(run([...streamOf(REPLY), msg(SUBTEXT)]), REPLY)
})

test('tail = streamed reply + new suffix (runtime footer) → only the unstreamed suffix goes out', () => {
  const footer = '\n\n---\n⏱ 12.3s · vendor/model-a'
  const state = newReasoningTailState()
  assert.equal(run([...streamOf(REPLY), msg(ZH_CODE + footer)], state), REPLY + footer)
  assert.equal(state.streamed, REPLY + footer, 'the suffix becomes part of the streamed segment')
  // streamed text ending in whitespace does not double it in front of the suffix
  assert.equal(run([...streamOf(REPLY + '\n\n'), msg(`💭 **推理：**\n\`\`\`\nx\n\`\`\`\n\n${REPLY}\n\nfooter`)]), `${REPLY}\n\nfooter`)
  // the suffix is whitespace only → nothing new → dropped
  assert.equal(run([...streamOf(REPLY), msg(ZH_CODE + '\n\n  ')]), REPLY)
})

test('segments: after tool_call / tool_call_update / a new messageId only the current segment is compared', () => {
  const before = '先查一下分支状态。'
  // segment 1 → tool → segment 2 = REPLY; Hermes tail repeats only the final segment → dropped
  assert.equal(run([...streamOf(before), toolCall('c1'), toolDone('c1'), ...streamOf(REPLY, 'm2'), msg(ZH_CODE, 'm2')]), before + REPLY)
  // tail repeating the whole turn (both segments) is NOT the current segment → passes through unchanged
  const whole = `💭 **推理：**\n\`\`\`\nx\n\`\`\`\n\n${before}${REPLY}`
  assert.equal(run([...streamOf(before), toolCall('c1'), ...streamOf(REPLY), msg(whole)]), before + REPLY + whole)
  // tail repeating segment 1 after the tool → segment was reset, so it is not a duplicate of the current one
  const seg1 = `💭 **推理：**\n\`\`\`\nx\n\`\`\`\n\n${before}`
  assert.equal(run([...streamOf(before), toolCall('c1'), msg(seg1)]), before + seg1, 'nothing streamed in this segment yet → kept')
  // messageId change resets: a tail with a new id repeating the old message is kept
  assert.equal(run([...streamOf(REPLY, 'm1'), msg(ZH_CODE, 'm9')]), REPLY + ZH_CODE)
})

test('normal replies that mention 💭 are never trimmed', () => {
  const talk = '「正文 → 💭 推理 → 同样正文」由网关拼接，所以开头多了 `💭 **推理：**` 前缀。'
  assert.equal(run([...streamOf(REPLY), msg(talk)]), REPLY + talk)
  // a reasoning-shaped block whose body differs from what was streamed → kept as is
  const other = `💭 **推理：**\n\`\`\`\nx\n\`\`\`\n\n完全不同的另一段正文`
  assert.equal(run([...streamOf(REPLY), msg(other)]), REPLY + other)
  // first chunk of a turn shaped like the block (nothing streamed yet) → kept
  assert.equal(run([msg(ZH_CODE)]), ZH_CODE)
  // a reply that merely quotes the marker mid-text, then repeats → only exact head-of-chunk blocks count
  const mid = `前言\n${ZH_CODE}`
  assert.equal(run([...streamOf(REPLY), msg(mid)]), REPLY + mid)
})

test('agent_thought_chunk and other kinds pass through untouched', () => {
  const state = newReasoningTailState()
  const t = thought(ZH_CODE)
  assert.equal(filterHermesReasoningTail(state, t), t)
  const u = { sessionUpdate: 'usage_update', used: 1, size: 2 }
  assert.equal(filterHermesReasoningTail(state, u), u)
  assert.equal(filterHermesReasoningTail(null, msg(ZH_CODE)).content.text, ZH_CODE, 'no state → no filtering')
})

test('isHermesAcpManifest: hermes-acp id or hermes engine only', () => {
  assert.equal(isHermesAcpManifest({ id: 'hermes-acp', engine: 'x' }), true)
  assert.equal(isHermesAcpManifest({ id: 'my-hermes', engine: 'hermes' }), true)
  for (const m of [{ id: 'claude-acp', engine: 'claude-code' }, { id: 'codex-acp', engine: 'codex' }, null]) assert.equal(isHermesAcpManifest(m), false)
})

// ── adapter wiring ──────────────────────────────────────────────────────────────────────────────────────────────

function fakeAdapter({ id, engine, script }) {
  const manifest = {
    id, name: id, launch: { command: process.execPath, args: [] },
    _meta: { 'infinite-code': {
      engine, protocol: 'acp', acpProtocolVersion: 1,
      mcp: { transport: 'http', ignoreAdvertisedCapability: true, verifyListed: false },
      permission: 'allow', capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: true },
    } },
  }
  const quiet = { info() {}, warn() {}, error() {} }
  let turn = 0
  return createAcpAdapter({
    manifest, log: quiet,
    clientFactory: ({ onNotification }) => ({
      running: true, pid: 1,
      async start() {},
      async initialize() { return { agentInfo: { name: id, version: 't' }, agentCapabilities: { mcpCapabilities: { http: true } } } },
      async request(method) {
        if (method === 'session/new') return { sessionId: 'acp-1' }
        if (method === 'session/prompt') {
          for (const update of script[turn++] || []) onNotification('session/update', { sessionId: 'acp-1', update })
          return { stopReason: 'end_turn' }
        }
        return {}
      },
      notify() {}, async dispose() {},
    }),
  })
}

async function collect(adapter, turns) {
  const out = []
  adapter.onUpdate(e => { if (e.type === 'text.delta' || e.type === 'reasoning.delta') out.push(e) })
  await adapter.createSession({ sessionId: 'k1', cwd: process.cwd(), mcpServers: [] })
  for (let i = 0; i < turns; i++) await adapter.prompt('k1', `turn ${i}`)
  return out
}

test('adapter: hermes-acp drops the duplicated tail; the thought fold keeps the full reasoning', async () => {
  const script = [[thought('Verifying a merged commit.'), ...streamOf(REPLY), msg(ZH_CODE)]]
  const adapter = fakeAdapter({ id: 'hermes-acp', engine: 'hermes', script })
  try {
    const ev = await collect(adapter, 1)
    assert.equal(ev.filter(e => e.type === 'text.delta').map(e => e.text).join(''), REPLY)
    assert.deepEqual(ev.filter(e => e.type === 'reasoning.delta').map(e => e.text), ['Verifying a merged commit.'])
  } finally { await adapter.dispose() }
})

test('adapter: a new prompt() resets the segment (same messageId reused across turns is not compared)', async () => {
  const script = [[...streamOf(REPLY)], [msg(ZH_CODE)]]
  const adapter = fakeAdapter({ id: 'hermes-acp', engine: 'hermes', script })
  try {
    const ev = await collect(adapter, 2)
    assert.equal(ev.map(e => e.text).join(''), REPLY + ZH_CODE)
  } finally { await adapter.dispose() }
})

test('adapter: non-hermes ACP engines are not touched', async () => {
  const script = [[...streamOf(REPLY), msg(ZH_CODE)]]
  const adapter = fakeAdapter({ id: 'claude-acp', engine: 'claude-code', script })
  try {
    const ev = await collect(adapter, 1)
    assert.equal(ev.map(e => e.text).join(''), REPLY + ZH_CODE)
  } finally { await adapter.dispose() }
})
