// Tests for what came with the firmware's supporting-appliance-device-types
// branch: price forecasts, linked appliance devices, per-program profiles,
// battery-held grid cost, the OpenADR VEN and the subscription log.

import { describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { APPLIANCE_UNKNOWN, GRID_STREAM, nodeStream, socStream, type ApplianceStateRecord, type PowerRecord } from '../src/storage/index.js'
import { priceForecastAt, priceForecastMerge, type PricePeriod } from '../src/domain/priceForecast.js'
import { formatUtc, openadrDaySlots, OpenAdrVen } from '../src/domain/openAdr.js'
import { TariffService } from '../src/domain/tariff.js'
import { EnergyAnalytics, emptyLedger } from '../src/domain/energy.js'
import { Topology, type StreamInfo } from '../src/domain/topology.js'
import { ValueCache } from '../src/domain/valueCache.js'
import { ApplianceStateService, DT_DISHWASHER, OP_RUNNING, OP_STOPPED } from '../src/domain/applianceState.js'
import { computeSchedule, pickProgram, trainApplianceProfile } from '../src/domain/appliances.js'
import { SubEvent, SubscriptionLog } from '../src/domain/subscriptionLog.js'
import { ratesToSlots } from '../src/api/routes/data.js'
import { parseApplianceProfile, parseApplianceStateRecords, parsePriceForecast } from '../src/tools/importSd.js'
import { addDays, dayOfWeek, dayStart, hourStartOn, localHour, setClock } from '../src/util/time.js'
import { at, freezeAt, tmpStorage } from './helpers.js'

// ---- price forecast (port of host_test/test_price_forecast.cpp) -------------------------

describe('price forecast merge', () => {
  const p = (start: number, end: number, price: number): PricePeriod => ({ start, end, price })
  const a = priceForecastMerge([], [p(0, 100, 1), p(100, 200, 2), p(200, 300, 1)], 50, -1000, 100)

  it('claims nothing about the past from the first forecast', () => {
    expect(a).toEqual([p(50, 100, 1), p(100, 200, 2), p(200, 300, 1)])
    expect(priceForecastAt(a, 49)).toBeUndefined()
    expect(priceForecastAt(a, 50)).toBe(1)
    expect(priceForecastAt(a, 100)).toBe(2) // the end is exclusive
    expect(priceForecastAt(a, 300)).toBeUndefined()
  })

  it('replaces the future and keeps the past as held', () => {
    expect(priceForecastMerge(a, [p(100, 200, 9), p(200, 400, 8)], 150, -1000, 100)).toEqual([
      p(50, 100, 1),
      p(100, 150, 2),
      p(150, 200, 9),
      p(200, 400, 8),
    ])
    // The same forecast again coalesces instead of growing.
    const c = priceForecastMerge(a, [p(100, 200, 2), p(200, 300, 1)], 150, -1000, 100)
    expect(c).toHaveLength(3)
    expect(c[1]).toEqual(p(100, 200, 2))
    // A shorter forecast drops the old tail.
    expect(priceForecastAt(priceForecastMerge(a, [p(100, 200, 2)], 150, -1000, 100), 250)).toBeUndefined()
    // Dropping the future (source changed).
    const e = priceForecastMerge(a, [], 150, -1000, 100)
    expect(e).toHaveLength(2)
    expect(e[1]).toEqual(p(100, 150, 2))
  })

  it('drops old periods by age and count, and sorts and trims input', () => {
    expect(priceForecastMerge(a, [p(200, 300, 1)], 200, 120, 100)[0].start).toBe(100)
    const f = priceForecastMerge(a, [p(200, 300, 7)], 200, -1000, 2)
    expect(f).toHaveLength(2)
    expect(f[1]).toEqual(p(200, 300, 7))
    const g = priceForecastMerge([], [p(200, Infinity, 3), p(0, 500, 1), p(50, 50, 4)], 0, -1000, 100)
    expect(g[0]).toEqual(p(0, 50, 1))
    expect(priceForecastAt(g, 1_000_000)).toBe(3)
  })
})

describe('tariff with recorded prices and forecast', () => {
  const DATE = '2026-06-10'

  it('fills blank slots from the forecast and marks them', async () => {
    const { storage } = await tmpStorage()
    const tariff = new TariffService(storage)
    freezeAt(DATE, 0)
    tariff.prices.applyForecast([{ start: at(DATE, 12), end: at(DATE, 13), price: 2500 }])
    const j = (await tariff.dayJson(DATE)) as { slots: (number | null)[]; forecast_slots: number[] }
    expect(j.forecast_slots).toEqual([48, 49, 50, 51])
    expect(j.slots[48]).toBe(2500)
    expect(j.slots[47]).toBeNull()
    // Persisted, so it survives a restart.
    await tariff.prices.flush()
    const again = new TariffService(storage)
    await again.load()
    expect((await again.loadDay(DATE))!.price[50]).toBe(2500)
    tariff.stop()
  })

  it('keeps a past recorded slot but lets the slot in progress change', async () => {
    const { storage } = await tmpStorage()
    const tariff = new TariffService(storage)
    const prices = tariff.prices
    freezeAt(DATE, 10, 7)
    prices.stampPeriod({ start: at(DATE, 9), end: at(DATE, 10, 15), price: 100 })
    await prices.flush()
    prices.stampPeriod({ start: at(DATE, 9), end: at(DATE, 10, 15), price: 999 }) // a replayed, backdated report
    await prices.flush()
    const day = (await storage.tariffs.get('price', DATE))!
    expect(day.price[36]).toBe(100) // 09:00, over and already priced
    expect(day.price[40]).toBe(999) // 10:00, in progress
    tariff.stop()
  })

  it('repairs recorded prices from a provider schedule', async () => {
    const { storage } = await tmpStorage()
    const tariff = new TariffService(storage)
    freezeAt(DATE, 6, 0)
    const slots = ratesToSlots([
      { start: '00:00', price: 7.5 },
      { start: '05:30', price: 24.5 },
    ])!
    expect(slots[21]).toBe(7500)
    expect(slots[22]).toBe(24500)
    expect(ratesToSlots([{ start: '00:10', price: 1 }])).toBeNull()
    expect(ratesToSlots([{ start: '01:00', price: 1 }])).toBeNull()
    expect(await tariff.prices.repair(addDays(DATE, -1), DATE, slots, 826, 5)).toBe(2)
    const today = (await storage.tariffs.get('price', DATE))!
    expect(today.decimals).toBe(5)
    expect(today.price[24]).toBe(24500) // 06:00, the slot in progress
    expect(today.price[25]).toBeNull() // still to come
    expect(await tariff.prices.repair(DATE, addDays(DATE, 1), slots, 826, 5)).toBeNull()
    tariff.stop()
  })
})

// ---- linked appliance devices -----------------------------------------------------------

async function applianceTopology(storage: Awaited<ReturnType<typeof tmpStorage>>['storage']) {
  const topo = new Topology(storage.config)
  await topo.load()
  await topo.upsertNode('dishwasher', 0, 0, {
    label: 'Dishwasher',
    type: 'device',
    nodeId: 5,
    endpointId: 1,
    device: { nodeId: 9, endpointId: 2, deviceType: DT_DISHWASHER, label: 'Bosch' },
  })
  await topo.upsertEdge({ id: 'e1', source: 'consumer_unit', sourceHandle: 'circuit_1', target: 'dishwasher', targetHandle: 'power-in' })
  return topo
}

describe('appliance state', () => {
  it('follows the linked device and logs its state with a program catalogue', async () => {
    const { storage } = await tmpStorage()
    const topo = await applianceTopology(storage)
    const values = new ValueCache()
    const svc = new ApplianceStateService(storage, topo, values, () => true)
    expect(await svc.refreshLinks()).toEqual([9])
    expect(topo.usedEndpoints('device')).toEqual([{ nodeId: 9, endpointId: 2 }])

    freezeAt('2026-06-10', 10, 0)
    svc.onState(9, 2, 'dishwasherMode', {
      supportedModes: [
        { mode: 3, label: 'Eco 50' },
        { mode: 4, label: 'Intensive 70' },
      ],
      currentMode: 4,
    })
    svc.onState(9, 2, 'operationalState', { operationalState: OP_RUNNING, currentPhase: 1, phaseList: ['Prewash', 'Main wash'], countdownTime: 1800 })
    svc.onState(9, 3, 'operationalState', { operationalState: OP_STOPPED }) // not linked: ignored

    const live = svc.get('dishwasher')!
    expect(live).toMatchObject({ reachable: true, opState: OP_RUNNING, programId: 0, program: 'Intensive 70', phaseName: 'Main wash', countdownS: 1800 })
    expect(values.get(9, 2, 0x0060, 0x0004)!.value).toBe(OP_RUNNING)

    await svc.logMinute(at('2026-06-10', 10, 0) + 5)
    expect(await storage.appliances.getPrograms('dishwasher')).toEqual(['Intensive 70'])
    const recs = await storage.appliances.readState('dishwasher', '2026-06-10')
    expect(recs).toEqual([{ t: at('2026-06-10', 9, 59), op: OP_RUNNING, program: 0, phase: 1, reachable: true }])

    // The bridge says the appliance is unreachable: state is logged as unknown.
    svc.onState(9, 2, 'bridgedDeviceBasicInformation', { reachable: false })
    await svc.logMinute(at('2026-06-10', 10, 1) + 5)
    const last = (await storage.appliances.readState('dishwasher', '2026-06-10'))!.at(-1)!
    expect(last).toMatchObject({ op: APPLIANCE_UNKNOWN, reachable: false })
  })
})

describe('per-program profiles and scheduling', () => {
  it('bounds cycles by the device state, learns each program and sizes the run from one', async () => {
    const { storage } = await tmpStorage()
    const topo = await applianceTopology(storage)
    const today = '2026-07-01' // a Wednesday
    freezeAt(today, 3)
    await storage.appliances.putPrograms('dishwasher', ['Eco 50', 'Intensive 70'])

    // Two weeks of days. The meter shows 150 minutes at 2 kW from 19:00, but the
    // device says it ran for 120 (Eco, 1 kW drain at the end is the dryer fan).
    // On Wednesdays it runs Intensive for 60 minutes instead.
    for (let d = 1; d <= 14; d++) {
      const date = addDays(today, -d)
      const intensive = dayOfWeek(date) === 3
      const runMin = intensive ? 60 : 120
      const power: PowerRecord[] = []
      const state: ApplianceStateRecord[] = []
      for (let m = 0; m < 1440; m++) {
        const t = dayStart(date) + m * 60
        const on = m >= 19 * 60 && m < 19 * 60 + 150
        power.push({ t, mw: on ? 2_000_000 : 3_000 })
        const running = m >= 19 * 60 && m < 19 * 60 + runMin
        state.push({ t, op: running ? OP_RUNNING : OP_STOPPED, program: intensive ? 1 : 0, phase: 0, reachable: true })
      }
      await storage.series.writeMinutes(nodeStream('dishwasher'), date, power)
      await storage.appliances.appendState('dishwasher', state)
    }

    expect(await trainApplianceProfile(storage, 'dishwasher', 30)).toBe(14)
    const p = (await storage.models.getProfile('dishwasher'))!
    expect(p.version).toBe(3)
    expect(p.programs!.map(x => [x.programId, x.runs, x.avgLenMin])).toEqual([
      [0, 12, 120],
      [1, 2, 60],
    ])
    expect(p.dowRuns![3]).toBe(2)
    expect(p.dowDays!.reduce((a, b) => a + b, 0)).toBe(14)

    // Wednesday has too few Intensive runs to use it, so it falls back to all cycles; Thursday uses Eco.
    expect(pickProgram(p, 3, false, undefined)).toEqual({ source: 'all' })
    expect(pickProgram(p, 4, false, undefined).source).toBe('weekday')
    expect(pickProgram(p, 4, false, undefined).program!.programId).toBe(0)

    const date = addDays(today, 1)
    await storage.forecasts.write('surplus', date, Array.from({ length: 24 }, (_, h) => ({ t: hourStartOn(date, h), mw: h >= 11 && h < 14 ? 3_000_000 : 0 })))
    const runs = (await computeSchedule(storage, topo, date))!
    expect(runs[0]).toMatchObject({ program: 'Eco 50', program_source: 'weekday', duration_hours: 2, start_hour: 11 })

    // Excluded from learning means excluded from scheduling too.
    await topo.updateSettings('dishwasher', { excludeFromLearning: true })
    expect((await computeSchedule(storage, topo, date))!).toHaveLength(0)
  })
})

// ---- battery-held grid cost (cost model 2) ---------------------------------------------

describe('cost of battery discharge', () => {
  it('charges the loads what the grid charge it holds cost', async () => {
    const { storage } = await tmpStorage()
    const DATE = '2026-06-10'
    const streams: StreamInfo[] = [
      { graphId: 'grid_meter', nodeId: 1, endpointId: 1, role: 'grid', isGrid: true },
      { graphId: 'inverter', nodeId: 2, endpointId: 1, role: 'solar', isGrid: false },
      { graphId: 'battery', nodeId: 2, endpointId: 2, role: 'battery', isGrid: false },
      { graphId: 'kettle', nodeId: 3, endpointId: 1, role: 'load', isGrid: false },
    ]
    const tariff = new TariffService(storage)
    const energy = new EnergyAnalytics(storage, tariff, () => streams)
    freezeAt(addDays(DATE, 1), 1)
    // 0.10/kWh overnight, 0.50 otherwise (money x 10^4).
    await storage.tariffs.put('tariff', DATE, { version: 1, currency: 826, decimals: 4, unit: 0, price: Array.from({ length: 96 }, (_, i) => (i < 4 ? 1000 : 5000)) })
    const day = (f: (m: number) => number): PowerRecord[] => Array.from({ length: 1440 }, (_, m) => ({ t: dayStart(DATE) + m * 60, mw: f(m) }))
    const night = (m: number) => m < 60
    const noon = (m: number) => m >= 720 && m < 780
    // 00:00-01:00 the inverter pulls 1 kW from the grid into the battery; 12:00-13:00 the battery runs the kettle.
    await storage.series.writeMinutes(GRID_STREAM, DATE, day(m => (night(m) ? 1_000_000 : 0)))
    await storage.series.writeMinutes(nodeStream('inverter'), DATE, day(m => (night(m) ? 1_000_000 : noon(m) ? -1_000_000 : 0)))
    await storage.series.writeMinutes(nodeStream('battery'), DATE, day(m => (night(m) ? 1_000_000 : noon(m) ? -1_000_000 : 0)))
    await storage.series.writeMinutes(nodeStream('kettle'), DATE, day(m => (noon(m) ? 1_000_000 : 0)))

    const ds = (await energy.computeDaySplit(DATE, streams, emptyLedger()))!
    // 1 kWh charged at 0.10, delivered at 0.10 / 0.9 round trip.
    expect(ds.cost!.cost.kettle).toBeCloseTo(1111.1, 0)
    expect(ds.wh.get('kettle')![1]).toBeCloseTo(1000, 0) // all grid energy
    tariff.stop()
  })

  it('reports per-slot energy, PV and SoC once the history has run', async () => {
    const { storage } = await tmpStorage()
    const DATE = '2026-06-10'
    const streams: StreamInfo[] = [
      { graphId: 'grid_meter', nodeId: 1, endpointId: 1, role: 'grid', isGrid: true },
      { graphId: 'inverter', nodeId: 2, endpointId: 1, role: 'solar', isGrid: false },
      { graphId: 'battery', nodeId: 2, endpointId: 2, role: 'battery', isGrid: false },
    ]
    const tariff = new TariffService(storage)
    const energy = new EnergyAnalytics(storage, tariff, () => streams)
    freezeAt(DATE, 13)
    const day = (f: (m: number) => number): PowerRecord[] => Array.from({ length: 13 * 60 }, (_, m) => ({ t: dayStart(DATE) + m * 60, mw: f(m) }))
    await storage.series.writeMinutes(GRID_STREAM, DATE, day(() => 0))
    await storage.series.writeMinutes(nodeStream('inverter'), DATE, day(m => (m >= 720 ? -2_000_000 : 0)))
    await storage.series.writeMinutes(nodeStream('battery'), DATE, day(() => 0))
    await storage.series.writeMinutes(socStream('battery'), DATE, day(() => 120))
    expect(energy.costSlotsJson()).toMatchObject({ building: true })
    await energy.refreshHistory()
    const j = energy.costSlotsJson() as { slots: { kwh: number; solar_kwh: number; soc_pct?: number }[]; priced: boolean }
    expect(j.priced).toBe(false)
    expect(j.slots).toHaveLength(96)
    expect(j.slots[48].solar_kwh).toBeCloseTo(0.5)
    expect(j.slots[48].soc_pct).toBe(60)
    tariff.stop()
  })
})

// ---- OpenADR -----------------------------------------------------------------------------

describe('OpenADR report slots', () => {
  const hours = (date: string) => openadrDaySlots(date).map(localHour)

  it('has 24 slots on an ordinary day from local midnight', () => {
    expect(openadrDaySlots('2026-01-15').map(formatUtc)[0]).toBe('2026-01-15T00:00:00Z')
    expect(formatUtc(openadrDaySlots('2026-07-01')[0])).toBe('2026-06-30T23:00:00Z')
    expect(formatUtc(openadrDaySlots('2026-07-01')[23])).toBe('2026-07-01T22:00:00Z')
  })

  it('has 23 and 25 slots on the clock changes', () => {
    expect(hours('2026-03-29')).toEqual([0, ...Array.from({ length: 22 }, (_, i) => i + 2)])
    expect(hours('2026-10-25')).toEqual([0, 1, 1, ...Array.from({ length: 22 }, (_, i) => i + 2)])
    expect(formatUtc(openadrDaySlots('2026-10-25')[24])).toBe('2026-10-25T23:00:00Z')
  })
})

describe('OpenADR VEN', () => {
  it('registers, discovers the event and posts the forecast to a VTN without a broker', async () => {
    const { storage } = await tmpStorage()
    setClock(() => Math.floor(Date.now() / 1000))
    const date = new Date()
    const today = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    await storage.forecasts.write('surplus', today, Array.from({ length: 24 }, (_, h) => ({ t: hourStartOn(today, h), mw: h === 12 ? 1_500_000 : -500_000 })))

    const reports: Record<string, unknown>[] = []
    const calls: string[] = []
    const vtn = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => (body += c))
      req.on('end', () => {
        calls.push(`${req.method} ${req.url}`)
        const send = (status: number, json: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(json))
        if (req.url === '/auth/token') return send(200, { access_token: 'tok', expires_in: 3600 })
        if (req.headers.authorization !== 'Bearer tok') return send(401, {})
        if (req.url?.startsWith('/vens?')) return send(200, [{ id: 'ven-1', targets: ['PROGRAM_NAME:HomeForecast'] }])
        if (req.url === '/notifiers') return send(200, { mqtt: { uris: [] } })
        if (req.url?.startsWith('/programs?')) return send(200, [{ id: 'prog-1', programName: 'HomeForecast' }])
        if (req.url?.startsWith('/events?')) return send(200, [{ id: 'evt-1', reportDescriptors: [{ payloadType: 'FORECAST', readingType: 'DEMAND' }] }])
        if (req.url === '/reports') {
          reports.push(JSON.parse(body))
          return send(201, { id: `rep-${reports.length}` })
        }
        send(404, {})
      })
    })
    await new Promise<void>(r => vtn.listen(0, '127.0.0.1', r))
    const port = (vtn.address() as AddressInfo).port

    const frames: unknown[] = []
    const ven = new OpenAdrVen(storage, m => frames.push(m))
    await ven.start()
    try {
      expect(await ven.configUpdate({ enabled: true, vtn_base_url: `http://127.0.0.1:${port}`, client_id: 'id', client_secret: 's3cret', ven_name: 'test-ven' })).toBe(true)
      expect(await ven.configUpdate({ forecast_source: 'solar' })).toBe(false)
      expect(ven.configJson()).toMatchObject({ enabled: true, secret_set: true, ven_name: 'test-ven' })

      for (let i = 0; i < 100 && !reports.length; i++) await new Promise(r => setTimeout(r, 50))
      expect(ven.statusJson()).toMatchObject({ state: 'RUNNING', ven_id: 'ven-1', program_id: 'prog-1', event_id: 'evt-1', forecast_source_used: 'net' })
      const forecast = reports[0] as { eventId: string; resources: { intervals: { payloads: { values: number[] }[] }[] }[] }
      expect(forecast.eventId).toBe('evt-1')
      const intervals = forecast.resources[0].intervals
      expect(intervals.length).toBeGreaterThanOrEqual(23)
      // Net demand is minus the surplus, in kW.
      expect(intervals[0].payloads[0].values[0]).toBe(0.5)
      expect(frames.some(f => (f as { type: string }).type === 'openadr_status')).toBe(true)

      const usage = await ven.forecastDemandW(today)
      expect(usage).toMatchObject({ source: 'net', enabled: true })
      expect(usage!.w[12]).toBe(-1500)
    } finally {
      await ven.stop()
      vtn.close()
    }
  })
})

// ---- subscription log -------------------------------------------------------------------

describe('subscription log', () => {
  it('opens each day with the nodes up and reports events with the last ALIVE before a boot', async () => {
    const { storage } = await tmpStorage()
    freezeAt('2026-06-10', 9)
    const log1 = new SubscriptionLog(storage, () => [7])
    log1.record(0, SubEvent.BOOT, 'restart')
    log1.record(7, SubEvent.ESTABLISHED)
    await log1.flush()
    freezeAt('2026-06-10', 10)
    const log2 = new SubscriptionLog(storage, () => [])
    log2.record(0, SubEvent.BOOT, 'restart')
    log2.record(7, SubEvent.TERMINATED)
    const j = (await log2.diagnosticsJson('2026-06-10')) as { events: Record<string, unknown>[] }
    expect(j.events.map(e => e.event)).toEqual(['dayStart', 'upAtStart', 'boot', 'established', 'boot', 'terminated'])
    expect(j.events[4].lastAlive).toBe(at('2026-06-10', 9))
  })
})

// ---- importer ----------------------------------------------------------------------------

describe('SD import of the branch files', () => {
  it('parses a version 3 profile, state records and the price forecast', () => {
    const buf = Buffer.alloc(416)
    buf.writeUInt32LE(0x41505231, 0)
    buf.writeUInt16LE(3, 4)
    buf.writeUInt16LE(30, 6)
    buf.writeInt32LE(2_000_000, 16)
    buf.writeUInt16LE(4, 32)
    buf.writeUInt16LE(2, 36 + 3 * 2) // dow_days[Wed]
    buf.writeUInt32LE(5000, 64 + 3 * 4) // dow_energy_mwh[Wed]
    buf.writeUInt8(1, 92) // one program entry
    buf.writeUInt8(4, 96)
    buf.writeUInt16LE(3, 98)
    buf.writeInt32LE(1_800_000, 100)
    buf.writeUInt32LE(95, 108)
    buf.writeUInt16LE(2, 96 + 24 + 3 * 2)
    const p = parseApplianceProfile(buf)!
    expect(p).toMatchObject({ version: 3, windowDays: 30, avgProgramPowerMw: 2_000_000, programCount: 4 })
    expect(p.dowDays![3]).toBe(2)
    expect(p.dowEnergyMwh![3]).toBe(5000)
    expect(p.programs).toEqual([{ programId: 4, runs: 3, avgPowerMw: 1_800_000, stdPowerMw: 0, avgLenMin: 95, stdLenMin: 0, avgEnergyMwh: 0, dowRuns: [0, 0, 0, 2, 0, 0, 0] }])

    const st = Buffer.from([0x3c, 0, 0, 0, 1, 2, 0xff, 1])
    expect(parseApplianceStateRecords(st)).toEqual([{ t: 60, op: 1, program: 2, phase: 0xff, reachable: true }])

    const pf = Buffer.alloc(8 + 24)
    pf.writeUInt32LE(0x31434650, 0)
    pf.writeUInt16LE(826, 4)
    pf.writeUInt8(5, 6)
    pf.writeBigInt64LE(100n, 8)
    pf.writeBigInt64LE(2n ** 63n - 1n, 16)
    pf.writeBigInt64LE(24500n, 24)
    expect(parsePriceForecast(pf)).toEqual({ currency: 826, decimals: 5, unit: 0, periods: [{ start: 100, end: null, price: 24500 }] })
  })
})
