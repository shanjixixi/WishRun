// #367 测试结果缓存：输入没变的测试沿用上次真实通过的结果。默认关闭，`--cache` 或 IC_TEST_CACHE=1 打开，
// `npm run test:cached` 是打开缓存的全量。`--no-cache` 总是优先。
//
// 一个测试文件是一个缓存单位：node --test 本来就给每个文件一个独立进程，退出码为 0 且没有跳过的用例才算通过。
// 键由下列内容算出，任何一项变了就重跑：
//   文件   测试文件、依赖闭包（scripts/test-graph.mjs，从宽）里每个文件的内容和可执行位，含未跟踪文件，直接读磁盘
//   运行器 run-tests.mjs 和分轨守卫连同它们 import 的模块、package.json
//   环境   Node、系统、Git 的版本，npm 记录的前端依赖安装清单，命令行参数，除会话和运行器内务之外的环境变量
//
// 闭包会不会漏？结果入库前要过一关：scripts/test-cache-trace.mjs 记下测试运行时真正碰过的路径，只要有一个不在闭包里，
// 或者测试在仓库里起了子进程（看不见它读什么），结果就不入库。入库的结果因此满足：读过的仓库文件全部在键里，
// 键没变就是输入没变。
//
// 渲染测试一律实跑：画面还取决于浏览器和机器状态，键里写不全。失败、跳过、被取消的结果都不入库。
// Git 状态异常、单进程运行（IC_TEST_TRACKS=0）、耗时画像和不支持观察的 Node 版本不用缓存。
//
// 每次使用缓存默认随机抽 VERIFY_HITS 个命中项实跑核对，`--verify-hits N` 改数量。实跑不过，整场就不过。
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomInt } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs'
import nodeModule from 'node:module'
import { homedir, release } from 'node:os'
import { delimiter, join } from 'node:path'
import { BIN_DIRS, PACKAGES } from './test-cache-trace.mjs'
import { dependencyGraph } from './test-graph.mjs'
import { importClosure } from './test-tiers.mjs'

const SCHEMA = 2
export const VERIFY_HITS = 3
export const CACHE_TTL_MS = 7 * 24 * 60 * 60_000
// 每条记录占一个磁盘块（4 KB），上限约 40 MB。超出时从最早实跑的删起。
const CACHE_MAX_ENTRIES = 10_000
const PRUNE_EVERY_MS = 24 * 60 * 60_000
export const TRACE_URL = new URL('./test-cache-trace.mjs', import.meta.url).href

// 仅排除会话及运行器内务。IC_GATE_ 是门禁回报通道，其他 IC_ 名称和 npm 配置默认进键。
const VOLATILE_ENV = new Set([
  '_', 'PWD', 'OLDPWD', 'SHLVL', 'TMPDIR', 'TMP', 'TEMP', 'TERM', 'TERMINFO', 'COLORTERM', 'COLUMNS', 'LINES', 'INIT_CWD',
  'SSH_AUTH_SOCK', 'XPC_SERVICE_NAME', 'SECURITYSESSIONID', 'COMMAND_MODE', 'LaunchInstanceID', 'PATH',
  'IC_FULL_TEST_RUN', 'IC_FULL_TEST_WAIT_MS', 'IC_TEST_CACHE', 'IC_TEST_CACHE_DIR', 'IC_TEST_TIER', 'IC_TEST_TRACE_DIR',
  'INFINITE_CODE_TEST_SESSION',
  // 用到浏览器夹具的测试另计渲染槽数和等待预算。
  'IC_RENDER_SHARED_OWNER_PID', 'IC_RENDER_LOCK_WAIT_MS', 'IC_RENDER_SLOTS',
])
const BROWSER_FIXTURE = 'test/helpers/real-render.mjs'
const RUNNER_FILES = ['scripts/run-tests.mjs', 'scripts/test-profile-reporter.mjs', 'test/helpers/tier-guard.mjs']
// 对这两个目录的整体引用来自产品的路径规则，不是读取。真去读它们的测试会被运行时观察拦下。
const NOT_SCANNED = new Set(['evidence/', 'docs/'])

/** 结果为什么不入库。 */
const REASONS = Object.freeze({
  process: '起了看不见输入的子进程或线程',
  outside: '读取了依赖闭包以外的仓库文件',
  undigested: '读取的文件或目录条目未纳入摘要',
  elsewhere: '读取了仓库和临时目录以外的文件',
  changed: '运行期间输入有变化',
  unseen: '没有留下观察记录',
})

const sha256 = data => createHash('sha256').update(data).digest('hex')

const cacheRoot = (env = process.env) => env.IC_TEST_CACHE_DIR || join(homedir(), '.infinite-code', 'cache', 'test-results')

/** npm 把各级 node_modules/.bin 加在前面，它们随工作树的位置变，仓库里也没有。 */
const stablePath = path => String(path ?? '').split(delimiter).filter(dir => !/[\\/]node_modules[\\/]\.bin$|node-gyp-bin$/.test(dir)).join(delimiter)

function environmentKey({ env, flags, repoRoot, run }) {
  const kept = Object.entries(env)
    .filter(([name]) => !VOLATILE_ENV.has(name) && !name.startsWith('IC_GATE_'))
    .sort(([a], [b]) => (a < b ? -1 : 1))
  return JSON.stringify({
    schema: SCHEMA, node: process.version, platform: process.platform, arch: process.arch, os: release(), git: run('--version'),
    flags, path: stablePath(env.PATH), bins: BIN_DIRS.filter(dir => existsSync(dir)), env: kept.map(([name, value]) => [name, String(value).split(repoRoot).join('<root>')]),
  })
}

function parentDirs(files) {
  const dirs = new Set([''])
  for (const path of files) {
    for (let i = path.indexOf('/'); i > 0; i = path.indexOf('/', i + 1)) dirs.add(path.slice(0, i))
  }
  return dirs
}

// Git 清单看不见忽略文件和空目录。只有磁盘上每个条目都能由清单还原，才允许复用枚举结果。
// 每轮每个目录只检查一次，不进入清单外的子树。
function directoryCoverage(repoRoot, listed) {
  const parents = parentDirs(listed)
  const checked = new Map()
  return function covered(dir) {
    if (!parents.has(dir.slice(0, -1))) return false
    if (!checked.has(dir)) {
      try {
        const entries = readdirSync(join(repoRoot, dir), { withFileTypes: true })
        checked.set(dir, entries.length > 0 && entries.every(entry => {
          const path = dir + entry.name
          return entry.isDirectory() ? covered(path + '/') : entry.isFile() && listed.has(path)
        }))
      } catch { checked.set(dir, false) }
    }
    return checked.get(dir)
  }
}

/** 每个测试文件依赖的仓库文件（闭包）及其内容摘要，直接读磁盘。`extra` 是另外要算摘要的文件清单。 */
export function testInputs(repoRoot, files, known, extra = [], hasPackageLock = false) {
  const listed = new Set(known)
  const covered = directoryCoverage(repoRoot, listed)
  // 安装清单标明包版本。静态引用的包文件还要逐个计算内容摘要，动态读到的清单外文件不放行。
  const { links } = dependencyGraph(repoRoot, files, listed, {
    extraFile: path => hasPackageLock && path.startsWith(`${PACKAGES}/`) && lstatSync(join(repoRoot, path), { throwIfNoEntry: false })?.isFile(),
  })
  const hashes = new Map()
  const hashOf = file => {
    if (!hashes.has(file)) {
      const stat = lstatSync(join(repoRoot, file), { throwIfNoEntry: false })
      if (stat && !stat.isFile()) throw new Error(`${file} 不是普通文件`)
      hashes.set(file, stat ? `${stat.mode & 0o111 ? 'x' : '-'}${sha256(readFileSync(join(repoRoot, file)))}` : 'missing')
    }
    return hashes.get(file)
  }
  const digest = list => sha256([...list].sort().map(file => `${file}\0${hashOf(file)}`).join('\n'))
  const inputs = new Map(files.map(start => {
    const reached = new Set([start])
    const dirs = new Set()
    for (const file of reached) {
      for (const link of links.get(file) ?? []) {
        if (!link.endsWith('/')) reached.add(link)
        else if (!NOT_SCANNED.has(link) && !dirs.has(link)) {
          dirs.add(link)
          for (const inner of known) if (inner.startsWith(link)) reached.add(inner)
        }
      }
    }
    // 允许枚举的目录也进键。新增忽略文件使目录失去许可，即使测试只看了文件名也不能命中旧结果。
    const completeDirs = [...dirs].filter(covered).sort()
    return [start, { files: reached, dirs, completeDirs, digest: digest(reached) }]
  }))
  return { inputs, extra: digest(extra) }
}

/**
 * 打开一次运行的缓存。不能用时返回 { refused: 原因 }，否则：
 *   lookup(files)         → Map 文件 → 上次通过的记录
 *   keep(results, traces) → Map 文件 → 不入库的原因。results: 文件 → { ms, tests }，只传通过且没有跳过的
 *   drop(file)            → 删掉一条记录
 */
export function openTestCache({ repoRoot, env = process.env, runEnv = env, flags = [], files, now = Date.now, root = cacheRoot(env) }) {
  if (!nodeModule.registerHooks) return { refused: `Node ${process.versions.node} 不支持观察模块加载，需要 22.15 或更高版本` }
  const git = (...args) => execFileSync('git', args, {
    cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
  })

  // 每次都重新读磁盘。运行前后各算一次，中途有人改了文件就对不上。
  const read = () => {
    if (git('ls-files', '--unmerged')) throw new Error('工作树有未解决的冲突')
    const known = [...new Set(git('ls-files', '--cached', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean))].sort()
    let packages = ''
    try { packages = sha256(readFileSync(join(repoRoot, PACKAGES, '.package-lock.json'))) } catch {}
    const common = environmentKey({ env, flags, repoRoot, run: git }) + packages
    const render = JSON.stringify([runEnv.IC_RENDER_SLOTS ?? '', runEnv.IC_RENDER_LOCK_WAIT_MS ?? ''])
    // 只认 import：运行器提到的路径是清单，不是它的行为。
    const runner = ['package.json', ...RUNNER_FILES.flatMap(file => [...importClosure(repoRoot, file)])]
    const { inputs, extra } = testInputs(repoRoot, files, known, new Set(runner), Boolean(packages))
    return new Map([...inputs].map(([file, closure]) => [file, {
      ...closure,
      key: sha256([common, extra, closure.files.has(BROWSER_FIXTURE) ? render : '', file, closure.digest, JSON.stringify(closure.completeDirs)].join('\n')),
    }]))
  }

  let before
  try { before = read() } catch (err) { return { refused: `无法确定测试的输入（${err.code || err.message.split('\n')[0]}）` } }
  const pathOf = key => join(root, `v${SCHEMA}`, key.slice(0, 2), `${key}.json`)
  const drop = file => rmSync(pathOf(before.get(file).key), { force: true })

  const lookup = list => {
    const hits = new Map()
    for (const file of list) {
      if (!before.has(file)) continue
      let entry
      try { entry = JSON.parse(readFileSync(pathOf(before.get(file).key), 'utf8')) } catch { continue }
      const age = now() - entry.ranAt
      if (entry.file === file && entry.passed === true && entry.tests > 0 && age >= 0 && age < CACHE_TTL_MS) hits.set(file, entry)
    }
    return hits
  }

  const refusal = (trace, inputs) => {
    if (!trace) return REASONS.unseen
    if (trace.processes.length) return REASONS.process
    if (trace.elsewhere.length) return REASONS.elsewhere
    const { files: reached, dirs, completeDirs } = inputs
    const parents = parentDirs(reached)
    for (const seen of trace.files) {
      const mark = /^[?/]/.exec(seen)?.[0] ?? ''
      const path = seen.slice(mark.length)
      if (reached.has(path) || (mark === '?' && parents.has(path))) continue
      const under = dir => `${path}/`.startsWith(dir)
      if (mark === '/' && completeDirs.some(under)) continue
      return [...dirs].some(under) || path.startsWith(`${PACKAGES}/`) ? REASONS.undigested : REASONS.outside
    }
    return ''
  }

  const keep = (results, traceDir) => {
    const traces = new Map()
    for (const name of readdirSync(traceDir)) {
      try {
        const trace = JSON.parse(readFileSync(join(traceDir, name), 'utf8'))
        traces.set(trace.test, trace)
      } catch {}
    }
    const refused = new Map()
    let after
    try { after = read() } catch { after = new Map() }
    for (const [file, { ms, tests }] of results) {
      const inputs = before.get(file)
      const reason = after.get(file)?.key === inputs.key ? refusal(traces.get(file), inputs) : REASONS.changed
      if (reason) {
        refused.set(file, reason)
        continue
      }
      const target = pathOf(inputs.key)
      const draft = `${target}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`
      mkdirSync(join(target, '..'), { recursive: true, mode: 0o700 })
      writeFileSync(draft, JSON.stringify({ file, passed: true, tests, ms, ranAt: now() }), { mode: 0o600 })
      renameSync(draft, target)
    }
    prune(root, now())
    return refused
  }
  return { lookup, keep, drop }
}

/** 每天最多一次：删掉过期的，再从最早的删到不超过上限。 */
export function prune(root, now, { maxEntries = CACHE_MAX_ENTRIES, everyMs = PRUNE_EVERY_MS } = {}) {
  const marker = join(root, 'pruned')
  if (now - (statSync(marker, { throwIfNoEntry: false })?.mtimeMs ?? 0) < everyMs) return
  mkdirSync(root, { recursive: true, mode: 0o700 })
  writeFileSync(marker, '')
  utimesSync(marker, now / 1000, now / 1000)
  const entries = readdirSync(root, { recursive: true }).filter(name => /\.(?:json|tmp)$/.test(name))
    .map(name => ({ path: join(root, name), at: statSync(join(root, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((a, b) => b.at - a.at)
  for (const [i, { path, at }] of entries.entries()) if (i >= maxEntries || now - at >= CACHE_TTL_MS) rmSync(path, { force: true })
}

/** 随机取 count 个，不放回。 */
export function sample(items, count) {
  const pool = [...items]
  const picked = []
  while (pool.length && picked.length < count) picked.push(...pool.splice(randomInt(pool.length), 1))
  return picked
}
