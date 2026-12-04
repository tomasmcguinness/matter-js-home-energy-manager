// A simulated Matter power meter for testing the HEMS without hardware.
//
//   npm run fake-meter -w server -- [--port 5541] [--passcode 20202021] [--discriminator 3841]
//                                   [--watts 800] [--dir <storageDir>]
//
// Exposes one Electrical Sensor endpoint (Power Topology + Electrical Power
// Measurement, AC) whose active power wanders around --watts (negative =
// export). Commission it from the Devices page with the printed manual code.

import { Environment, ServerNode, VendorId } from '@matter/main'
import { ElectricalSensorEndpoint } from '@matter/main/endpoints'
import { ElectricalPowerMeasurementServer, PowerTopologyServer } from '@matter/main/behaviors'
import os from 'node:os'
import path from 'node:path'

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const port = Number(arg('port', '5541'))
const passcode = Number(arg('passcode', '20202021'))
const discriminator = Number(arg('discriminator', '3841'))
const baseWatts = Number(arg('watts', '800'))
const storage = arg('dir', path.join(os.tmpdir(), `hems-fake-meter-${port}`))

const environment = Environment.default
environment.vars.set('storage.path', storage)
environment.vars.set('log.level', process.env.MATTER_LOG_LEVEL ?? 'notice')

const Meter = ElectricalSensorEndpoint.with(
  PowerTopologyServer.with('NodeTopology'),
  ElectricalPowerMeasurementServer.with('AlternatingCurrent'),
)

const node = await ServerNode.create({
  environment,
  id: `fake-meter-${port}`,
  network: { port },
  commissioning: { passcode, discriminator },
  productDescription: { name: 'HEMS fake meter', deviceType: ElectricalSensorEndpoint.deviceType },
  basicInformation: {
    vendorName: 'HEMS',
    vendorId: VendorId(0xfff1),
    productName: 'Fake Meter',
    productId: 0x8000,
    serialNumber: `fake-${port}`,
    nodeLabel: 'Fake Meter',
  },
})

const meter = await node.add(Meter, {
  id: 'meter',
  electricalPowerMeasurement: {
    powerMode: 2, // AC
    numberOfMeasurementTypes: 1,
    accuracy: [
      {
        measurementType: 5, // ActivePower
        measured: true,
        minMeasuredValue: -50_000_000,
        maxMeasuredValue: 50_000_000,
        accuracyRanges: [{ rangeMin: -50_000_000, rangeMax: 50_000_000, fixedMax: 1000 }],
      },
    ],
    voltage: 230_000,
    activeCurrent: null,
    activePower: baseWatts * 1000,
  },
})

await node.start()
const codes = node.state.commissioning.pairingCodes
if (!node.state.commissioning.commissioned) {
  console.log(`\nManual pairing code: ${codes.manualPairingCode}\nQR code text:        ${codes.qrPairingCode}\n`)
} else {
  console.log('\nAlready commissioned. Delete the storage directory to start fresh:', storage, '\n')
}

let t = 0
setInterval(() => {
  t++
  const watts = baseWatts + 200 * Math.sin(t / 6) + (Math.random() - 0.5) * 50
  const mw = Math.round(watts * 1000)
  void meter.set({
    electricalPowerMeasurement: { activePower: mw, activeCurrent: Math.round(Math.abs(mw) / 230) },
  })
}, 5000)
