// Minimal zero-dependency ISO 18004 Byte-mode QR Code (EC Level L, Versions 1..10) SVG renderer.
// Supports payloads up to 271 UTF-8 bytes (plenty for Weixin QR login URLs).
// Copied from WoYun520/orca-mira-plugins src/qr-svg.mjs (MIT), unmodified.

const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x = x << 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0
  return EXP[LOG[a] + LOG[b]]
}

function rsGenerator(ecCount) {
  let poly = [1]
  for (let i = 0; i < ecCount; i++) {
    const next = new Array(poly.length + 1).fill(0)
    const factor = EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], factor)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data, ecCount) {
  const gen = rsGenerator(ecCount)
  const rem = new Uint8Array(ecCount)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0]
    for (let j = 0; j < ecCount - 1; j++) rem[j] = rem[j + 1]
    rem[ecCount - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor)
      }
    }
  }
  return rem
}

// EC Level L table for versions 1..10: [totalDataBytes, ecBytesPerBlock, blocksGroup1, dataPerBlock1, blocksGroup2, dataPerBlock2, alignPositions]
const VERSION_SPEC = {
  1: [19, 7, 1, 19, 0, 0, []],
  2: [34, 10, 1, 34, 0, 0, [6, 18]],
  3: [55, 15, 1, 55, 0, 0, [6, 22]],
  4: [80, 20, 1, 80, 0, 0, [6, 26]],
  5: [108, 26, 1, 108, 0, 0, [6, 30]],
  6: [136, 18, 2, 68, 0, 0, [6, 34]],
  7: [156, 20, 2, 78, 0, 0, [6, 22, 38]],
  8: [194, 24, 2, 97, 0, 0, [6, 24, 42]],
  9: [232, 30, 2, 116, 0, 0, [6, 26, 46]],
  10: [274, 18, 2, 68, 2, 69, [6, 28, 50]],
}

// Precomputed 15-bit BCH format info strings for EC Level L (01) and masks 0..7 (masked with 0x5412)
const FORMAT_L = [0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976]
// Precomputed 18-bit version info strings for versions 7..10
const VERSION_INFO = { 7: 0x07c94, 8: 0x085bc, 9: 0x09a99, 10: 0x0a4d3 }

function pickVersion(byteLen) {
  for (let v = 1; v <= 10; v++) {
    const [totalData] = VERSION_SPEC[v]
    const countBits = v <= 9 ? 8 : 16
    const overheadBytes = Math.ceil((4 + countBits) / 8)
    if (byteLen + overheadBytes <= totalData) return v
  }
  throw new Error(`QR payload too long (${byteLen} bytes, max 271)`)
}

function encodeCodewords(bytes, version) {
  const [totalData, ecPerBlock, b1, d1, b2, d2] = VERSION_SPEC[version]
  const bits = []
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1)
  }
  pushBits(0b0100, 4) // Byte mode
  pushBits(bytes.length, version <= 9 ? 8 : 16)
  for (const b of bytes) pushBits(b, 8)
  const capBits = totalData * 8
  pushBits(0, Math.min(4, capBits - bits.length))
  while (bits.length % 8 !== 0) bits.push(0)
  const dataBytes = []
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j]
    dataBytes.push(byte)
  }
  const pads = [0xec, 0x11]
  let pi = 0
  while (dataBytes.length < totalData) dataBytes.push(pads[pi++ & 1])

  const blocks = []
  let offset = 0
  for (let i = 0; i < b1; i++) {
    const slice = dataBytes.slice(offset, offset + d1)
    offset += d1
    blocks.push({ data: slice, ec: rsRemainder(slice, ecPerBlock) })
  }
  for (let i = 0; i < b2; i++) {
    const slice = dataBytes.slice(offset, offset + d2)
    offset += d2
    blocks.push({ data: slice, ec: rsRemainder(slice, ecPerBlock) })
  }

  const out = []
  const maxData = Math.max(d1, d2)
  for (let i = 0; i < maxData; i++) {
    for (const blk of blocks) {
      if (i < blk.data.length) out.push(blk.data[i])
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const blk of blocks) out.push(blk.ec[i])
  }
  return out
}

function buildMatrix(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8')
  const version = pickVersion(bytes.length)
  const size = version * 4 + 17
  const mod = Array.from({ length: size }, () => new Int8Array(size).fill(-1))
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size))

  const setFunc = (r, c, v) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      mod[r][c] = v ? 1 : 0
      isFunc[r][c] = 1
    }
  }

  // Finder patterns + separators
  const placeFinder = (tr, tc) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = tr + dr
        const c = tc + dc
        if (r < 0 || r >= size || c < 0 || c >= size) continue
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const dark =
          inOuter &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4))
        setFunc(r, c, dark)
      }
    }
  }
  placeFinder(0, 0)
  placeFinder(0, size - 7)
  placeFinder(size - 7, 0)

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  // Alignment patterns
  const align = VERSION_SPEC[version][6]
  for (const ar of align) {
    for (const ac of align) {
      if (isFunc[ar][ac]) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1
          setFunc(ar + dr, ac + dc, dark)
        }
      }
    }
  }

  // Dark module + reserve format areas
  setFunc(size - 8, 8, true)
  for (let i = 0; i < 9; i++) {
    if (!isFunc[8][i]) setFunc(8, i, false)
    if (!isFunc[i][8]) setFunc(i, 8, false)
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false)
    setFunc(size - 1 - i, 8, false)
  }

  // Version info for >= 7
  if (version >= 7 && VERSION_INFO[version]) {
    const vbits = VERSION_INFO[version]
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((vbits >>> i) & 1)
      const r = Math.floor(i / 3)
      const c = size - 11 + (i % 3)
      setFunc(r, c, bit)
      setFunc(c, r, bit)
    }
  }

  // Place data codewords in zigzag order
  const codewords = encodeCodewords(bytes, version)
  let bitIdx = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((right + 1) & 2) === 0
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step
      for (let j = 0; j < 2; j++) {
        const c = right - j
        if (isFunc[r][c]) continue
        const bit = bitIdx < totalBits ? (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1 : 0
        bitIdx++
        mod[r][c] = bit
      }
    }
  }

  // Apply mask 0 (simple, reliable; standard mask condition (r + c) % 2 === 0) and write format info
  const maskIdx = 0
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunc[r][c] && ((r + c) & 1) === 0) {
        mod[r][c] ^= 1
      }
    }
  }

  const fmt = FORMAT_L[maskIdx]
  for (let i = 0; i <= 5; i++) mod[8][i] = (fmt >>> (14 - i)) & 1
  mod[8][7] = (fmt >>> 8) & 1
  mod[8][8] = (fmt >>> 7) & 1
  mod[7][8] = (fmt >>> 6) & 1
  for (let i = 9; i < 15; i++) mod[14 - i][8] = (fmt >>> (14 - i)) & 1
  for (let i = 0; i < 8; i++) mod[8][size - 1 - i] = (fmt >>> i) & 1
  for (let i = 0; i < 7; i++) mod[size - 7 + i][8] = (fmt >>> (14 - i)) & 1

  return { size, mod }
}

export function renderQrSvgDataUrl(text, modulePx = 6, quietModules = 3) {
  const { size, mod } = buildMatrix(text)
  const total = (size + quietModules * 2) * modulePx
  let paths = ''
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (mod[r][c] === 1) {
        const x = (c + quietModules) * modulePx
        const y = (r + quietModules) * modulePx
        paths += `M${x},${y}h${modulePx}v${modulePx}h-${modulePx}z`
      }
    }
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${total}" height="${total}" shape-rendering="crispEdges">` +
    `<rect width="100%" height="100%" fill="#ffffff"/>` +
    `<path d="${paths}" fill="#111827"/>` +
    `</svg>`
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`
}

export function buildQrMatrix(text) {
  return buildMatrix(text)
}
