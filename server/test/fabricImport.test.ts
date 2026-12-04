import { describe, expect, it } from 'vitest'
import { Crypto, Environment } from '@matter/main'
import { CertificateAuthority, Noc, Rcac } from '@matter/protocol'
import { crc32, NvsType, parseNvs } from '../src/tools/nvs.js'
import {
  CHIP_TEST_IPK,
  asBuffer,
  chipKvsKey,
  compressedFabricId,
  operationalGroupKey,
  readFirmwareFabric,
  readTlv,
} from '../src/matter/fabricImport.js'

// ---- a minimal NVS v2 writer (test only) ----------------------------------------

type Item = { ns: string; key: string; type: number; value: number | string | Buffer }

function entry(ns: number, type: number, span: number, chunk: number, key: string, data: Buffer): Buffer {
  const e = Buffer.alloc(32, 0xff)
  e[0] = ns
  e[1] = type
  e[2] = span
  e[3] = chunk
  e.fill(0, 8, 24)
  e.write(key, 8, 'latin1')
  data.copy(e, 24)
  e.writeUInt32LE(crc32(Buffer.concat([e.subarray(0, 4), e.subarray(8, 32)])), 4)
  return e
}

function buildNvs(items: Item[], pages = 4): Buffer {
  const img = Buffer.alloc(pages * 4096, 0xff)
  let page = 0
  let slot = 0
  const newPage = () => {
    const o = page * 4096
    img.writeUInt32LE(0xfffffffe, o)
    img.writeUInt32LE(page, o + 4)
    img[o + 8] = 0xfe
  }
  newPage()
  const put = (entries: Buffer[]) => {
    if (slot + entries.length > 126) {
      img.writeUInt32LE(0xfffffffc, page * 4096)
      page++
      slot = 0
      newPage()
    }
    for (const e of entries) {
      const o = page * 4096
      e.copy(img, o + 64 + slot * 32)
      const bit = slot * 2
      img[o + 32 + (bit >> 3)] &= ~(1 << (bit & 7)) // 0b11 -> 0b10 (written)
      slot++
    }
  }
  const nsIndex = new Map<string, number>()
  for (const it of items) {
    if (!nsIndex.has(it.ns)) {
      nsIndex.set(it.ns, nsIndex.size + 1)
      const d = Buffer.alloc(8, 0xff)
      d[0] = nsIndex.get(it.ns)!
      put([entry(0, NvsType.U8, 1, 0xff, it.ns, d)])
    }
    const ns = nsIndex.get(it.ns)!
    if (Buffer.isBuffer(it.value)) {
      // BLOB_DATA chunk + BLOB_IDX, as nvs_set_blob writes them.
      const payload = Buffer.concat([it.value, Buffer.alloc((32 - (it.value.length % 32)) % 32, 0xff)])
      const d = Buffer.alloc(8, 0xff)
      d.writeUInt16LE(it.value.length, 0)
      d.writeUInt16LE(0xffff, 2)
      d.writeUInt32LE(crc32(it.value), 4)
      const span = 1 + payload.length / 32
      const chunks: Buffer[] = [entry(ns, NvsType.BLOB_DATA, span, 0, it.key, d)]
      for (let o = 0; o < payload.length; o += 32) chunks.push(payload.subarray(o, o + 32))
      put(chunks)
      const idx = Buffer.alloc(8, 0xff)
      idx.writeUInt32LE(it.value.length, 0)
      idx[4] = 1
      idx[5] = 0
      put([entry(ns, NvsType.BLOB_IDX, 1, 0xff, it.key, idx)])
    } else if (typeof it.value === 'number') {
      const d = Buffer.alloc(8, 0xff)
      d.writeUInt32LE(it.value, 0)
      put([entry(ns, NvsType.U32, 1, 0xff, it.key, d)])
    }
  }
  return img
}

const kvs = (key: string, value: Buffer): Item => ({ ns: 'CHIP_KVS', key: chipKvsKey(key), type: NvsType.BLOB_IDX, value })

/** KeySetData TLV with one stored (derived) key, as GroupDataProviderImpl writes it. */
function keysetTlv(key: Buffer): Buffer {
  const u16 = (tag: number, v: number) => Buffer.from([0x25, tag, v & 0xff, v >> 8])
  return Buffer.concat([
    Buffer.from([0x15]),
    u16(1, 0),
    u16(2, 1),
    Buffer.from([0x36, 3]),
    Buffer.from([0x15]),
    Buffer.from([0x27, 4]), Buffer.alloc(8),
    u16(5, 0x1234),
    Buffer.from([0x30, 6, 16]), key,
    Buffer.from([0x18]),
    Buffer.from([0x18]),
    u16(7, 0),
    Buffer.from([0x18]),
  ])
}

describe('NVS reader', () => {
  it('reads namespaced blobs and numbers, hashing long CHIP keys', () => {
    const img = buildNvs([
      { ns: 'chip-counters', key: 'reboot-count', type: NvsType.U32, value: 42 },
      kvs('short', Buffer.from('hello')),
      kvs('ExampleOpCredsCAKey0', Buffer.alloc(97, 7)),
    ])
    const e = parseNvs(img)
    expect(e.find(x => x.key === 'reboot-count')).toMatchObject({ namespace: 'chip-counters', value: 42 })
    expect((e.find(x => x.key === 'short')!.value as Buffer).toString()).toBe('hello')
    expect(chipKvsKey('ExampleOpCredsCAKey0')).toBe('b40f613de4f4313')
    expect((e.find(x => x.key === 'b40f613de4f4313')!.value as Buffer).length).toBe(97)
  })

  it('rejects an image with no pages', () => {
    expect(() => parseNvs(Buffer.alloc(8192, 0xff))).toThrow(/No NVS pages/)
  })
})

describe('TLV reader', () => {
  it('reads the fabric metadata record', () => {
    const v = readTlv(Buffer.from('1525001b132c010018', 'hex')) as { items: { tag?: number; value: unknown }[] }
    expect(v.items).toEqual([{ tag: 0, value: 0x131b }, { tag: 1, value: '' }])
  })
})

describe('readFirmwareFabric', () => {
  it('extracts the CA, fabric identity, IPK and node list from a firmware-style dump', async () => {
    const crypto = Environment.default.get(Crypto)
    const ca = await CertificateAuthority.create(crypto, true)
    const cfg = ca.config as CertificateAuthority.ConfigurationWithIcac
    const fabricId = 1n
    const nodeId = 112233n
    const opKey = await crypto.createKeyPair()
    const noc = asBuffer(await ca.generateNoc(opKey.publicKey, fabricId as never, nodeId as never))
    const rootPub = asBuffer(cfg.rootKeyPair!.publicKey)
    const cfid = compressedFabricId(rootPub, fabricId)
    const serial = (k: { publicKey: Uint8Array; privateKey: Uint8Array }) => Buffer.concat([asBuffer(k.publicKey), asBuffer(k.privateKey)])
    const u64s = (ids: number[]) => Buffer.concat(ids.map(id => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(id)); return b }))

    const img = buildNvs([
      kvs('ExampleOpCredsCAKey0', serial(cfg.rootKeyPair as never)),
      kvs('ExampleOpCredsICAKey0', serial(cfg.icacKeyPair as never)),
      kvs('f/1/r', asBuffer(cfg.rootCertBytes)),
      kvs('f/1/i', asBuffer(cfg.icacCertBytes)),
      kvs('f/1/n', noc),
      kvs('f/1/m', Buffer.from('1525001b132c010018', 'hex')),
      kvs('f/1/k/0', keysetTlv(operationalGroupKey(CHIP_TEST_IPK, cfid))),
      kvs('HEM_NodeIdCnt', u64s([9])),
      kvs('HEM_NodeList', u64s([3, 5, 8])),
    ])

    const f = readFirmwareFabric(img)
    expect(f.fabricId).toBe(1n)
    expect(f.controllerNodeId).toBe(112233n)
    expect(f.vendorId).toBe(0x131b)
    expect(f.ipkVerified).toBe(true)
    expect(f.ipk.equals(CHIP_TEST_IPK)).toBe(true)
    expect(f.compressedFabricId.equals(cfid)).toBe(true)
    expect(f.nodeIds).toEqual([3, 5, 8])
    expect(f.nextNodeId).toBe(9)
    expect(f.rcac.equals(asBuffer(cfg.rootCertBytes))).toBe(true)
    expect(f.icacCertId).toBe(cfg.icacCertId)
    expect(f.rootCertId).toBe(BigInt(Rcac.fromTlv(cfg.rootCertBytes).cert.subject.rcacId!))
    expect(BigInt(Noc.fromTlv(noc).cert.issuer.icacId!)).toBe(f.icacCertId)

    // A wrong IPK is reported, not silently accepted.
    expect(readFirmwareFabric(img, { ipk: Buffer.alloc(16, 1) }).ipkVerified).toBe(false)
  })

  it('refuses a dump without CA keys', () => {
    expect(() => readFirmwareFabric(buildNvs([kvs('f/1/r', Buffer.alloc(10))]))).toThrow(/No CA keys/)
  })
})
