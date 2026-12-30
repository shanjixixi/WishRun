// The archive language is deliberately smaller than tar. Each header must equal the
// canonical header for the *next* expected regular file. No archive name reaches fs.
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from 'node:crypto'
import { appendFileSync, closeSync, createReadStream, createWriteStream, openSync, readSync, statSync, statfsSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { createGunzip, createGzip } from 'node:zlib'
import { BACKUP_DATABASES } from '../backup.mjs'
import { MAX_USER_VERSION } from '../database-failure.mjs'
import { VERSION } from '../../shared/version.mjs'

const MiB = 1024 ** 2
export const LIMITS = { upload: 16384 * MiB, total: 24576 * MiB, db: 6144 * MiB, asset: 512 * MiB, json: 32 * MiB, files: 100000 }
const magic = Buffer.from('WRBACKUP\x01\x01')
const headerBytes = magic.length + 28
const padding = size => (512 - size % 512) % 512
const hash = () => createHash('sha256')
export const digest = value => hash().update(value).digest('hex')
export function check(ok, reason = 'invalid') {
  if (!ok) throw Object.assign(new Error('Migration: ' + reason), { migrationReason: reason })
}

// Only the exporter emits this JSON. This also rejects duplicate (including escaped)
// keys, invalid UTF-8, trailing content and noncanonical numbers.
export function readManifest(buf) {
  const m = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(buf))
  check(Buffer.from(JSON.stringify(m)).equals(buf))
  const visit = (v, depth) => {
    check(depth <= 12)
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) {
      check(!['__proto__', 'constructor', 'prototype'].includes(k))
      visit(x, depth + 1)
    }
  }
  visit(m, 0)
  const supported = s => {
    if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(s)) return false
    const parts = VERSION.split('.').map(Number)
    for (const [i, n] of s.split('.').map(Number).entries()) if (n !== parts[i]) return n < parts[i]
    return true
  }
  check(m.app === 'infinite-code' && m.formatVersion === 1 && supported(m.source?.version)
    && supported(m.minimumReader) && m.required?.length === 0, 'version')
  check(['full', 'redacted', 'strict'].includes(m.options?.scope) && ['win32', 'posix'].includes(m.source.paths))
  check(m.options.history === (m.options.scope !== 'strict') && m.options.credentials === (m.options.scope === 'full'))
  check(Array.isArray(m.databases) && m.databases.length === 2 && Array.isArray(m.assets) && m.assets.length + 4 <= LIMITS.files)
  check(m.options.history || !m.assets.length)
  check(!m.private || m.options.credentials && m.private.kind === 'cloudflare' && m.private.bytes <= 65536)
  check(!!m.private === m.options.cloudflare)
  for (const [i, row] of m.databases.entries()) {
    check(row.name === BACKUP_DATABASES[i] && row.userVersion === MAX_USER_VERSION, 'version')
    check(/^[a-f0-9]{64}$/.test(row.schema))
  }
  let size = buf.length + 1536 + padding(buf.length)
  for (const [name, entry] of members(m)) {
    check(Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 && /^[0-9a-f]{64}$/.test(entry.sha256))
    check(entry.bytes <= (name.startsWith('db/') ? LIMITS.db : LIMITS.asset), 'limit')
    size += 512 + entry.bytes + padding(entry.bytes)
  }
  check(size <= LIMITS.total, 'limit')
  return m
}

function * members(m) {
  for (const row of m.databases) yield ['db/' + row.name, row]
  for (const [i, row] of m.assets.entries()) yield ['assets/' + i, row]
  if (m.private) yield ['private/cloudflare.secret', m.private]
}

function header(name, size) {
  const out = Buffer.alloc(512)
  out.write(name)
  const oct = (n, width) => n.toString(8).padStart(width, '0') + '\0'
  out.write(oct(0o600, 7) + oct(0, 7) + oct(0, 7) + oct(size, 11) + oct(0, 11) + '        0', 100)
  out.write('ustar\0' + '00', 257)
  out.write(oct(out.reduce((a, b) => a + b, 0), 6) + ' ', 148)
  return out
}

function keyFor(password, head) {
  check(typeof password === 'string' && password.length >= 10 && password.length <= 256, 'password')
  return promisify(scrypt)(password, head.subarray(magic.length, -12), 32, { N: 131072, r: 8, p: 1, maxmem: 256 * MiB })
}
export function bounded(limit) {
  return async function * (input) {
    let n = 0
    for await (const buf of input) {
      n += buf.length
      check(n <= limit, 'limit')
      yield buf
    }
  }
}

export async function seal(file, password, manifest, sources) {
  const json = Buffer.from(JSON.stringify(manifest))
  check(json.length <= LIMITS.json, 'limit')
  readManifest(json)
  async function * tar() {
    yield header('manifest.json', json.length)
    yield json
    yield Buffer.alloc(padding(json.length))
    for (const [name, entry] of members(manifest)) {
      yield header(name, entry.bytes)
      const sha = hash()
      let total = 0
      for await (const chunk of createReadStream(sources.get(entry))) {
        total += chunk.length
        sha.update(chunk)
        yield chunk
      }
      check(total === entry.bytes && sha.digest('hex') === entry.sha256, 'changed')
      yield Buffer.alloc(padding(total))
    }
    yield Buffer.alloc(1024)
  }
  const head = Buffer.concat([magic, randomBytes(28)])
  const key = await keyFor(password, head)
  const cipher = createCipheriv('aes-256-gcm', key, head.subarray(-12))
  key.fill(0)
  cipher.setAAD(head)
  const output = createWriteStream(file, { flags: 'wx', mode: 0o600 })
  output.write(head)
  await pipeline(tar(), createGzip(), cipher, bounded(LIMITS.upload - head.length - 16), output)
  appendFileSync(file, cipher.getAuthTag())
}

// Authentication and inflation are two separate passes. No parser sees provisional plaintext.
export async function unseal(file, password, dir) {
  const size = statSync(file).size
  check(size <= LIMITS.upload && size > headerBytes + 16)
  const head = Buffer.alloc(headerBytes), tag = Buffer.alloc(16)
  const fd = openSync(file, 'r')
  try {
    check(readSync(fd, head, 0, head.length, 0) === head.length && readSync(fd, tag, 0, 16, size - 16) === 16)
  } finally { closeSync(fd) }
  check(head.subarray(0, magic.length).equals(magic), 'version')
  const key = await keyFor(password, head)
  const cipher = createDecipheriv('aes-256-gcm', key, head.subarray(-12))
  key.fill(0)
  cipher.setAAD(head).setAuthTag(tag)
  const tmp = join(dir, 'sealed.gz')
  try {
    await pipeline(createReadStream(file, { start: head.length, end: size - 17 }), cipher, createWriteStream(tmp, { flags: 'wx', mode: 0o600 }))
    return await pipeline(createReadStream(tmp), createGunzip(), bounded(LIMITS.total), input => unpack(input, dir))
  } finally { try { unlinkSync(tmp) } catch {} }
}

export async function unpack(input, dir) {
  const it = input[Symbol.asyncIterator]()
  let rest = Buffer.alloc(0)
  async function take(n, consume) {
    while (n) {
      if (!rest.length) {
        const next = await it.next()
        check(!next.done)
        rest = next.value
      }
      const part = rest.subarray(0, n)
      consume(part)
      n -= part.length
      rest = rest.subarray(part.length)
    }
  }
  async function buffer(n) {
    const buf = Buffer.alloc(n)
    let pos = 0
    await take(n, part => { pos += part.copy(buf, pos) })
    return buf
  }
  const zeros = n => take(n, part => check(!part.some(Boolean)))
  const first = await buffer(512)
  const len = parseInt(first.toString('ascii', 124, 135), 8)
  check(len > 0 && len <= LIMITS.json && first.equals(header('manifest.json', len)))
  const manifest = readManifest(await buffer(len))
  const space = statfsSync(dir)
  const needed = [...members(manifest)].reduce((bytes,[,entry])=>bytes+entry.bytes+space.bsize,0)
  check(space.bavail*space.bsize > needed + 64*MiB,'space')
  await zeros(padding(len))
  const files = new Map()
  for (const [name, entry] of members(manifest)) {
    check((await buffer(512)).equals(header(name, entry.bytes)))
    const path = join(dir, String(files.size))
    const out = openSync(path, 'wx', 0o600)
    const sha = hash()
    try {
      await take(entry.bytes, part => {
        sha.update(part)
        check(writeSync(out, part) === part.length, 'space')
      })
    } finally { closeSync(out) }
    check(sha.digest('hex') === entry.sha256)
    await zeros(padding(entry.bytes))
    files.set(entry, path)
  }
  await zeros(1024)
  check(!rest.length && (await it.next()).done)
  return { manifest, files }
}
