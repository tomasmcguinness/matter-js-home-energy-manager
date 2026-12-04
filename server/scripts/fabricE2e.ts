// End-to-end check of fabric import, against the fake meter. Not part of the
// unit tests (needs the LAN and a running fake meter).
//
//   npx tsx scripts/fabricE2e.ts make   <fabric.json>                  synthetic firmware-style fabric (ICAC, test IPK)
//   npx tsx scripts/fabricE2e.ts a      <fabric.json> <dir> <code>     import, start, commission the meter
//   npx tsx scripts/fabricE2e.ts b      <fabric.json> <dir> <nodeId>   import with the meter as existing peer, start, read it

import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Crypto, Environment } from '@matter/main'
import { CertificateAuthority, Icac, Rcac } from '@matter/protocol'
import { CHIP_TEST_IPK, asBuffer, compressedFabricId, type FirmwareFabric } from '../src/matter/fabricImport.js'
import { MatterController } from '../src/matter/controller.js'
import { createStorage } from '../src/storage/index.js'
import { DeviceRegistry } from '../src/domain/deviceRegistry.js'
import { ValueCache, EPM_CLUSTER, EPM_ACTIVE_POWER } from '../src/domain/valueCache.js'
import { TariffService } from '../src/domain/tariff.js'

const [mode, file, dir, arg] = process.argv.slice(2)

type Json = Record<string, string | number | string[] | number[] | boolean | Record<string, string>>
const hex = (b: Buffer) => b.toString('hex')
const unhex = (s: string) => Buffer.from(s, 'hex')

function toJson(f: FirmwareFabric): Json {
  return {
    fabricId: f.fabricId.toString(), controllerNodeId: f.controllerNodeId.toString(), vendorId: f.vendorId, label: f.label,
    rcac: hex(f.rcac), icac: hex(f.icac!), rootCertId: f.rootCertId.toString(), rootKeyIdentifier: hex(f.rootKeyIdentifier),
    rootPub: hex(f.rootKeyPair.publicKey), rootPriv: hex(f.rootKeyPair.privateKey),
    icacCertId: f.icacCertId!.toString(), icacKeyIdentifier: hex(f.icacKeyIdentifier!),
    icacPub: hex(f.icacKeyPair!.publicKey), icacPriv: hex(f.icacKeyPair!.privateKey),
  }
}
function fromJson(j: Json, nodeIds: number[]): FirmwareFabric {
  const fabricId = BigInt(j.fabricId as string)
  const rootPub = unhex(j.rootPub as string)
  return {
    fabricIndex: 1, fabricId, controllerNodeId: BigInt(j.controllerNodeId as string), vendorId: j.vendorId as number, label: j.label as string,
    rcac: unhex(j.rcac as string), icac: unhex(j.icac as string), rootCertId: BigInt(j.rootCertId as string),
    rootKeyIdentifier: unhex(j.rootKeyIdentifier as string), rootKeyPair: { publicKey: rootPub, privateKey: unhex(j.rootPriv as string) },
    icacCertId: BigInt(j.icacCertId as string), icacKeyIdentifier: unhex(j.icacKeyIdentifier as string),
    icacKeyPair: { publicKey: unhex(j.icacPub as string), privateKey: unhex(j.icacPriv as string) },
    ipk: CHIP_TEST_IPK, ipkVerified: true, compressedFabricId: compressedFabricId(rootPub, fabricId),
    nodeIds, nextNodeId: 3,
  }
}

function controller(dataDir: string) {
  const storage = createStorage({ driver: 'json', dataDir })
  const registry = new DeviceRegistry(storage.config)
  const values = new ValueCache()
  const c = new MatterController(
    { storagePath: path.join(dataDir, 'matter'), fabricLabel: 'E2E', fabricId: 1, port: 5582, regulatoryCountryCode: 'XX' },
    registry, values, new TariffService(storage),
  )
  return { c, registry, values }
}

async function waitForPower(values: ValueCache, nodeId: number, ms: number): Promise<number | undefined> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    for (let ep = 0; ep < 4; ep++) {
      const v = values.get(nodeId, ep, EPM_CLUSTER, EPM_ACTIVE_POWER)
      if (v) return v.value
    }
    await new Promise(r => setTimeout(r, 500))
  }
  return undefined
}

if (mode === 'make') {
  const crypto = Environment.default.get(Crypto)
  const ca = await CertificateAuthority.create(crypto, true)
  const cfg = ca.config as CertificateAuthority.ConfigurationWithIcac
  const rcac = Rcac.fromTlv(cfg.rootCertBytes).cert
  const icac = Icac.fromTlv(cfg.icacCertBytes).cert
  const f = {
    fabricId: 1n, controllerNodeId: 112233n, vendorId: 0xfff1, label: '',
    rcac: asBuffer(cfg.rootCertBytes), icac: asBuffer(cfg.icacCertBytes),
    rootCertId: BigInt(rcac.subject.rcacId!), rootKeyIdentifier: asBuffer(cfg.rootKeyIdentifier),
    rootKeyPair: { publicKey: asBuffer(cfg.rootKeyPair!.publicKey), privateKey: asBuffer(cfg.rootKeyPair!.privateKey) },
    icacCertId: BigInt(icac.subject.icacId!), icacKeyIdentifier: asBuffer(cfg.icacKeyIdentifier),
    icacKeyPair: { publicKey: asBuffer(cfg.icacKeyPair.publicKey), privateKey: asBuffer(cfg.icacKeyPair.privateKey) },
  } as FirmwareFabric
  await writeFile(file, JSON.stringify(toJson(f)))
  console.log('fabric written; root pub', f.rootKeyPair.publicKey.length, 'bytes')
} else if (mode === 'a') {
  const f = fromJson(JSON.parse(await readFile(file, 'utf8')), [])
  const { c, values } = controller(dir)
  await c.importFirmwareFabric(f)
  await c.start()
  const nodeId = await c.commission(arg)
  console.log('A commissioned node', nodeId, 'power mW', await waitForPower(values, nodeId, 20000))
  await c.stop()
} else if (mode === 'b') {
  const nodeId = Number(arg)
  const f = fromJson(JSON.parse(await readFile(file, 'utf8')), [nodeId])
  const { c, values, registry } = controller(dir)
  await registry.load()
  await c.importFirmwareFabric(f)
  await c.start()
  const p = await waitForPower(values, nodeId, 45000)
  await new Promise(r => setTimeout(r, 2000))
  console.log('B (no commissioning) node', nodeId, 'power mW', p, 'registry:', JSON.stringify(registry.find(nodeId)?.productName))
  await c.stop()
}
process.exit(0)
