// Read the controller fabric out of the ESP32 firmware's NVS partition, so the
// matter.js controller can take over the same fabric without re-commissioning
// any device.
//
// esp-matter's controller (CONFIG_TEST_OPERATIONAL_CREDS_ISSUER) uses CHIP's
// ExampleOperationalCredentialsIssuer, which keeps everything in NVS namespace
// "CHIP_KVS" (keys over 15 chars are stored as the first 15 lowercase hex
// chars of their SHA-1):
//   ExampleOpCredsCAKey<i> / ExampleOpCredsICAKey<i>   P256SerializedKeypair: pub(65) || priv(32)
//   f/<idx>/r, f/<idx>/i, f/<idx>/n                    RCAC / ICAC / NOC (Matter TLV)
//   f/<idx>/m                                          { 0: vendorId, 1: label }
//   f/<idx>/k/0                                        IPK keyset; stores the *derived* operational key
//   HEM_NodeIdCnt, HEM_NodeList                        the firmware's node id counter / node list
// The controller's own operational key is ephemeral (regenerated every boot),
// so it is not migrated: matter.js issues a fresh NOC for the same node id
// from the imported CA.

import { createECDH, createHash, hkdfSync } from 'node:crypto'
import { Icac, Noc, Rcac } from '@matter/protocol'
import makeMdns from 'multicast-dns'
import { scanInterfaces } from '../net/mdnsResponder.js'
import { parseNvs, type NvsEntry } from '../tools/nvs.js'

const KVS = 'CHIP_KVS'
/** CHIP's GroupTesting::DefaultIpkValue, the IPK esp-matter's commissioner installs. */
export const CHIP_TEST_IPK = Buffer.from('temporary ipk 01', 'ascii')

export interface KeyPair {
  publicKey: Buffer // 65-byte uncompressed
  privateKey: Buffer // 32 bytes
}

export interface FirmwareFabric {
  fabricIndex: number
  fabricId: bigint
  controllerNodeId: bigint
  vendorId: number
  label: string
  rcac: Buffer
  icac?: Buffer
  rootCertId: bigint
  rootKeyIdentifier: Buffer
  rootKeyPair: KeyPair
  icacCertId?: bigint
  icacKeyIdentifier?: Buffer
  icacKeyPair?: KeyPair
  /** The raw IPK (epoch key) matter.js needs. */
  ipk: Buffer
  ipkVerified: boolean
  compressedFabricId: Buffer
  /** Device node ids the firmware commissioned (HEM_NodeList). */
  nodeIds: number[]
  /** The firmware's next node id (HEM_NodeIdCnt). */
  nextNodeId?: number
}

export class FabricImportError extends Error {}

/** The NVS key CHIP's ESP32 KVS uses for a logical key. */
export function chipKvsKey(key: string): string {
  return key.length < 16 ? key : createHash('sha1').update(key).digest('hex').slice(0, 15)
}

// ---- minimal Matter TLV reader (only what the fabric records need) -------------

type TlvValue = number | bigint | boolean | string | Buffer | null | TlvContainer
interface TlvContainer {
  kind: 'struct' | 'array' | 'list'
  items: { tag?: number; value: TlvValue }[]
}

export function readTlv(buf: Buffer): TlvValue {
  let pos = 0
  const readElement = (): { tag?: number; value: TlvValue } | 'end' => {
    const control = buf[pos++]
    const tagControl = control >> 5
    const type = control & 0x1f
    if (type === 0x18) return 'end'
    let tag: number | undefined
    const tagBytes = [0, 1, 2, 4, 2, 4, 6, 8][tagControl]
    if (tagControl === 1) tag = buf[pos]
    else if (tagBytes === 2) tag = buf.readUInt16LE(pos)
    else if (tagBytes === 4 || tagBytes === 6 || tagBytes === 8) tag = buf.readUInt32LE(pos + tagBytes - 4)
    pos += tagBytes
    const int = (n: number, signed: boolean): number | bigint => {
      const v =
        n === 1 ? (signed ? buf.readInt8(pos) : buf[pos])
        : n === 2 ? (signed ? buf.readInt16LE(pos) : buf.readUInt16LE(pos))
        : n === 4 ? (signed ? buf.readInt32LE(pos) : buf.readUInt32LE(pos))
        : signed ? buf.readBigInt64LE(pos) : buf.readBigUInt64LE(pos)
      pos += n
      return v
    }
    let value: TlvValue
    if (type <= 0x03) value = int(1 << type, true)
    else if (type <= 0x07) value = int(1 << (type - 4), false)
    else if (type === 0x08 || type === 0x09) value = type === 0x09
    else if (type === 0x0a) (value = buf.readFloatLE(pos)), (pos += 4)
    else if (type === 0x0b) (value = buf.readDoubleLE(pos)), (pos += 8)
    else if (type >= 0x0c && type <= 0x13) {
      const len = Number(int(1 << ((type - 0x0c) & 3), false))
      const bytes = buf.subarray(pos, pos + len)
      pos += len
      value = type <= 0x0f ? bytes.toString('utf8') : Buffer.from(bytes)
    } else if (type === 0x14) value = null
    else if (type >= 0x15 && type <= 0x17) {
      const c: TlvContainer = { kind: type === 0x15 ? 'struct' : type === 0x16 ? 'array' : 'list', items: [] }
      for (;;) {
        const el = readElement()
        if (el === 'end') break
        c.items.push(el)
      }
      value = c
    } else throw new FabricImportError(`Unsupported TLV element type 0x${type.toString(16)}`)
    return { tag, value }
  }
  const el = readElement()
  if (el === 'end') throw new FabricImportError('Empty TLV')
  return el.value
}

const field = (v: TlvValue, tag: number): TlvValue | undefined =>
  v && typeof v === 'object' && 'items' in v ? v.items.find(i => i.tag === tag)?.value : undefined

/** Every 16-byte key value (context tag 6) inside a keyset record. */
function keysetKeys(v: TlvValue): Buffer[] {
  const out: Buffer[] = []
  const walk = (x: TlvValue, tag?: number) => {
    if (Buffer.isBuffer(x) && tag === 6 && x.length === 16) out.push(x)
    else if (x && typeof x === 'object' && 'items' in x) for (const i of x.items) walk(i.value, i.tag)
  }
  walk(v)
  return out
}

/** matter.js `Bytes` (ArrayBuffer or a view) as a Buffer. */
export const asBuffer = (b: ArrayBuffer | ArrayBufferView | SharedArrayBuffer): Buffer =>
  ArrayBuffer.isView(b) ? Buffer.from(b.buffer, b.byteOffset, b.byteLength) : Buffer.from(b)

// ---- crypto helpers -------------------------------------------------------------

function splitKeyPair(blob: Buffer): KeyPair | undefined {
  if (blob.length !== 97 || blob[0] !== 0x04) return undefined
  return { publicKey: Buffer.from(blob.subarray(0, 65)), privateKey: Buffer.from(blob.subarray(65)) }
}

/** True when the private key really produces the public key. */
export function keyPairConsistent(kp: KeyPair): boolean {
  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(kp.privateKey)
  return ecdh.getPublicKey().equals(kp.publicKey)
}

const hkdf = (ikm: Buffer, salt: Buffer, info: string, len: number) =>
  Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from(info, 'ascii'), len))

/** Matter compressed fabric id: HKDF(root public key without 0x04, fabric id BE, "CompressedFabric"). */
export function compressedFabricId(rootPublicKey: Buffer, fabricId: bigint): Buffer {
  const salt = Buffer.alloc(8)
  salt.writeBigUInt64BE(fabricId)
  return hkdf(rootPublicKey.subarray(1), salt, 'CompressedFabric', 8)
}

/** Operational group key derived from an epoch key (what CHIP stores in the IPK keyset). */
export function operationalGroupKey(epochKey: Buffer, cfid: Buffer): Buffer {
  return hkdf(epochKey, cfid, 'GroupKey v1.0', 16)
}

// ---- extraction -----------------------------------------------------------------

export function readFirmwareFabric(image: Buffer, opts: { ipk?: Buffer } = {}): FirmwareFabric {
  const entries = parseNvs(image).filter(e => e.namespace === KVS)
  const blob = (key: string): Buffer | undefined => {
    const v = entries.find(e => e.key === chipKvsKey(key))?.value
    return Buffer.isBuffer(v) ? v : undefined
  }

  // Candidate CA key pairs: the issuer's keys under any index suffix.
  const keyPairs: KeyPair[] = []
  for (const base of ['ExampleOpCredsCAKey', 'ExampleOpCredsICAKey']) {
    for (const suffix of ['', '0', '1', '2', '3']) {
      const kp = blob(base + suffix) && splitKeyPair(blob(base + suffix)!)
      if (kp) keyPairs.push(kp)
    }
  }
  if (!keyPairs.length) {
    throw new FabricImportError(
      'No CA keys found (ExampleOpCredsCAKey/ICAKey). The firmware may use a custom credentials issuer, whose keys are not in NVS.',
    )
  }
  const keyFor = (pub: Parameters<typeof asBuffer>[0]) => keyPairs.find(k => k.publicKey.equals(asBuffer(pub)))

  // The controller's fabric is the one whose root key we hold.
  for (let idx = 1; idx <= 0xfe; idx++) {
    const h = idx.toString(16)
    const rcacBytes = blob(`f/${h}/r`)
    const nocBytes = blob(`f/${h}/n`)
    if (!rcacBytes || !nocBytes) continue
    const rcac = Rcac.fromTlv(rcacBytes).cert
    const rootKeyPair = keyFor(rcac.ellipticCurvePublicKey)
    if (!rootKeyPair) continue

    const noc = Noc.fromTlv(nocBytes).cert
    const icacBytes = blob(`f/${h}/i`)
    const icac = icacBytes ? Icac.fromTlv(icacBytes).cert : undefined
    const icacKeyPair = icac ? keyFor(icac.ellipticCurvePublicKey) : undefined
    if (icac && !icacKeyPair) throw new FabricImportError('The fabric uses an intermediate CA whose private key is not in the dump')
    for (const kp of [rootKeyPair, icacKeyPair]) {
      if (kp && !keyPairConsistent(kp)) throw new FabricImportError('A CA private key does not match its public key (corrupt dump?)')
    }
    if (rcac.subject.rcacId === undefined) throw new FabricImportError('Root certificate has no RCAC id')
    if (icac && icac.subject.icacId === undefined) throw new FabricImportError('Intermediate certificate has no ICAC id')
    // matter.js names the issuer of the NOCs it signs { icacId } (or { rcacId }) only.
    if (icac && Object.keys(icac.subject).some(k => k !== 'icacId')) {
      throw new FabricImportError(`Unsupported intermediate certificate subject ${JSON.stringify(Object.keys(icac.subject))}`)
    }

    const fabricId = BigInt(noc.subject.fabricId)
    const controllerNodeId = BigInt(noc.subject.nodeId)

    const meta = blob(`f/${h}/m`)
    const metaTlv = meta ? readTlv(meta) : undefined
    const vendorId = Number(field(metaTlv!, 0) ?? 0xfff1)
    const label = String(field(metaTlv!, 1) ?? '')

    const cfid = compressedFabricId(rootKeyPair.publicKey, fabricId)
    const keyset = blob(`f/${h}/k/0`)
    const stored = keyset ? keysetKeys(readTlv(keyset)).filter(k => k.some(b => b !== 0)) : []
    let ipk = opts.ipk ?? CHIP_TEST_IPK
    let ipkVerified = false
    for (const candidate of opts.ipk ? [opts.ipk] : [CHIP_TEST_IPK]) {
      const derived = operationalGroupKey(candidate, cfid)
      if (stored.some(k => k.equals(derived) || k.equals(candidate))) {
        ipk = candidate
        ipkVerified = true
      }
    }

    const counter = blob('HEM_NodeIdCnt')
    const list = blob('HEM_NodeList')
    const nodeIds: number[] = []
    if (list) for (let o = 0; o + 8 <= list.length; o += 8) {
      const id = Number(list.readBigUInt64LE(o))
      if (id > 0 && !nodeIds.includes(id)) nodeIds.push(id)
    }

    return {
      fabricIndex: idx,
      fabricId,
      controllerNodeId,
      vendorId,
      label,
      rcac: rcacBytes,
      icac: icacBytes,
      rootCertId: BigInt(rcac.subject.rcacId),
      rootKeyIdentifier: asBuffer(rcac.extensions.subjectKeyIdentifier),
      rootKeyPair,
      icacCertId: icac ? BigInt(icac.subject.icacId!) : undefined,
      icacKeyIdentifier: icac ? asBuffer(icac.extensions.subjectKeyIdentifier) : undefined,
      icacKeyPair,
      ipk,
      ipkVerified,
      compressedFabricId: cfid,
      nodeIds,
      nextNodeId: counter && counter.length >= 8 ? Number(counter.readBigUInt64LE(0)) : undefined,
    }
  }
  throw new FabricImportError('No fabric in the dump is signed by a CA key the dump contains')
}

/** The serial numbers the firmware issued are all 1; start ours well clear of anything it used. */
export function nextCertificateIdFor(f: FirmwareFabric): bigint {
  const icac = f.icacCertId ?? 0n
  return (f.rootCertId > icac ? f.rootCertId : icac) + 0x1000n
}

/** Summary for logs/CLI: no secrets. */
export function describeFabric(f: FirmwareFabric): Record<string, unknown> {
  return {
    fabricId: `0x${f.fabricId.toString(16).toUpperCase()}`,
    controllerNodeId: `0x${f.controllerNodeId.toString(16).toUpperCase()}`,
    compressedFabricId: f.compressedFabricId.toString('hex').toUpperCase(),
    vendorId: `0x${f.vendorId.toString(16).toUpperCase()}`,
    label: f.label,
    intermediateCa: f.icac ? `icacId ${f.icacCertId}` : 'none',
    ipk: f.ipkVerified ? 'verified' : 'NOT verified',
    nodes: f.nodeIds,
    nextNodeId: f.nextNodeId,
  }
}

/**
 * Browse mDNS for operational instances of this fabric (subtype _I<CFID>) and
 * return the node ids that answered. Devices advertise "<CFID>-<NodeId>".
 */
export async function scanFabricNodes(cfid: Buffer, ms = 5000): Promise<number[]> {
  const prefix = cfid.toString('hex').toUpperCase()
  const found = new Set<number>()
  const take = (name: string) => {
    const m = /^([0-9A-F]{16})-([0-9A-F]{16})\./i.exec(name)
    if (m && m[1].toUpperCase() === prefix) found.add(Number(BigInt(`0x${m[2]}`)))
  }
  // One socket per IPv4 interface: the OS default multicast interface is often a virtual switch.
  const sockets = scanInterfaces().map(i => makeMdns({ interface: i.ipv4, bind: '0.0.0.0' }))
  for (const mdns of sockets) {
    mdns.on('error', () => undefined)
    mdns.on('response', res => {
      for (const r of [...res.answers, ...res.additionals]) {
        take(r.name)
        if (r.type === 'PTR' && typeof r.data === 'string') take(r.data)
      }
    })
  }
  const ask = () => {
    for (const mdns of sockets)
      mdns.query([
        { name: `_I${prefix}._sub._matter._tcp.local`, type: 'PTR' },
        { name: '_matter._tcp.local', type: 'PTR' },
      ])
  }
  ask()
  const again = setInterval(ask, 1500)
  await new Promise(r => setTimeout(r, ms))
  clearInterval(again)
  await Promise.all(sockets.map(m => new Promise<void>(r => m.destroy(() => r()))))
  return [...found].sort((a, b) => a - b)
}

export type { NvsEntry }
