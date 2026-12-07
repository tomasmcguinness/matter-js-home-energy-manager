import { describe, expect, it } from 'vitest'
import { nodeStream, type PowerRecord } from '../src/storage/index.js'
import { Topology } from '../src/domain/topology.js'
import { computeSchedule, trainApplianceProfile } from '../src/domain/appliances.js'
import { addDays, dayStart, hourStartOn } from '../src/util/time.js'
import { freezeAt, tmpStorage } from './helpers.js'

async function topologyWithDishwasher(storage: Awaited<ReturnType<typeof tmpStorage>>['storage']) {
  const topo = new Topology(storage.config)
  await topo.load()
  await topo.upsertNode('dishwasher', 0, 0, { label: 'Dishwasher', type: 'device', nodeId: 5, endpointId: 1 })
  await topo.upsertEdge({ id: 'e1', source: 'consumer_unit', sourceHandle: 'circuit_1', target: 'dishwasher', targetHandle: 'power-in' })
  return topo
}

describe('appliance profile', () => {
  it('detects cycles and learns their power and length', async () => {
    const { storage } = await tmpStorage()
    const today = '2026-06-30'
    freezeAt(today, 3)
    // Five days, each with one 90-minute 2 kW cycle at 19:00 and 3 W standby otherwise.
    for (let d = 1; d <= 5; d++) {
      const date = addDays(today, -d)
      const recs: PowerRecord[] = []
      for (let m = 0; m < 1440; m++) {
        const on = m >= 19 * 60 && m < 19 * 60 + 90
        recs.push({ t: dayStart(date) + m * 60, mw: on ? 2_000_000 : 3_000 })
      }
      await storage.series.writeMinutes(nodeStream('dishwasher'), date, recs)
    }
    const cycles = await trainApplianceProfile(storage, 'dishwasher', 30)
    expect(cycles).toBe(5)
    const p = await storage.models.getProfile('dishwasher')
    expect(p!.programCount).toBe(5)
    expect(p!.avgProgramLenMin).toBe(90)
    expect(Math.abs(p!.avgProgramPowerMw - 2_000_000)).toBeLessThan(10_000)
    expect(p!.daysWithData).toBe(5)
  })
})

describe('appliance standby', () => {
  it('is not learned from the overflow band when the appliance mostly runs above 2 kW', async () => {
    const { storage } = await tmpStorage()
    const today = '2026-12-07'
    freezeAt(today, 3)
    // A heat pump in winter: 2.5 kW for 20 hours a day, idling at 30 W for the other 4.
    for (let d = 1; d <= 5; d++) {
      const date = addDays(today, -d)
      const recs: PowerRecord[] = []
      for (let m = 0; m < 1440; m++) recs.push({ t: dayStart(date) + m * 60, mw: m < 20 * 60 ? 2_500_000 : 30_000 })
      await storage.series.writeMinutes(nodeStream('heat_pump'), date, recs)
    }
    await trainApplianceProfile(storage, 'heat_pump', 30)
    const p = await storage.models.getProfile('heat_pump')
    expect(p!.standbyMw).toBe(32_000) // the 30-35 W band (integer centre, as on the firmware), not the >2 kW overflow bin
  })
})

describe('scheduler', () => {
  it('places the run where it captures the most surplus', async () => {
    const { storage } = await tmpStorage()
    const date = '2026-07-01'
    const topo = await topologyWithDishwasher(storage)
    await storage.models.putProfile('dishwasher', {
      version: 1, windowDays: 30, trainedUnix: 0, standbyMw: 0,
      avgProgramPowerMw: 1_000_000, stdProgramPowerMw: 0,
      avgProgramLenMin: 120, stdProgramLenMin: 0, programCount: 3, daysWithData: 10,
    })
    const surplus: Record<number, number> = { 11: 500_000, 12: 2_000_000, 13: 1_500_000 }
    await storage.forecasts.write(
      'surplus', date,
      Array.from({ length: 24 }, (_, h) => ({ t: hourStartOn(date, h), mw: surplus[h] ?? -300_000 })),
    )
    const runs = await computeSchedule(storage, topo, date)
    expect(runs).toHaveLength(1)
    expect(runs![0]).toMatchObject({ graph_id: 'dishwasher', schedulable: true, start_hour: 12, duration_hours: 2 })
    expect(runs![0].self_consumption_wh).toBeCloseTo(2000)
  })

  it('returns null without a surplus forecast', async () => {
    const { storage } = await tmpStorage()
    const topo = await topologyWithDishwasher(storage)
    expect(await computeSchedule(storage, topo, '2026-07-01')).toBeNull()
  })
})
