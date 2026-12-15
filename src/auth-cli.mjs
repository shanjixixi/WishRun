// #72 `node main.mjs --set-password` / `--disable-auth`: manage the login without the web UI.
//
// The password comes from the IC_PASSWORD environment variable or stdin (a hidden, typed-twice prompt on a TTY;
// the first line otherwise). It is never accepted as a command-line argument: argv is visible to every local user
// through `ps` and lands in shell history. Nothing here prints the password or its hash.
//
// The kernel reads the auth config per request, so this works while the kernel is running (SQLite WAL +
// busy_timeout); the change applies to the next request. The kernel.lock is deliberately not taken.
import { resolve } from 'node:path'
import { DEFAULT_DATA_DIR, STUDIO_PLUGINS_ROOT, isInsideStudioPlugins } from './config.mjs'
import { openCoreDb } from './core/db.mjs'
import { setPasswordInDb } from './auth.mjs'

function readHiddenLine(prompt, { stdin = process.stdin, stderr = process.stderr } = {}) {
  return new Promise((ok, fail) => {
    stderr.write(prompt)
    let buf = ''
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    const done = (err, value) => {
      stdin.setRawMode(false)
      stdin.pause()
      stdin.off('data', onData)
      stderr.write('\n')
      if (err) fail(err)
      else ok(value)
    }
    const onData = chunk => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(null, buf)
        if (ch === '\u0003') return done(new Error('已取消'))
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1)
        else if (ch >= ' ') buf += ch
      }
    }
    stdin.on('data', onData)
  })
}

async function readStdinFirstLine(stdin = process.stdin) {
  const chunks = []
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0]
}

async function obtainPassword({ env = process.env, stdin = process.stdin } = {}) {
  if (typeof env.IC_PASSWORD === 'string' && env.IC_PASSWORD !== '') return env.IC_PASSWORD
  if (stdin.isTTY) {
    const first = await readHiddenLine('新密码（输入不回显）：')
    const second = await readHiddenLine('再输入一次：')
    if (first !== second) throw new Error('两次输入的密码不一致')
    return first
  }
  return readStdinFirstLine(stdin)
}

/** Returns a process exit status (0 ok, 1 failure, 2 usage error). */
export async function runAuthCli(args, { env = process.env, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  if (typeof args['set-password'] === 'string') {
    stderr.write('拒绝执行：不要在命令行参数里写密码（ps 与 shell 历史可见）。请用 IC_PASSWORD 环境变量或标准输入。\n')
    return 2
  }
  const dataDir = resolve(String((typeof args['data-dir'] === 'string' && args['data-dir']) || env.INFINITE_CODE_DATA_DIR || DEFAULT_DATA_DIR))
  if (isInsideStudioPlugins(dataDir)) {
    stderr.write(`refusing --data-dir inside the protected Studio plugin tree (${STUDIO_PLUGINS_ROOT})\n`)
    return 2
  }
  let db = null
  try {
    db = openCoreDb({ dataDir })
    if (args['disable-auth'] === true && args['set-password'] === undefined) {
      db.updateAuthConfig({ enabled: false })
      stdout.write(`已关闭登录（${db.dbPath}）。用户名与密码哈希保留，可在设置页重新开启。\n`)
      return 0
    }
    const password = await obtainPassword({ env, stdin })
    const username = typeof args.username === 'string' ? args.username : undefined
    const out = await setPasswordInDb(db, { password, username, enable: args['enable-auth'] === true })
    const p = out.params
    stdout.write([
      `已为用户「${out.username}」设置密码（scrypt N=${p.N} r=${p.r} p=${p.p}，随机盐）；旧会话已全部失效。`,
      `登录：${out.enabled ? '已开启' : '未开启（加 --enable-auth 开启，或到 设置 → 运行环境 → 登录与访问安全 打开）'}`,
      `数据库：${db.dbPath}`,
    ].join('\n') + '\n')
    return 0
  } catch (err) {
    stderr.write(`设置失败：${String(err?.message || err)}\n`)
    return 1
  } finally {
    try { db?.close?.() } catch {}
  }
}
