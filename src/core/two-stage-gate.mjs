// #331 Two-stage test gate of repository code cards. Stage 1, before the review, runs the tests the change affects.
// Stage 2, before the merge, runs the project's full testCommand on the exact merge commit about to land (#365: the
// branch merged with the base tip of now, not the branch alone); nothing merges without it. This module holds the rules only: which command stage 1 runs, which commands can be a full run,
// whether a card may merge now (mergeEligibility, the one judgement behind both the merge guard and the delivery
// snapshot), and how far an interrupted merge got. The orchestrator runs the gates and moves the card.
import { createHash } from 'node:crypto'
import { constants, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_SUMMARY_CHARS, clipChars, runDeterministicTestGate } from './gate-runner.mjs'
import { readFullRunDuty, reviewBindingProblem } from './git-engine.mjs'
import { KNOWN_SKIPS_FILE, TEST_FILTER_FLAG_RE, skipKey } from './run-manifest.mjs'
import { manifestDigest } from './test-admission.mjs'

const AFFECTED_SCRIPT = 'test:affected'
const SELECT_TIMEOUT_MS = 60 * 1000
const SELECT_STDOUT_BYTES = 4 * 1024 * 1024
const COMMIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/
// The entry exits 2 when it ran nothing (empty selection, bad argument, runner fault); 126/127 never started it.
const NOT_RUN_EXIT_CODES = new Set([2, 126, 127])
// Merge candidates tested for one merge. The queue keeps the kernel's own merges apart, so the base only moves when
// somebody outside pushes to it; a base that never holds still is not a reason to test forever.
export const MAX_MERGE_GATE_RUNS = 3

const short = sha => String(sha || '').slice(0, 8)

export function affectedTestCommand(base) {
  return `npm run --silent ${AFFECTED_SCRIPT} -- --base ${base}`
}

export function parseTestScripts(text) {
  try {
    const scripts = JSON.parse(text)?.scripts
    return scripts && typeof scripts === 'object' && !Array.isArray(scripts) ? scripts : null
  } catch {
    return null
  }
}

// Only the manifest in the actual working directory. Never search parents or follow a link out of the tree.
export function readTestScripts(cwd) {
  if (!cwd) return null
  try {
    const path = join(cwd, 'package.json')
    if (!lstatSync(path).isFile()) return null
    return parseTestScripts(readFileSync(path, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }))
  } catch {
    return null
  }
}

// Keep the existing selector probe separate from static alias resolution (including linked manifests).
function hasAffectedScript(cwd) {
  try {
    const script = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))?.scripts?.[AFFECTED_SCRIPT]
    return typeof script === 'string' && Boolean(script.trim())
  } catch {
    return false
  }
}

// #367 What an entry may add about its choice: how it chose, how many files of each tier, how many of them are smoke
// tests that run whatever changed. An entry that reports only files is as good, so anything malformed is left out.
function selectionDetails({ strategy, tiers, smoke }) {
  const name = text => typeof text === 'string' && /^[a-z][a-z-]{0,23}$/.test(text)
  const count = n => Number.isInteger(n) && n >= 0
  const known = Object.entries(tiers && typeof tiers === 'object' ? tiers : {})
    .filter(([tier, part]) => name(tier) && count(part?.files) && count(part?.total) && part.files <= part.total)
    .slice(0, 6).map(([tier, { files, total }]) => [tier, { files, total }])
  return {
    ...(name(strategy) ? { strategy } : {}),
    ...(known.length ? { tiers: Object.fromEntries(known) } : {}),
    ...(count(smoke) && smoke > 0 ? { smoke } : {}),
  }
}

/**
 * Ask the project's own affected-test entry what this change needs. Returns null when the project has none,
 * `{ command, files, total, base, strategy?, tiers?, smoke? }` for a usable subset, and `{ reason }` when stage 1 has
 * to run the full command.
 */
export async function selectAffectedTests({ cwd, base, timeoutMs, signal = null, todoId = '', todoNumber = null, onManifest }) {
  if (!hasAffectedScript(cwd)) return null
  if (!COMMIT_SHA_RE.test(String(base || ''))) return { reason: '无法确定对比基线' }
  const run = await runDeterministicTestGate({
    command: `${affectedTestCommand(base)} --json`,
    cwd,
    timeoutMs: Math.min(SELECT_TIMEOUT_MS, timeoutMs),
    signal,
    todoId,
    todoNumber,
    maxStdoutBytes: SELECT_STDOUT_BYTES,
  })
  if (run.exitCode !== 0) return { reason: `选择命令失败（rc=${run.exitCode}）` }
  let report
  try {
    report = JSON.parse(run.stdout)
  } catch {
    return { reason: '选择结果无法解析' }
  }
  const files = Array.isArray(report?.files) ? report.files.length : 0
  const total = Number(report?.total)
  if (report?.fallback) return { reason: clipChars(report.reason || '选择器要求全量', 160) }
  if (!files) return { reason: '受影响清单为空' }
  if (!Number.isInteger(total) || total < files) return { reason: '选择结果无法解析' }
  if (files === total) return { reason: '受影响范围已是全部测试' }
  // Keep the actual preflight list out of the card record. A changed plan must go back to
  // the caller (rc=2) before a single file starts under the smaller authorization.
  onManifest?.(report.files)
  return { command: affectedTestCommand(base), files, total, base, ...selectionDetails(report) }
}

export function affectedRunMissing(gate) {
  return !gate.executed || NOT_RUN_EXIT_CODES.has(gate.exitCode)
}

// Commands of a shell line as word lists, quotes and escapes removed. Good enough to find an entry point or a flag.
function shellCommands(text) {
  const commands = [[]]
  let simple = true
  let word = null
  let quote = ''
  const add = ch => { word = (word ?? '') + ch }
  const endWord = () => {
    if (word !== null) commands.at(-1).push(word)
    word = null
  }
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if ((quote !== "'" && /[$`]/.test(ch)) || /[%!]/.test(ch) || (!quote && /[<>*?]/.test(ch))) simple = false
    if (ch === '\\' && quote !== "'" && i + 1 < text.length) add(text[++i])
    else if (quote && ch !== quote) add(ch)
    else if (quote) quote = ''
    else if (ch === '"' || ch === "'") {
      quote = ch
      add('')
    } else if (ch === '#' && word === null) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1
    } else if (/[;&|()`\n]/.test(ch)) {
      endWord()
      commands.push([])
    } else if (/[\s<>]/.test(ch)) endWord()
    else add(ch)
  }
  endWord()
  return { commands, simple: simple && !quote && commands.length === 1 }
}

// The affected-test entry, as an npm script or as the script file (a backslash path loses its separators above).
const AFFECTED_ENTRY_RE = /^test:affected(?::|$)|test-affected(?:\.[cm]?[jt]s)?$/i
// Flags that make a test entry report or list instead of running anything, with exit code 0.
const PREVIEW_FLAG_RE = /^--(?:json|list|listTests|list-tests|collect-only|help)(?:=|$)/
// The same, but only for the test runner itself: `node --version && npm test` is a full run, `npm test -- --version` is not.
const RUNNER_PREVIEW_FLAG_RE = /^(?:--version|-h)$/
// Mirror extractSuiteArg in scripts/run-tests.mjs without importing the test harness into the kernel.
// Skip values of the remaining options so a literal option name in a value cannot select tests.
const NON_FULL_SUITES = new Set(['unit', 'integration', 'render', 'smoke'])
const RUNNER_VALUE_FLAGS = new Set([
  '--test-reporter', '--test-reporter-destination',
  '--test-concurrency', '--test-timeout', '--test-coverage-branches', '--test-coverage-functions',
  '--test-coverage-lines', '--test-coverage-include', '--test-coverage-exclude', '--import', '--require', '-r',
])

function selectsTestSubset(words, { filtersOnly = false } = {}) {
  // A pattern may itself be called run-tests.mjs. Only look for the entry before the first filter.
  const filter = words.findIndex(word => TEST_FILTER_FLAG_RE.test(word))
  const prefix = filter < 0 ? words : words.slice(0, filter)
  // npm's -- introduces script arguments. The runner's own -- ends option parsing.
  let start = prefix.findIndex(word => word.endsWith('run-tests.mjs'))
  if (start < 0 && prefix.some(word => /^(?:npm|pnpm|yarn)(?:\.cmd)?$/i.test(word))) start = prefix.indexOf('--')
  for (let i = start + 1; i < words.length; i += 1) {
    const word = words[i]
    if (word === '--') break
    if (TEST_FILTER_FLAG_RE.test(word)) return true
    if (RUNNER_VALUE_FLAGS.has(word)) { i += 1; continue }
    if (filtersOnly) continue
    if (word === '--suite' && NON_FULL_SUITES.has(words[i + 1])) return true
    if (word.startsWith('--suite=') && NON_FULL_SUITES.has(word.slice('--suite='.length))) return true
  }
  return false
}

function nonFullWords(words) {
  const forwarded = words.indexOf('--')
  return selectsTestSubset(words) || words.some((word, i) => AFFECTED_ENTRY_RE.test(word)
    || PREVIEW_FLAG_RE.test(word)
    || (forwarded >= 0 && i > forwarded && RUNNER_PREVIEW_FLAG_RE.test(word))
    // Preserve direct matches inside sh -c "…", cmd /c "…", without chasing aliases in a different shell.
    || (i > 0 && /^(?:-[a-z]*c|\/c|eval)$/i.test(words[i - 1]) && shellCommands(word).commands.some(nonFullWords)))
}

const MAX_SCRIPT_BODIES = 8
const SHELL_ENTRY_RE = /^(?:(?:.*[\\/])?(?:ba|da|z|k)?sh|cmd(?:\.exe)?|powershell|pwsh|eval)$/i

function localScriptName(call) {
  if (call[1] === 'test' && call.length === 2) return 'test'
  if (call[1] !== 'run' && call[1] !== 'run-script') return ''
  const index = call[2] === '--silent' ? 3 : 2
  return call.length === index + 1 && !call[index].startsWith('-') ? call[index] : ''
}

// A negative test only. Neither a plain runner nor an opaque command is proof that any tests ran.
export function traceTestCommand(command, scripts = null) {
  const chain = []
  const result = (status, reason = '') => ({ status, reason, chain })
  let parsed = shellCommands(String(command || ''))
  // Explicit entries and flags on the original line retain their old precedence, even in compound commands.
  if (parsed.commands.some(nonFullWords)) return result('nonFull')
  let forwarded = []
  for (;;) {
    const entry = parsed.commands[0]
    const words = entry.concat(forwarded)
    if (parsed.commands.length !== 1 || SHELL_ENTRY_RE.test(words[0])) return result('unknown', 'shell')
    if (!parsed.simple) {
      // A regex such as "^green$" can look dynamic. The explicit filter alone rules out a full run.
      if (selectsTestSubset(words, { filtersOnly: true })) return result('nonFull')
      return result('unknown', 'shell')
    }
    if (chain.length && nonFullWords(words)) return result('nonFull')
    if (!/^npm(?:\.cmd)?$/i.test(words[0])) return result('unmatched')

    // npm consumes its own --. Keep argv boundaries, so a caller can supply the value of a script's last flag.
    const separator = entry.indexOf('--')
    const call = separator < 0 ? entry : entry.slice(0, separator)
    if (separator >= 0) forwarded = words.slice(separator + 1)
    const name = localScriptName(call)
    if (!name) return result('unknown', 'unsupported')
    if (chain.includes(name)) return result('unknown', 'cycle')
    if (chain.length >= MAX_SCRIPT_BODIES) return result('unknown', 'depth')
    const body = scripts && Object.hasOwn(scripts, name) ? scripts[name] : null
    if (typeof body !== 'string' || !body.trim()) return result('unknown', 'missing')
    chain.push(name)
    parsed = shellCommands(body.trim())
  }
}

// Without a manifest only a literal local npm call can reach the script lookup.
export function needsTestScripts(command) {
  return traceTestCommand(command).reason === 'missing'
}

export function isNonFullTestCommand(command, scripts = null) {
  return traceTestCommand(command, scripts).status === 'nonFull'
}

/** What a run of `command` covers: 'affected' (the kernel's own subset), 'full', or 'partial' (known not to be full). */
export function gateScope(command, selection = null, scripts = null) {
  if (selection?.command) return 'affected'
  return String(command || '').trim() && !isNonFullTestCommand(command, scripts) ? 'full' : 'partial'
}

const named = items => `${items.slice(0, 3).join('、')}${items.length > 3 ? ` 等 ${items.length} 个` : ''}`

/**
 * #573 Why the manifest of the runner does not prove a full run of the candidate, '' when it does. `duty` is what the
 * kernel read from Git (readFullRunDuty). The other half of the check is the command line (traceTestCommand): neither
 * makes up for the other.
 */
export function runManifestProblem({ manifest, gate, duty }) {
  const { planned, executed, cached, toolchain } = manifest
  if (manifest.headSha !== duty.headSha || manifest.tree !== duty.tree) {
    return `清单记录的候选 ${short(manifest.headSha) || '未知'} 与门禁测的 ${short(duty.headSha)} 不一致`
  }
  if (toolchain.platform !== process.platform || (gate.nodeDeclared && toolchain.node !== gate.nodeVersion)) {
    return `运行器用的是 ${toolchain.platform} 上的 Node ${toolchain.node}，与门禁的 ${process.platform}、${gate.nodeVersion} 不一致`
  }
  if (manifest.stopped) return `运行被中止（${manifest.stopped}）`
  if (manifest.exitCode !== gate.exitCode) return `运行器退出码 ${manifest.exitCode} 与门禁退出码 ${gate.exitCode} 不一致`
  if (manifest.suite !== 'all' || manifest.filters.length || nonFullWords(manifest.command)) {
    return `运行器实际收到的是选测或筛选参数：${clipChars([...manifest.command, ...manifest.filters].join(' '), 120)}`
  }
  const ran = new Map(executed)
  const covered = new Set([...ran.keys(), ...cached])
  const unplanned = duty.files.filter(file => !planned.includes(file))
  if (unplanned.length) return `计划漏了 ${unplanned.length} 个测试文件：${named(unplanned)}`
  const silent = [...new Set([...planned, ...manifest.missed])].filter(file => !covered.has(file))
  if (silent.length || manifest.missed.length) return `${silent.length || manifest.missed.length} 个计划内的文件没有执行结果：${named(silent.length ? silent : manifest.missed)}`
  if (manifest.digest !== manifestDigest(covered)) return '文件摘要与清单里的文件不符'
  const idle = [...ran].filter(([, tests]) => !tests).map(([file]) => file)
  if (idle.length) return `${idle.length} 个文件没有执行任何用例：${named(idle)}`
  if (manifest.cancelled) return `${manifest.cancelled} 条用例被取消`
  const unknown = manifest.skips.filter(skip => !duty.knownSkips.has(skipKey(skip)))
  if (unknown.length) {
    return `跳过了 ${KNOWN_SKIPS_FILE} 以外的 ${unknown.length} 条用例：${named(unknown.map(({ file, name, reason }) => `${file} › ${name}${reason ? `（${reason}）` : ''}`))}`
  }
  if (manifest.skipped > manifest.skips.length) return `跳过 ${manifest.skipped} 条用例，只列出 ${manifest.skips.length} 条`
  return ''
}

/**
 * #573 What the run of a project bound to the run manifest proves, for stampGateScope(): { problem } or the facts to keep
 * with the record. Null for every other project, whose command line is all there is to go by. `baseSha` is the base tip
 * the gate started from.
 */
export async function proveFullRun({ gate, runManifest = null, repoPath, headSha, baseSha }) {
  const duty = await readFullRunDuty({ repoPath, headSha, baseSha })
  if (!duty) return null
  const problem = !runManifest ? '运行器没有交出运行清单' : runManifest.problem || runManifestProblem({ manifest: runManifest.manifest, gate, duty })
  if (problem) return { problem: clipChars(problem, 300) }
  const { digest, executed, cached, skipped, toolchain } = runManifest.manifest
  return { digest, files: executed.length + cached.length, cached: cached.length, skipped, headSha, tree: duty.tree, node: toolchain.node }
}

// Write the range of a finished run into its record. `full` has to be earned: a command that can be full, really
// executed, with an exit code, and where the project has a run manifest (`proof`, see proveFullRun) one that holds.
// `scope` is absent on records older than #331, which were full.
export function stampGateScope(gate, { command = '', selection = null, scripts = null, proof = null } = {}) {
  const scope = gateScope(command, selection, scripts)
  if (scope !== 'affected') {
    // A run that failed says so itself.
    const note = proof?.problem && gate.exitCode === 0 ? ` | 全量清单核对未通过：${proof.problem}` : ''
    return {
      ...gate,
      ...(note ? { summary: clipChars(gate.summary, MAX_SUMMARY_CHARS - note.length) + note } : {}),
      scope: scope === 'full' && gate.executed === true && Number.isInteger(gate.exitCode) && !proof?.problem ? 'full' : 'partial',
      ...(selection?.reason ? { selection: { reason: selection.reason } } : {}),
      ...(proof ? { manifest: proof } : {}),
    }
  }
  const note = ` | affected tests ${selection.files}/${selection.total}, full run before merge`
  const { command: _, ...recorded } = selection
  return {
    ...gate,
    scope,
    selection: recorded,
    summary: clipChars(gate.summary, MAX_SUMMARY_CHARS - note.length) + note,
  }
}

export const isAffectedGate = gate => gate?.scope === 'affected'
const coversAllTests = gate => gate?.scope === undefined || gate.scope === 'full'

export const NON_FULL_COMMAND_MESSAGE = 'testCommand 为选测/预览命令，不能作为全量门禁，拒绝合入；请改回全量测试命令后重试'

// How much a selection ran, for the timeline and the delivery card.
export function selectionScale({ files, total, tiers, smoke }) {
  return `${files}/${total} 个文件${tiers?.render ? `，渲染 ${tiers.render.files}/${tiers.render.total}` : ''}${smoke ? `，含冒烟 ${smoke}` : ''}`
}

// What a reviewer should know about a selection that is not simply everything the change reaches.
const STRATEGY_NOTES = {
  wide: '改动牵连面大，渲染测试只跑了关系最近的一部分',
  'non-render': '改动涉及测试运行器或全局配置，非渲染测试全部跑过，渲染测试只跑了一部分',
}

// One sentence for prompts, cards and wakes. Empty for full, legacy and skipped gates.
export function affectedGateNote(gate) {
  if (gate?.scope === 'partial' && gate.manifest?.problem) {
    if (gate.exitCode !== 0) return '' // it failed, and says so itself
    return `门禁没有证明跑的是全量：${gate.manifest.problem}。合入前内核会重跑全量并重新核对，核对不过不合入`
  }
  if (gate?.scope === 'partial' && gate.executed) {
    return '门禁执行的是选测或预览命令，不算全量测试；项目改回全量测试命令并补跑通过后，内核才会合入'
  }
  if (!isAffectedGate(gate)) return ''
  const { total, strategy } = gate.selection || {}
  const why = STRATEGY_NOTES[strategy] ? `。${STRATEGY_NOTES[strategy]}` : ''
  return `门禁只跑了受影响的测试${total ? `（${selectionScale(gate.selection)}${why}）` : ''}，合入前内核会对合并后的结果跑全量测试，全量通过才合入`
}

// The project testCommand a record stands for, whichever part of it ran. '' = none configured.
export function testCommandDigest(command) {
  const text = String(command || '').trim()
  return text ? createHash('sha256').update(text).digest('hex').slice(0, 16) : ''
}

// Records older than #331 carry no digest and are taken at their word.
function testCommandChanged(gate, testCommand) {
  return typeof gate?.testCommandDigest === 'string' && gate.testCommandDigest !== testCommandDigest(testCommand)
}

// Emptying the testCommand does not pay the debt of a card that has a record made under one.
function owesFullRun(gate) {
  return Boolean(gate && (gate.testCommandDigest || gate.executed || !coversAllTests(gate)))
}

// #365 Whether a full pass speaks for what would land: the branch merged with the base tip of now. With the merge
// candidate at hand its files decide, so a base that moved without changing them costs no new run. A stored snapshot
// has no candidate and goes by the recorded base tips. '' = it does.
function mergedResultGap({ gate, headSha, baseBranch, baseTip, candidate }) {
  const testedTip = gate?.merge?.baseSha || gate?.baseDrift?.baseTipSha
  const moved = Boolean(testedTip && baseTip && testedTip !== baseTip)
  const missed = gate?.merge || !coversAllTests(gate) ? 0 : Number(gate?.baseDrift?.behind || 0)
  if (candidate && gate?.headSha === headSha) {
    if ((gate.merge?.tree || candidate.headTree) === candidate.tree) return ''
  } else if (!moved && !missed) return ''
  return moved
    ? `基准分支 ${baseBranch} 已从 ${short(testedTip)} 变为 ${short(baseTip)}`
    : `原门禁测的是分支本身，不含基准分支 ${baseBranch} ${missed ? `的 ${missed} 个` : '上的'}新提交`
}

// #573 Whether the record carries a manifest that held, for the tree it was tested as. A record from before the project was
// bound to the run manifest has none.
function provenFullRun(gate, candidate) {
  const { tree, problem } = gate.manifest || {}
  return Boolean(tree && !problem) && (!candidate || tree === (gate.merge?.tree || candidate.headTree))
}

// The gate record against the commit, base tip and testCommand of now. `owed` is settled by a full run before the
// merge, `refused` is not. A failed result refuses only while it still speaks for all three.
function judgeGate({ gate, command, scripts, manifestRequired, headSha, baseBranch, baseTip, candidate }) {
  const refused = []
  const owed = []
  const owe = (code, message) => owed.push({ code, message, fullRun: true })
  if (command) {
    if (testCommandChanged(gate, command)) owe('test_command_changed', '项目 testCommand 已变更，原门禁记录不再有效')
    if (!gate?.headSha) owe(gate?.executed ? 'gate_unbound' : 'gate_missing', '测试门禁缺少提交 SHA')
    else if (headSha && gate.headSha !== headSha) {
      owe('gate_sha_mismatch', `测试门禁提交 ${short(gate.headSha)} 与当前提交 ${short(headSha)} 不一致`)
    }
    const gap = gate && mergedResultGap({ gate, headSha, baseBranch, baseTip, candidate })
    if (gap) owe('gate_base_moved', gap)
  }
  if (gate?.executed && gate.exitCode !== 0) {
    const failed = { code: 'gate_failed', message: `测试门禁未通过（exitCode=${gate.exitCode}），拒绝合入` }
    if (owed.length) owe(failed.code, failed.message)
    else refused.push(failed)
  }
  if (command) {
    if (isNonFullTestCommand(command, scripts)) refused.push({ code: 'test_command_not_full', message: NON_FULL_COMMAND_MESSAGE })
    if (gate && !coversAllTests(gate)) {
      owe('gate_not_full', isAffectedGate(gate) ? '审查前只跑了受影响的测试' : '原门禁记录不是全量测试')
    } else if (gate && manifestRequired && !provenFullRun(gate, candidate)) {
      owe('gate_unproven', '原全量记录没有核对过运行清单')
    }
    if (gate?.headSha && gate.executed !== true) owe('gate_missing', '测试门禁未实际执行')
  } else if (owesFullRun(gate)) {
    refused.push({
      code: 'test_command_cleared',
      message: '项目 testCommand 已变更（现为空），原门禁记录不再有效，也无法补跑全量测试门禁，拒绝合入；请恢复 testCommand 后重试',
    })
  }
  return { refused, owed }
}

// A valid review is an APPROVED verdict bound to exactly this clean commit. Without one only the user can merge, and
// only the commit they confirmed.
function judgeReview({ review, reviewSha, headSha, clean, dirtyCount, unreviewedConfirmSha, byUser }) {
  if (headSha === '') return [{ code: 'worktree_unreadable', message: '工作树状态不可读，请检查 worktree' }]
  if (review?.verdict === 'APPROVED' && reviewSha && !review.stale) {
    const binding = { headSha: headSha ?? reviewSha, clean: clean !== false, dirtyCount }
    const message = reviewBindingProblem({ reviewSha }, binding)
    if (!message) return []
    return [...(clean === false ? [{ code: 'worktree_dirty', message }] : []), { code: 'review_outdated', message }]
  }
  const refused = []
  if (!(byUser && unreviewedConfirmSha && unreviewedConfirmSha === headSha)) {
    refused.push({
      code: review?.stale ? 'review_stale' : (reviewSha && headSha && reviewSha !== headSha ? 'review_sha_mismatch' : 'review_missing'),
      message: byUser
        ? '代码卡尚未通过独立审查。若要未审合入，请再次确认。'
        : '尚未通过独立审查（APPROVED），按 confirmUnreviewedMerge 安全阀总管不得直接合入；请先 run_review 或调用 ask_user 请用户确认',
      unreviewed: true,
    })
  }
  if (clean === false) refused.push({ code: 'worktree_dirty', message: '工作树存在未提交改动，请提交并重新测试后再合入' })
  return refused
}

/** What a person still has to do before a merge or completion nobody clicked. A user's own click confirms the UI. */
export function judgeHumanGates({ deployPending, uiConfirmPending, autoMergeAfterReview, byUser = false, autoMerged = false }) {
  const refused = []
  const humanGate = { deployHumanGate: Boolean(deployPending), uiHumanGate: Boolean(uiConfirmPending) }
  if (deployPending) refused.push({ code: 'deploy_pending', message: '部署类任务必须由用户放行（部署红线）：总管不得直接合入或关闭', humanGate })
  if (uiConfirmPending && !byUser) {
    refused.push({ code: 'ui_confirm_pending', message: '本卡含 UI 改动，项目要求用户先确认 UI，拒绝合入；请等用户在交付卡上确认', humanGate })
  }
  if (autoMerged && !autoMergeAfterReview) refused.push({ code: 'auto_merge_off', message: '项目已关闭自动合入，请确认后手动合入' })
  return refused
}

/**
 * The one judgement of whether a card may merge, from facts read just now. The merge guard acts on nothing else and
 * the delivery snapshot derives readyToMerge and blockingReasons from it, so the two cannot drift apart.
 *
 *   ok            nothing is missing: this commit goes to Git now
 *   needsFullRun  nothing refuses the merge, but `fullCommand` has to pass on this commit first; then judge again
 *   neither       refused; `reasonCode` and `message` say why, a full run would not help
 *
 * `reasons` lists everything found, the deciding one first. `unreviewed`: allowed by the user's confirmation only.
 * `candidate` is the merge commit that would land (buildMergeCandidate); null where only a prediction is asked for.
 * `headSha` / `clean` are null when nobody read the worktree (a stored snapshot); what depends on them is left out.
 * `manifestRequired`: the project is bound to the run manifest (#573), so a full record counts only with one that held.
 */
export function mergeEligibility({
  gate = null, testCommand = '', scripts = null, manifestRequired = false, headSha = null, clean = null, dirtyCount = 0, baseBranch = 'main', baseTip = '', candidate = null,
  review = null, reviewSha = '', unreviewedConfirmSha = '',
  deployPending = false, uiConfirmPending = false, autoMergeAfterReview = false, caller = 'chief', autoMerged = false,
}) {
  const command = String(testCommand || '').trim()
  const byUser = caller === 'user' && !autoMerged
  const tests = judgeGate({ gate, command, scripts, manifestRequired, headSha, baseBranch, baseTip, candidate })
  const refused = [
    ...tests.refused,
    ...judgeReview({ review, reviewSha, headSha, clean, dirtyCount, unreviewedConfirmSha, byUser }),
    ...judgeHumanGates({ deployPending, uiConfirmPending, autoMergeAfterReview, byUser, autoMerged }),
  ]
  const reasons = [...refused, ...tests.owed]
  const needsFullRun = !refused.length && tests.owed.length > 0
  return {
    ok: !reasons.length,
    reasonCode: reasons[0]?.code || '',
    message: reasons[0]?.message || '',
    needsFullRun,
    fullCommand: needsFullRun ? command : '',
    unreviewed: !refused.length && !(review?.verdict === 'APPROVED' && reviewSha && !review.stale),
    reasons,
  }
}

// reasonCode → blockingReasons entry of the delivery snapshot. '' = no blocker there: the kernel settles it by itself
// with the full run before the merge. A code that is not listed is reported as it is.
export const SNAPSHOT_BLOCKERS = Object.freeze({
  deploy_pending: 'deploy_redline_pending',
  test_command_not_full: 'test_command_not_full',
  test_command_cleared: 'test_command_cleared',
  test_command_changed: 'test_command_changed',
  gate_failed: 'test_gate_not_passed',
  gate_missing: 'test_gate_not_passed',
  gate_sha_mismatch: 'test_gate_sha_mismatch',
  gate_unbound: '',
  gate_not_full: '',
  gate_unproven: '',
  gate_base_moved: '',
  worktree_dirty: 'worktree_dirty',
  worktree_unreadable: 'worktree_dirty',
  review_outdated: 'review_stale',
  review_stale: 'review_stale',
  review_sha_mismatch: 'head_sha_mismatch',
  review_missing: 'review_not_approved',
  ui_confirm_pending: 'ui_confirm_pending',
  auto_merge_off: 'auto_merge_off',
})

export function snapshotBlockers(verdict) {
  return [...new Set(verdict.reasons.map(({ code }) => SNAPSHOT_BLOCKERS[code] ?? code).filter(Boolean))]
}

// The stage-1 facts a stage-2 record replaces. retry_merge puts them back, so the full gate runs again. A record that
// names no command takes the digest of the run that replaces it: from then on this card owes that command a pass.
export function preReviewGate(gate, ranDigest = undefined) {
  const kept = gate?.stage === 'merge' ? gate.preReview : gate
  if (!kept) return ranDigest ? { executed: false, testCommandDigest: ranDigest } : null
  const { executed, exitCode, durationMs, summary, headSha, scope, selection, nodeVersion, baseDrift, manifest } = kept
  return {
    executed, exitCode, durationMs, summary, headSha, scope, selection, nodeVersion, baseDrift,
    ...(manifest ? { manifest } : {}),
    testCommandDigest: kept.testCommandDigest ?? ranDigest,
  }
}

export const failedMergeGate = gate => Boolean(gate?.stage === 'merge' && gate.exitCode !== 0)

// Timeline marks of a merge, newest last: merge.queued (in the merge queue), merge.gate (full gate running, Git
// untouched; both carry the ticket, see mergeTicket), merge.start (Git may have moved), merge.interrupted (a restart hit merge.gate),
// merge.stopped (given up, the Chief or the user takes over) and merge.failed (Git or the full gate refused it, the
// card is in `failed`). They are what a restart has to go by.
export function lastMergeMark(timeline) {
  return (timeline || []).findLast(entry => String(entry?.kind || '').startsWith('merge.')) || null
}

// What a merge.queued or merge.gate mark says about the merge it belongs to, enough to put the card back in the queue
// after a restart as it stood: its place, who asked, and what they passed along.
export function mergeTicket({ headSha, queuedAt, caller = 'chief', autoMerged = false, unreviewed = false, commitMessage = '', acceptanceResults = [] }) {
  if (autoMerged) return { headSha, queuedAt, auto: true }
  return {
    headSha, queuedAt, auto: false, caller,
    ...(unreviewed ? { unreviewed } : {}),
    ...(commitMessage ? { commitMessage } : {}),
    ...(acceptanceResults?.length ? { acceptanceResults } : {}),
  }
}

// #350 The merge that gave up and that nobody has taken over yet: { stage: 'failed' | 'stopped', message, at } or null.
// A later run in `failed` writes its own lastError, so an older failed merge does not speak for it. A cancelled merge
// was somebody's decision.
export function pendingMergeFailure(todo) {
  if (!['failed', 'review'].includes(todo?.phase)) return null
  const mark = (todo.timeline || []).findLast(entry =>
    String(entry?.kind || '').startsWith('merge.') || ['review.start', 'build.start', 'build.rework'].includes(entry?.kind))
  // Older kernels recorded Git and full-gate failures without a kind. Require both the matching merge operation and
  // its exact failure, never infer a merge from arbitrary build error text.
  if (todo.phase === 'failed' && todo.lastError && (mark?.kind === 'merge.start' || mark?.kind === 'merge.gate')) {
    const failure = todo.timeline.findLast(entry => !entry.kind && (mark.kind === 'merge.start'
      ? entry.event === `合入失败：${todo.lastError}`
      : failedMergeGate(todo.testGate) && entry.event?.startsWith('合入前全量测试门禁失败，未合入') && entry.event.endsWith(`：${todo.lastError}`)))
    if (failure && todo.timeline.lastIndexOf(failure) > todo.timeline.lastIndexOf(mark)) {
      return { stage: 'failed', message: todo.lastError, at: Number(failure.at || 0) }
    }
  }
  if (!mark || mark.cancelled || (mark.kind !== 'merge.failed' && mark.kind !== 'merge.stopped')) return null
  const found = stage => ({ stage, message: String(mark.error || mark.event || ''), at: Number(mark.at || 0) })
  if (todo.phase === 'failed') return mark.kind === 'merge.failed' && mark.error === todo.lastError ? found('failed') : null
  return todo.phase === 'review' && mark.kind === 'merge.stopped' ? found('stopped') : null
}
