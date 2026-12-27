import assert from 'node:assert/strict'
import { inflateSync } from 'node:zlib'

/** Minimal zero-dep PNG decoder (RGB/RGBA 8-bit) for the screenshots of the render tests: `{ width, height, bpp, pixels }`. */
export function decodePng(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'valid PNG signature')
  let pos = 8
  let width = 0
  let height = 0
  let colorType = 6
  const idat = []
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii')
    const data = buf.subarray(pos + 8, pos + 8 + len)
    pos += 12 + len
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      colorType = data[9]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  const raw = inflateSync(Buffer.concat(idat))
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const pixels = new Uint8Array(height * stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const rowIn = y * (stride + 1) + 1
    const rowOut = y * stride
    for (let x = 0; x < stride; x++) {
      const v = raw[rowIn + x]
      const a = x >= bpp ? pixels[rowOut + x - bpp] : 0
      const b = y > 0 ? pixels[rowOut - stride + x] : 0
      const c = (x >= bpp && y > 0) ? pixels[rowOut - stride + x - bpp] : 0
      let out = v
      if (filter === 1) out = (v + a) & 255
      else if (filter === 2) out = (v + b) & 255
      else if (filter === 3) out = (v + ((a + b) >> 1)) & 255
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c)
        out = (v + pr) & 255
      }
      pixels[rowOut + x] = out
    }
  }
  return { width, height, bpp, pixels }
}
