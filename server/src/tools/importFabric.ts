// Move the ESP32 HEM's Matter fabric to this server, so its devices carry on
// without being re-commissioned.
//
//   npm run import-fabric -- <nvs.bin> [--data <dataDir>] [--dry-run] [--force] [--ipk <hex>] [--ignore-live]
//
// <nvs.bin> is the firmware's NVS partition:
//   esptool.py --chip esp32p4 -p <port> read_flash 0x10000 0xC000 nvs.bin
//
// Steps: read and verify the fabric (CA keys match their certificates, IPK
// derives the stored key); check the LAN for its devices and make sure the
// ESP32 is no longer acting as controller; back up any existing matter.js
// storage (--force); install the fabric and register the devices as peers.
// Start the server afterwards: it connects to each device and reads its
// structure. The ESP32 must stay powered off (or be reflashed): two
// controllers with one identity on a fabric interfere with each other.

import { existsSync } from 'node:fs'
import { readdir, readFile, rename } from 'node:fs/promises'
import path from 'node:path'

function usage(): never {
  console.log(
    'Usage: npm run import-fabric -- <nvs.bin> [--data <dataDir>] [--dry-run] [--force] [--ipk <hex>] [--ignore-live]\n' +
      '  --dry-run      verify and report only\n' +
      '  --force        replace an existing Matter fabric in the data dir (it is moved to matter.bak-<time>)\n' +
      '  --ipk          the fabric IPK, if not CHIP\'s test IPK\n' +
      '  --ignore-live  import even though the ESP32 controller is still advertising',
  )
  process.exit(0)
}

async function main(argv: string[]) {
  let file: string | undefined
  let dataDir: string | undefined
  let dryRun = false
  let force = false
  let ignoreLive = false
  let ipk: Buffer | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--data') dataDir = argv[++i]
    else if (a === '--dry-run') dryRun = true
    else if (a === '--force') force = true
    else if (a === '--ignore-live') ignoreLive = true
    else if (a === '--ipk') {
      ipk = Buffer.from(argv[++i] ?? '', 'hex')
      if (ipk.length !== 16) throw new Error('--ipk must be 32 hex characters')
    } else if (a === '-h' || a === '--help') usage()
    else file = a
  }
  if (!file) usage()

  const { loadConfig } = await import('../config.js')
  const config = loadConfig()
  process.env.TZ = config.timezone
  const root = path.resolve(dataDir ?? config.dataDir)
  const matterDir = path.join(root, 'matter')

  const { describeFabric, readFirmwareFabric, scanFabricNodes } = await import('../matter/fabricImport.js')
  const fabric = readFirmwareFabric(await readFile(file), { ipk })
  console.log('Fabric in the dump:')
  for (const [k, v] of Object.entries(describeFabric(fabric))) console.log(`  ${k.padEnd(20)} ${Array.isArray(v) ? v.join(', ') : v}`)
  if (!fabric.ipkVerified) {
    throw new Error("The IPK could not be verified against the stored keyset. Pass the fabric's IPK with --ipk <hex>.")
  }

  console.log('\nLooking for the fabric on the network…')
  const live = await scanFabricNodes(fabric.compressedFabricId, 6000)
  const controllerLive = live.includes(Number(fabric.controllerNodeId))
  const reachable = fabric.nodeIds.filter(n => live.includes(n))
  const missing = fabric.nodeIds.filter(n => !live.includes(n))
  console.log(`  devices advertising: ${reachable.length ? reachable.join(', ') : 'none'}`)
  if (missing.length) console.log(`  not seen (offline, or asleep): ${missing.join(', ')}`)
  console.log(`  ESP32 controller (node ${fabric.controllerNodeId}): ${controllerLive ? 'STILL RUNNING' : 'not seen'}`)

  if (dryRun) {
    console.log('\nDry run: nothing written.')
    return
  }
  if (controllerLive && !ignoreLive) {
    throw new Error(
      'The ESP32 is still acting as controller on this fabric. Power it off (or reflash it) first: ' +
        'two controllers with the same identity interfere with each other. (--ignore-live overrides.)',
    )
  }

  if (existsSync(matterDir) && (await readdir(matterDir)).length > 0) {
    if (!force) {
      throw new Error(
        `${matterDir} already holds a Matter fabric. Devices commissioned into it would be lost to this server. ` +
          'Re-run with --force to move it aside (to matter.bak-<time>) and import.',
      )
    }
    const backup = `${matterDir}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
    await rename(matterDir, backup)
    console.log(`\nMoved the existing Matter storage to ${backup}`)
  }

  const { createStorage } = await import('../storage/index.js')
  const { DeviceRegistry } = await import('../domain/deviceRegistry.js')
  const { ValueCache } = await import('../domain/valueCache.js')
  const { TariffService } = await import('../domain/tariff.js')
  const { MatterController } = await import('../matter/controller.js')
  const storage = createStorage({ driver: 'json', dataDir: root })
  const registry = new DeviceRegistry(storage.config)
  await registry.load()
  const controller = new MatterController(
    { ...config.matter, storagePath: matterDir },
    registry,
    new ValueCache(),
    new TariffService(storage),
  )
  const result = await controller.importFirmwareFabric(fabric)
  console.log(`\nImported fabric ${result.compressedFabricId} with ${result.peers} device(s) into ${matterDir}.`)
  console.log('Start the server: it connects to each device and reads its structure. Keep the ESP32 off.')
  if (!registry.devices.length) {
    console.log('Tip: import the ESP32 history and topology too with "npm run import-sd" so names and the graph carry over.')
  }
}

main(process.argv.slice(2)).then(
  () => process.exit(0),
  e => {
    console.error(`\n${(e as Error).message}`)
    process.exit(1)
  },
)
