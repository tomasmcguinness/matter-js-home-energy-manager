import { describe, expect, it } from 'vitest'
import { GRID_STREAM, nodeStream, type PowerRecord } from '../src/storage/index.js'
import { EnergyAnalytics, UNMONITORED_KEY } from '../src/domain/energy.js'
import { TariffService } from '../src/domain/tariff.js'
import type { StreamInfo } from '../src/domain/topology.js'
import { rollupToHourly } from '../src/domain/powerLogger.js'
import { dayStart } from '../src/util/time.js'
import { freezeAt, tmpStorage } from './helpers.js'

const DATE = '2026-06-10'
const minutes = (f: (m: number) => number, n = 1440): PowerRecord[] =>
  Array.from({ length: n }, (_, m) => ({ t: dayStart(DATE) + m * 60, mw: f(m) }))

const streams: StreamInfo[] = [
  { graphId: 'grid_meter', nodeId: 1, endpointId: 1, role: 'grid', isGrid: true },
  { graphId: 'solar_inverter', nodeId: 2, endpointId: 1, role: 'solar', isGrid: false },
  { graphId: 'kettle', nodeId: 3, endpointId: 1, role: 'load', isGrid: false },
]

async function setup() {
  const { storage } = await tmpStorage()
  const tariff = new TariffService(storage)
  const energy = new EnergyAnalytics(storage, tariff, () => streams)
  return { storage, energy }
}

describe('rollupToHourly', () => {
  it('averages minutes into the local hour they fall in', () => {
    const recs = minutes(m => (m < 60 ? 1000 : 3000), 120)
    expect(rollupToHourly(recs)).toEqual([
      { t: dayStart(DATE), mw: 1000 },
      { t: dayStart(DATE) + 3600, mw: 3000 },
    ])
  })
})

describe('day cost', () => {
  it('bills grid import and shares it by consumption', async () => {
    const { storage, energy } = await setup()
    await storage.tariffs.put('tariff', DATE, { version: 1, currency: 826, decimals: 4, unit: 0, price: new Array(96).fill(3000) })
    await storage.series.writeMinutes(GRID_STREAM, DATE, minutes(() => 1_000_000))
    await storage.series.writeMinutes(nodeStream('kettle'), DATE, minutes(() => 500_000))
    const dc = await energy.computeDayCost(DATE, streams)
    // 24 kWh x 0.3000 = 7.2000 -> 72000 money units, half to the kettle.
    expect(dc!.cost.kettle).toBeCloseTo(36000)
    expect(dc!.cost[UNMONITORED_KEY]).toBeCloseTo(36000)
    expect(dc!.currency).toBe(826)
  })

  it('is null without a tariff', async () => {
    const { storage, energy } = await setup()
    await storage.series.writeMinutes(GRID_STREAM, DATE, minutes(() => 1_000_000))
    expect(await energy.computeDayCost(DATE, streams)).toBeNull()
  })
})

describe('solar/grid split', () => {
  it('splits loads by the grid share of supply', async () => {
    const { storage, energy } = await setup()
    await storage.series.writeMinutes(GRID_STREAM, DATE, minutes(() => 1_000_000, 60))
    await storage.series.writeMinutes(nodeStream('solar_inverter'), DATE, minutes(() => -1_000_000, 60)) // generating 1 kW
    await storage.series.writeMinutes(nodeStream('kettle'), DATE, minutes(() => 1_000_000, 60))
    const ds = await energy.computeDaySplit(DATE, streams, { e_wh: 0, f: 0, known: false, soc: false })
    const [solar, grid] = ds!.wh.get('kettle')!
    expect(solar).toBeCloseTo(500)
    expect(grid).toBeCloseTo(500)
  })

  it('tracks battery charge origin in the Wh ledger', async () => {
    const { storage } = await tmpStorage()
    const withBattery: StreamInfo[] = [...streams, { graphId: 'battery_2', nodeId: 2, endpointId: 2, role: 'battery', isGrid: false }]
    const energy = new EnergyAnalytics(storage, new TariffService(storage), () => withBattery)
    await storage.series.writeMinutes(GRID_STREAM, DATE, minutes(() => 0, 60))
    await storage.series.writeMinutes(nodeStream('solar_inverter'), DATE, minutes(() => -2_000_000, 60))
    await storage.series.writeMinutes(nodeStream('battery_2'), DATE, minutes(() => 1_000_000, 60)) // charging 1 kW
    const ds = await energy.computeDaySplit(DATE, withBattery, { e_wh: 0, f: 0, known: false, soc: false })
    expect(ds!.end.known).toBe(true)
    expect(ds!.end.e_wh).toBeCloseTo(1000)
    expect(ds!.end.f).toBeCloseTo(1)
  })

  it('counts a V2G charger as a load while charging and a non-solar supply while discharging', async () => {
    const { storage } = await tmpStorage()
    const withEvse: StreamInfo[] = [...streams, { graphId: 'evse', nodeId: 4, endpointId: 421, role: 'evse', isGrid: false }]
    const energy = new EnergyAnalytics(storage, new TariffService(storage), () => withEvse)
    // First hour: the car charges at 2 kW from 1 kW grid + 1 kW solar. Second hour:
    // it feeds 1 kW to the house alongside 1 kW of solar while the kettle runs at 2 kW.
    await storage.series.writeMinutes(GRID_STREAM, DATE, minutes(m => (m < 60 ? 1_000_000 : 0), 120))
    await storage.series.writeMinutes(nodeStream('solar_inverter'), DATE, minutes(() => -1_000_000, 120))
    await storage.series.writeMinutes(nodeStream('evse'), DATE, minutes(m => (m < 60 ? 2_000_000 : -1_000_000), 120))
    await storage.series.writeMinutes(nodeStream('kettle'), DATE, minutes(m => (m < 60 ? 0 : 2_000_000), 120))
    const ds = await energy.computeDaySplit(DATE, withEvse, { e_wh: 0, f: 0, known: false, soc: false })
    const [evSolar, evGrid] = ds!.wh.get('evse')!
    expect(evSolar).toBeCloseTo(1000)
    expect(evGrid).toBeCloseTo(1000)
    // Half the kettle came from the car, which is not solar.
    const [kSolar] = ds!.wh.get('kettle')!
    expect(kSolar).toBeCloseTo(1000)
    expect(ds!.wh.get(UNMONITORED_KEY)?.[0] ?? 0).toBeCloseTo(0)
  })

  it('daily energy reports kWh, cost and split per node', async () => {
    const { storage, energy } = await setup()
    freezeAt(DATE, 23, 59)
    await storage.tariffs.put('tariff', DATE, { version: 1, currency: 826, decimals: 4, unit: 0, price: new Array(96).fill(3000) })
    await storage.series.writeMinutes(GRID_STREAM, DATE, minutes(() => 1_000_000))
    await storage.series.writeMinutes(nodeStream('kettle'), DATE, minutes(() => 500_000))
    await energy.refreshHistory()
    const j = (await energy.dailyEnergyJson(1)) as { days: { date: string; kwh: Record<string, number>; cost: Record<string, number> }[]; currency: number }
    expect(j.currency).toBe(826)
    expect(j.days[0].date).toBe(DATE)
    expect(j.days[0].kwh.grid_meter).toBeCloseTo(24)
    expect(j.days[0].kwh.kettle).toBeCloseTo(12)
    expect(j.days[0].cost.kettle).toBeCloseTo(3.6)
  })
})
