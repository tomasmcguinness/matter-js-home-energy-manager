// Reader for ESP-IDF NVS partition images (format version 2, as written by
// nvs_flash): 4 KiB pages, each a 32-byte header, a 32-byte entry-state
// bitmap and 126 x 32-byte entries. Variable-length values (strings, blobs)
// occupy `span` consecutive entries; blobs larger than a page are split into
// BLOB_DATA chunks listed by a BLOB_IDX entry.
//
// Only reads; encrypted partitions (NVS encryption) are detected and refused.

const PAGE_SIZE = 4096
const ENTRY_SIZE = 32
const ENTRIES_PER_PAGE = 126
const FIRST_ENTRY = 64

const PAGE_ACTIVE = 0xfffffffe
const PAGE_FULL = 0xfffffffc
const PAGE_FREEING = 0xfffffff8

const ENTRY_WRITTEN = 2

export const NvsType = {
  U8: 0x01,
  I8: 0x11,
  U16: 0x02,
  I16: 0x12,
  U32: 0x04,
  I32: 0x14,
  U64: 0x08,
  I64: 0x18,
  SZ: 0x21,
  BLOB: 0x41,
  BLOB_DATA: 0x42,
  BLOB_IDX: 0x48,
} as const

export type NvsValue = number | bigint | string | Buffer

export interface NvsEntry {
  namespace: string
  key: string
  type: number
  value: NvsValue
}

interface Raw {
  seq: number
  order: number
  ns: number
  type: number
  span: number
  chunk: number
  key: string
  data: Buffer // the 8-byte data field
  payload?: Buffer // following span-1 entries
}

let crcTable: Uint32Array | undefined
/** zlib-compatible CRC-32 (the algorithm esp_rom_crc32_le computes with init 0xffffffff). */
export function crc32(buf: Uint8Array, init = 0xffffffff): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let i = 0; i < 256; i++) {
      let c = i
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[i] = c >>> 0
    }
  }
  let c = ~init >>> 0
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
  return ~c >>> 0
}

/** CRC of an entry header: everything except the CRC field itself (bytes 0-3 and 8-31). */
function entryCrc(e: Buffer): number {
  return crc32(Buffer.concat([e.subarray(0, 4), e.subarray(8, 32)]))
}

export class NvsError extends Error {}

/** Parse every live entry of an NVS image. Later writes of the same key win. */
export function parseNvs(image: Buffer): NvsEntry[] {
  if (image.length % PAGE_SIZE !== 0) throw new NvsError(`Image size ${image.length} is not a multiple of 4096`)
  const raws: Raw[] = []
  let order = 0
  let badCrc = 0
  let pages = 0

  for (let p = 0; p < image.length / PAGE_SIZE; p++) {
    const page = image.subarray(p * PAGE_SIZE, (p + 1) * PAGE_SIZE)
    const state = page.readUInt32LE(0)
    if (state !== PAGE_ACTIVE && state !== PAGE_FULL && state !== PAGE_FREEING) continue
    pages++
    const seq = page.readUInt32LE(4)
    const bitmap = page.subarray(32, 64)
    const stateOf = (i: number) => (bitmap[i >> 2] >> ((i & 3) * 2)) & 3

    for (let i = 0; i < ENTRIES_PER_PAGE; ) {
      if (stateOf(i) !== ENTRY_WRITTEN) {
        i++
        continue
      }
      const e = page.subarray(FIRST_ENTRY + i * ENTRY_SIZE, FIRST_ENTRY + (i + 1) * ENTRY_SIZE)
      const span = Math.max(1, e[2])
      if (e.readUInt32LE(4) !== entryCrc(e)) {
        badCrc++
        i += 1
        continue
      }
      const keyEnd = e.indexOf(0, 8)
      const key = e.subarray(8, keyEnd >= 8 && keyEnd < 24 ? keyEnd : 24).toString('latin1')
      const raw: Raw = { seq, order: order++, ns: e[0], type: e[1], span, chunk: e[3], key, data: Buffer.from(e.subarray(24, 32)) }
      if (span > 1) {
        raw.payload = Buffer.from(page.subarray(FIRST_ENTRY + (i + 1) * ENTRY_SIZE, FIRST_ENTRY + (i + span) * ENTRY_SIZE))
      }
      raws.push(raw)
      i += span
    }
  }
  if (pages === 0) throw new NvsError('No NVS pages found (wrong offset, or the partition is erased)')

  // Newest page first decides between duplicates (pages are written in seq order).
  raws.sort((a, b) => a.seq - b.seq || a.order - b.order)

  const namespaces = new Map<number, string>([[0, '']])
  for (const r of raws) if (r.ns === 0 && r.type === NvsType.U8) namespaces.set(r.data[0], r.key)

  const named = raws.filter(r => r.ns !== 0)
  if (named.length > 0 && namespaces.size === 1 && badCrc > named.length) {
    throw new NvsError('Entries do not verify: the partition looks NVS-encrypted, which this tool cannot read')
  }

  const latest = new Map<string, Raw>()
  const chunks = new Map<string, Raw>()
  for (const r of named) {
    const id = `${r.ns}\u0000${r.key}`
    if (r.type === NvsType.BLOB_DATA) chunks.set(`${id}\u0000${r.chunk}`, r)
    else latest.set(id, r)
  }

  const out: NvsEntry[] = []
  for (const [id, r] of latest) {
    const namespace = namespaces.get(r.ns) ?? `#${r.ns}`
    const value = decode(r, id, chunks)
    if (value !== undefined) out.push({ namespace, key: r.key, type: r.type, value })
  }
  return out
}

function decode(r: Raw, id: string, chunks: Map<string, Raw>): NvsValue | undefined {
  const d = r.data
  switch (r.type) {
    case NvsType.U8:
      return d.readUInt8(0)
    case NvsType.I8:
      return d.readInt8(0)
    case NvsType.U16:
      return d.readUInt16LE(0)
    case NvsType.I16:
      return d.readInt16LE(0)
    case NvsType.U32:
      return d.readUInt32LE(0)
    case NvsType.I32:
      return d.readInt32LE(0)
    case NvsType.U64:
      return d.readBigUInt64LE(0)
    case NvsType.I64:
      return d.readBigInt64LE(0)
    case NvsType.SZ:
    case NvsType.BLOB: {
      const size = d.readUInt16LE(0)
      const bytes = (r.payload ?? Buffer.alloc(0)).subarray(0, size)
      return r.type === NvsType.SZ ? bytes.toString('utf8').replace(/\0+$/, '') : bytes
    }
    case NvsType.BLOB_IDX: {
      const size = d.readUInt32LE(0)
      const count = d[4]
      const start = d[5]
      const parts: Buffer[] = []
      for (let c = 0; c < count; c++) {
        const chunk = chunks.get(`${id}\u0000${start + c}`)
        if (!chunk) return undefined // incomplete write
        parts.push((chunk.payload ?? Buffer.alloc(0)).subarray(0, chunk.data.readUInt16LE(0)))
      }
      const all = Buffer.concat(parts)
      return all.length >= size ? all.subarray(0, size) : undefined
    }
    default:
      return undefined
  }
}
