import { randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { parsePasswordHash } from '../../auth.mjs'

// Only these reasons cross the boundary. Never serialize provider errors, request bodies or child output.
export const reasons = {
  auth: '请先设置密码并开启登录保护',
  secure: '请在本机或可信 HTTPS 入口设置凭据',
  invalid: '请检查输入的域名、地址或选项',
  stale: '配置已变化，请刷新后重试',
  busy: '操作正在进行，请稍后重试',
  token: 'API Token 不可用，请检查有效期和账号',
  zones: '无法读取域名，请检查 Zone:Read 权限和授权范围',
  zone: '域名未激活或未完整接入 Cloudflare',
  ns: '域名 NS 与 Cloudflare 分配的服务器不符，或委派尚未生效',
  tunnel: '无法配置隧道，请检查 Cloudflare Tunnel:Edit 权限',
  dns: '无法配置解析，请检查 DNS:Edit 权限和域名授权范围',
  conflict: '已有同名资源或记录已被修改，请换一个前缀或检查云端配置',
  limited: 'Cloudflare 请求过多，请稍后重试',
  upstream: 'Cloudflare 请求失败，请检查网络并重试',
  cleanup: '云端变更未能完全撤回，请核对隧道和 DNS 记录',
  binary: '无法获取兼容的 cloudflared，请检查网络或系统安装',
  integrity: '程序摘要校验失败，已拒绝执行',
  credential: '无法安全地保存或读取凭据',
  exited: '隧道进程异常退出',
  timeout: '公网核验超时，请检查 DNS、端口和转发规则',
  identity: '入口未指向当前内核，请检查转发目标和原始 Host',
  unsafe: '只接受公网域名根地址，不允许内网、保留地址或重定向',
  tls: 'HTTPS 证书或 TLS 握手失败',
  http: '当前为明文 HTTP，请改用 HTTPS',
  login: '登录状态检测失败，请检查代理转发规则',
  sse: '事件流不可用，请关闭代理缓冲后复检',
  lan: '没有成功监听的内网地址，请检查网卡和端口',
  loopback: '当前 HTTP 监听未覆盖本机回环地址',
  failed: '远程访问操作失败，请检查配置后重试',
}

export function failure(reason, status = 400) {
  return Object.assign(new Error(reasons[reason]), { code: 'REMOTE_ACCESS_FAILED', status, reason })
}
export function reasonOf(err, fallback = 'failed') {
  return Object.hasOwn(reasons, err?.reason) ? err.reason : fallback
}
export function protectedLogin(cfg) {
  return Boolean(cfg?.enabled && cfg.username && parsePasswordHash(cfg.passwordHash))
}

export function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = lstatSync(dir)
  if (!st.isDirectory()) throw failure('credential')
  if (process.platform === 'win32') {
    const user = process.env.USERNAME
    if (!user || !process.env.SystemRoot) throw failure('credential')
    execFileSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'),
      [dir, '/inheritance:r', '/grant:r', user + ':(OI)(CI)F'], { stdio: 'ignore', windowsHide: true, timeout: 3000 })
  } else if (st.mode & 0o077) chmodSync(dir, 0o700)
  return dir
}

// Under the existing /api/local-file deny root, outside both SQLite databases.
export function credentials(dataDir) {
  const parent = join(dataDir, 'auth')
  const dir = join(parent, 'remote-access')
  const api = join(dir, 'cloudflare.secret')
  function prepare() {
    mkdirSync(parent, { recursive: true, mode: 0o700 })
    if (!lstatSync(parent).isDirectory()) throw failure('credential')
    privateDir(dir)
  }
  function read() {
    try {
      if (!lstatSync(parent).isDirectory() || !lstatSync(dir).isDirectory()) throw failure('credential')
      const st = lstatSync(api)
      if (!st.isFile() || st.nlink !== 1 || (process.platform !== 'win32' && ((st.mode | lstatSync(dir).mode) & 0o077))) throw failure('credential')
      return readFileSync(api, 'utf8')
    } catch (err) {
      if (err.code === 'ENOENT') return ''
      throw failure('credential')
    }
  }
  function write(value, persistent = false) {
    try { prepare() } catch { throw failure('credential') }
    const temp = join(dir, randomUUID() + '.secret')
    try {
      writeFileSync(temp, value, { mode: 0o600, flag: 'wx' })
      if (persistent) renameSync(temp, api)
      return temp
    } catch {
      rmSync(temp, { force: true })
      throw failure('credential')
    }
  }
  return { read, write, dir }
}
