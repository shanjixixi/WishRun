// QR Model 2, byte mode, level L. V3 fits short links; V11 covers a full DNS name, port and /go.
// No network or tracking pixels: the input is always a normalized ASCII address.
function multiply(a, b) {
  let n = 0
  for (; b; b >>= 1) {
    if (b & 1) n ^= a
    a = (a << 1) ^ (a & 128 ? 0x11d : 0)
  }
  return n
}

function parity(bytes, degree) {
  let poly = [1], root = 1
  for (let i = 0; i < degree; i++) {
    poly = [...poly, 0].map((n, j) => j ? n ^ multiply(poly[j - 1], root) : n)
    root = multiply(root, 2)
  }
  const work = [...bytes, ...Array(degree).fill(0)]
  for (let i = 0; i < bytes.length; i++) {
    const top = work[i]
    for (let j = 0; j <= degree; j++) work[i + j] ^= multiply(top, poly[j])
  }
  return work.slice(bytes.length)
}

function codewords(input, short) {
  const [blocks, size, ecc] = short ? [1, 55, 15] : [4, 81, 20]
  const bits = []
  const add = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >> i) & 1)
  }
  add(4, 4)
  add(input.length, short ? 8 : 16)
  for (const byte of input) add(byte, 8)
  add(0, 4)
  for (let i = 0; bits.length < size * blocks * 8; i++) add(i % 2 ? 17 : 236, 8)
  const rows = Array.from({ length: blocks }, (_, i) => {
    const data = Array.from({ length: size }, (_, j) => {
      const offset = (i * size + j) * 8
      return bits.slice(offset, offset + 8).reduce((n, bit) => n * 2 + bit, 0)
    })
    return [...data, ...parity(data, ecc)]
  })
  bits.length = 0
  for (let i = 0; i < size + ecc; i++) for (const row of rows) add(row[i], 8)
  return bits
}

export function addressQr(value) {
  const input = new TextEncoder().encode(value)
  if (input.length > 321) throw new RangeError('address')
  const short = input.length <= 53
  const n = short ? 29 : 61
  const bits = codewords(input, short)
  const grid = Array.from({ length: n }, () => Array(n).fill(null))
  const put = (x, y, bit) => { if (x >= 0 && x < n && y >= 0 && y < n) grid[y][x] = Boolean(bit) }
  const square = (x, y, r, dark) => {
    for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) put(x + i, y + j, dark(Math.max(Math.abs(i), Math.abs(j))))
  }
  for (const [x, y] of [[3, 3], [n - 4, 3], [3, n - 4]]) square(x, y, 4, d => d !== 2 && d !== 4)
  const centers = short ? [6, 22] : [6, 30, 54]
  for (const x of centers) for (const y of centers) if (grid[y][x] === null) square(x, y, 2, d => d !== 1)
  for (let i = 8; i < n - 8; i++) {
    if (grid[6][i] === null) put(i, 6, i % 2 === 0)
    if (grid[i][6] === null) put(6, i, i % 2 === 0)
  }
  if (!short) {
    let rem = 11
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ (rem & 2048 ? 0x1f25 : 0)
    for (let i = 0; i < 18; i++) {
      const a = n - 11 + i % 3, b = Math.floor(i / 3), bit = ((11 << 12 | rem) >> i) & 1
      put(a, b, bit)
      put(b, a, bit)
    }
  }
  // The two identical copies of format information encode level L / mask 0.
  for (let i = 0; i < 15; i++) {
    const bit = (0x77c4 >> i) & 1
    put(8, i < 6 ? i : i < 8 ? i + 1 : n - 15 + i, bit)
    put(i < 8 ? n - 1 - i : i === 8 ? 7 : 14 - i, 8, bit)
  }
  put(8, n - 8, true)
  let index = 0, up = true
  for (let col = n - 1; col > 0; col -= 2) {
    if (col === 6) col--
    for (let k = 0; k < n; k++) {
      const y = up ? n - 1 - k : k
      for (const x of [col, col - 1]) if (grid[y][x] === null) put(x, y, Boolean(bits[index++]) !== ((x + y) % 2 === 0))
    }
    up = !up
  }
  return grid
}
