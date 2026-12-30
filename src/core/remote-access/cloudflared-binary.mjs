import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, lstat, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { delimiter, isAbsolute, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { gunzipSync } from 'node:zlib'
import { failure, privateDir } from './common.mjs'

// https://github.com/cloudflare/cloudflared/releases/tag/2026.12.2
// For Darwin the asset digest covers the archive, the release notes cover its executable (#1648 upstream).
export const release = '2026.12.2'
export const artifacts = {
  'darwin-x64': ['darwin-amd64.tgz', 'f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97', '9baf2bba0c2d8e7cf4e78e7a452cd69a045d4c02d4b46e2267d2bb8e5230bbe7'],
  'darwin-arm64': ['darwin-arm64.tgz', '9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3', 'fc141a98e7ea45a691b9c5b72fde614b1e5f17bf4ae3e499084a8da6d6595082'],
  'linux-x64': ['linux-amd64', '758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2'],
  'linux-arm64': ['linux-arm64', '4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947'],
  'linux-ia32': ['linux-386', 'ebd67ce26bd6853563b4c1d54ab08f9a48dae125a5de07fd3274c9e1dccc85a2'],
  'linux-arm': ['linux-arm', 'e175a36a85d351d0eb2078bd1f7b7b1ce65330644ab85ce30849244f4eb60010'],
  'win32-x64': ['windows-amd64.exe', '6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264'],
  'win32-ia32': ['windows-386.exe', '017709a6d7e6bebb1e6691a0e856002a78ba1431531a31495ce85a04c69305b1'],
}
const MAX_BYTES = 128 * 1024 * 1024
const official = 'https://github.com/cloudflare/cloudflared/releases/download/'
const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'

async function download(asset, signal, base = process.env.INFINITE_CODE_CLOUDFLARED_MIRROR || official) {
  let url = new URL(release + '/cloudflared-' + asset, base.replace(/\/?$/, '/'))
  const hosts = new Set([url.hostname, 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'])
  for (let i = 0; i < 4; i++) {
    if (url.protocol !== 'https:' || url.username || url.password || !hosts.has(url.hostname)) break
    const res = await fetch(url, { signal, redirect: 'manual' })
    if (res.ok && res.body) return res.body
    await res.body?.cancel()
    if (res.status < 300 || res.status >= 400 || !res.headers.get('location')) break
    url = new URL(res.headers.get('location'), url)
  }
  throw failure('binary')
}

// Extract only the bytes of a single regular file. Archive paths never go to the filesystem.
function unpack(tgz) {
  const buf = gunzipSync(tgz, { maxOutputLength: MAX_BYTES })
  for (let i = 0; i + 512 <= buf.length;) {
    const name = buf.toString('utf8', i, i + 100).split('\0')[0]
    const len = parseInt(buf.toString('ascii', i + 124, i + 136), 8)
    const type = buf[i + 156]
    if (!name || !Number.isSafeInteger(len) || len < 0 || i + 512 + len > buf.length) break
    if (/^(\.\/)?cloudflared$/.test(name) && (type === 0 || type === 48)) return buf.subarray(i + 512, i + 512 + len)
    if (type !== 120 && type !== 103) break // extended headers only
    i += 512 + Math.ceil(len / 512) * 512
  }
  throw failure('integrity')
}

async function digest(path) {
  const hash = createHash('sha256')
  for await (const buf of createReadStream(path)) hash.update(buf)
  return hash.digest('hex')
}

async function systemBinary(cache, paths) {
  for (const dir of paths.split(delimiter)) {
    if (!isAbsolute(dir)) continue
    try {
      const path = await realpath(join(dir, exe))
      if (path.startsWith(resolve(cache) + sep) || path.startsWith(process.cwd() + sep)) continue
      const st = await lstat(path)
      if (!st.isFile() || (process.platform !== 'win32' && (st.mode & 0o002))) continue
      const version = execFileSync(path, ['--version'], { timeout: 3000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      const match = /cloudflared version (\d+)\.(\d+)\./.exec(version)
      if (!match || Number(match[1]) * 100 + Number(match[2]) < 202504) continue
      const help = execFileSync(path, ['tunnel', 'run', '--help'], { timeout: 3000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      if (help.includes('--token-file')) return path
    } catch {}
  }
  throw failure('binary')
}

export function binaryManager(dataDir, { get = download, artifact = artifacts[process.platform + '-' + process.arch], paths = process.env.PATH || '', timeout = 90_000 } = {}) {
  const cache = join(dataDir, 'cloudflared')
  let pending
  let info = { phase: 'idle', version: release }
  async function acquire(signal) {
    if (!artifact) return systemBinary(cache, paths)
    const [asset, archive, binary = archive] = artifact
    const target = join(cache, release + '-' + asset.replace('.tgz', ''))
    const tmp = join(cache, randomUUID() + '.part')
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)])
    let temporary = false
    try {
      privateDir(cache)
      const st = await lstat(target).catch(() => null)
      if (st) {
        if (!st.isFile() || st.nlink !== 1 || st.size > MAX_BYTES || await digest(target) !== binary) {
          await rm(target, { force: true }).catch(() => {})
          throw failure('integrity')
        }
        await chmod(target, 0o700)
        return target
      }
      info = { phase: 'downloading', version: release, bytes: 0 }
      const stream = await get(asset, deadline)
      const hash = createHash('sha256')
      const output = createWriteStream(tmp, { flags: 'wx', mode: 0o600 })
      output.once('open', () => { temporary = true })
      await pipeline(stream, async function* (input) {
        for await (const chunk of input) {
          info.bytes += chunk.length
          if (info.bytes > MAX_BYTES) throw failure('integrity')
          hash.update(chunk)
          yield chunk
        }
      }, output, { signal: deadline })
      if (hash.digest('hex') !== archive) throw failure('integrity')
      if (asset.endsWith('.tgz')) {
        let bytes
        try { bytes = unpack(await readFile(tmp)) } catch { throw failure('integrity') }
        await writeFile(tmp, bytes)
        if (await digest(tmp) !== binary) throw failure('integrity')
      }
      deadline.throwIfAborted()
      await chmod(tmp, 0o700)
      await rename(tmp, target)
      temporary = false
      return target
    } catch (err) {
      signal.throwIfAborted()
      if (err.reason === 'integrity') throw err
      return systemBinary(cache, paths)
    } finally {
      if (temporary) await rm(tmp, { force: true })
    }
  }
  return {
    status: () => ({ ...info }),
    ensure(signal = new AbortController().signal) {
      pending ??= acquire(signal).then(path => {
        info = { ...info, phase: path.startsWith(cache + sep) ? 'cached' : 'system' }
        return path
      }, err => { info.phase = 'error'; throw err }).finally(() => { pending = null })
      return pending
    },
  }
}
