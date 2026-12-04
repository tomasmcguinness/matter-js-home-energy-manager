// Daily energy, cost and the solar/grid split with its battery ledger (port of
// the analytics half of node_power_logger.cpp).
//
// Finished days are computed once and cached (CacheStore "cost"/"split");
// today is always computed live. The battery ledger chains day to day.

import type { Storage } from '../storage/types.js'
import { GRID_STREAM, TARIFF_SLOT_MINUTES, TARIFF_SLOTS, nodeStream, socStream } from '../storage/types.js'
import { addDays, dayStart, isValidDate, localMinuteOfDay, nowUnix, today } from '../util/time.js'
import type { StreamInfo } from './topology.js'
import type { TariffService } from './tariff.js'
import { MAX_DAY_MINUTES, minutesArray, streamIdFor } from './powerLogger.js'

export const UNMONITORED_KEY = '__unmonitored'
const BATTERY_ROUND_TRIP = 0.9
/** The inverter never discharges below this (half-percent units: 20 = 10 %). */
const BATTERY_RESERVE_HALF_PCT = 20

/** Power a device supplies to the premises (stored readings keep the raw Matter sign). */
const supplied = (rawMw: number) => -rawMw

export interface DayCost {
  currency: number
  decimals: number
  cost: Record<string, number> // money units (x10^decimals), incl. UNMONITORED_KEY
}

export interface BatteryLedger {
  e_wh: number
  f: number
  known: boolean
  soc: boolean // e_wh is usable state of charge (half-percent above reserve), not Wh
}

const emptyLedger = (): BatteryLedger => ({ e_wh: 0, f: 0, known: false, soc: false })

export interface DaySplit {
  wh: Map<string, [number, number]> // id -> (solar Wh, grid Wh)
  end: BatteryLedger
}

interface SplitCache {
  solar_kwh: Record<string, number>
  grid_kwh: Record<string, number>
  ledger: BatteryLedger
}

export class EnergyAnalytics {
  constructor(
    private storage: Storage,
    private tariff: TariffService,
    private streams: () => StreamInfo[],
  ) {}

  private async loadMinutes(stream: string, date: string, fill = 0): Promise<number[] | null> {
    const recs = await this.storage.series.readMinutes(stream, date)
    return recs ? minutesArray(recs, dayStart(date), fill) : null
  }

  // ---- cost ------------------------------------------------------------------

  /**
   * Bill only grid import: each minute costs max(grid,0) kWh x that slot's
   * price, shared across loads and the unmonitored remainder in proportion to
   * their share of consumption (grid + solar). Null without tariff or grid data.
   */
  async computeDayCost(date: string, streams: StreamInfo[]): Promise<DayCost | null> {
    const tariff = await this.tariff.loadDay(date)
    if (!tariff) return null
    const start = dayStart(date)
    const grid = await this.loadMinutes(GRID_STREAM, date)
    if (!grid) return null

    const solar = new Array<number>(MAX_DAY_MINUTES).fill(0)
    const loads: [string, number[]][] = []
    for (const s of streams) {
      if (s.isGrid || s.role === 'battery') continue
      const m = (await this.loadMinutes(nodeStream(s.graphId), date)) ?? new Array<number>(MAX_DAY_MINUTES).fill(0)
      if (s.role === 'solar') for (let i = 0; i < MAX_DAY_MINUTES; i++) solar[i] += supplied(m[i])
      else loads.push([s.graphId, m])
    }

    const loadCost = new Array<number>(loads.length).fill(0)
    let unmonitored = 0
    for (let i = 0; i < MAX_DAY_MINUTES; i++) {
      if (grid[i] <= 0) continue
      const slot = Math.trunc(localMinuteOfDay(start + i * 60) / TARIFF_SLOT_MINUTES)
      const price = slot >= 0 && slot < TARIFF_SLOTS ? tariff.price[slot] : null
      if (price === null || price === undefined) continue
      const minuteCost = (grid[i] / 60 / 1e6) * price
      let total = grid[i] + solar[i]
      let loadsSum = 0
      for (const [, m] of loads) loadsSum += m[i] > 0 ? m[i] : 0
      if (loadsSum > total) total = loadsSum
      if (total <= 0) {
        unmonitored += minuteCost
        continue
      }
      loads.forEach(([, m], k) => {
        if (m[i] > 0) loadCost[k] += minuteCost * (m[i] / total)
      })
      unmonitored += minuteCost * ((total - loadsSum) / total)
    }

    const cost: Record<string, number> = {}
    loads.forEach(([id], k) => (cost[id] = loadCost[k]))
    cost[UNMONITORED_KEY] = unmonitored
    return { currency: tariff.currency, decimals: tariff.decimals, cost }
  }

  async dayCost(date: string, isToday: boolean, streams: StreamInfo[], allowCacheWrite = true): Promise<DayCost | null> {
    if (!isToday) {
      const cached = await this.storage.caches.get<DayCost>('cost', date)
      if (cached && typeof cached.currency === 'number' && cached.cost) return cached
    }
    const dc = await this.computeDayCost(date, streams)
    if (!dc) return null
    if (!isToday && allowCacheWrite) await this.storage.caches.put('cost', date, dc)
    return dc
  }

  // ---- solar / grid split ---------------------------------------------------------

  async computeDaySplit(
    date: string,
    streams: StreamInfo[],
    startLedger: BatteryLedger,
    hourly?: BatteryLedger[],
  ): Promise<DaySplit | null> {
    if (!isValidDate(date)) return null
    const grid = await this.loadMinutes(GRID_STREAM, date)
    if (!grid) return null
    const inv = new Array<number>(MAX_DAY_MINUTES).fill(0)
    const bat = new Array<number>(MAX_DAY_MINUTES).fill(0)
    let soc: number[] | null = null
    const loads: [string, number[]][] = []
    for (const s of streams) {
      if (s.isGrid) continue
      const m = (await this.loadMinutes(nodeStream(s.graphId), date)) ?? new Array<number>(MAX_DAY_MINUTES).fill(0)
      if (s.role === 'solar') for (let i = 0; i < MAX_DAY_MINUTES; i++) inv[i] += supplied(m[i])
      else if (s.role === 'battery') {
        for (let i = 0; i < MAX_DAY_MINUTES; i++) bat[i] += supplied(m[i])
        if (!soc) soc = await this.loadMinutes(socStream(s.graphId), date, -1)
      } else loads.push([s.graphId, m])
    }
    const haveSoc = soc !== null

    const loadSolar = new Array<number>(loads.length).fill(0)
    const loadGrid = new Array<number>(loads.length).fill(0)
    let unSolar = 0
    let unGrid = 0
    let L: BatteryLedger = { ...startLedger }
    // A Wh ledger is re-based onto the first SoC reading (keeping its mix); the reverse drops history.
    let rebase = haveSoc && !L.soc
    if (!haveSoc && L.soc) L = emptyLedger()
    let pendS = 0
    let pendG = 0

    for (let i = 0; i < MAX_DAY_MINUTES; i++) {
      const gridW = grid[i] / 1000
      const invW = inv[i] / 1000
      const batW = bat[i] / 1000 // supplied: + discharging, - charging

      let loadsSum = 0
      for (const [, m] of loads) loadsSum += m[i] > 0 ? m[i] / 1000 : 0
      let total = gridW + invW
      if (loadsSum > total) total = loadsSum

      if (total > 0) {
        const g = Math.min(gridW > 0 ? gridW / total : 0, 1)
        const invPos = invW > 0 ? invW : 0
        const dis = batW > 0 ? batW : 0
        const b = invPos > 0 ? Math.min(dis, invPos) / invPos : 0
        const f = L.known ? L.f : 0
        const s = (1 - g) * (1 - b + b * f)
        loads.forEach(([, m], k) => {
          const v = m[i]
          if (v <= 0) return
          const wh = v / 1000 / 60
          loadSolar[k] += wh * s
          loadGrid[k] += wh * (1 - s)
        })
        const unWh = (total - loadsSum) / 60
        unSolar += unWh * s
        unGrid += unWh * (1 - s)
      }

      if (haveSoc) {
        if (batW < 0) {
          const c = -batW
          const cg = invW < 0 ? Math.min(-invW, c) : 0 // pulled from the AC side
          pendS += c - cg
          pendG += cg
        }
        const sv = soc![i]
        if (sv >= 0) {
          const u = sv > BATTERY_RESERVE_HALF_PCT ? sv - BATTERY_RESERVE_HALF_PCT : 0
          const held = L.known ? L.e_wh : 0
          if (u <= 0) {
            L = emptyLedger()
            pendS = pendG = 0
          } else if (rebase && L.known) {
            L.e_wh = u
            pendS = pendG = 0
          } else if (u > held) {
            const pend = pendS + pendG
            const r = pend > 0 ? pendS / pend : L.known ? L.f : 0
            L.f = (L.f * held + r * (u - held)) / u
            L.e_wh = u
            L.known = true
            pendS = pendG = 0
          } else if (u < held) {
            L.e_wh = u
            pendS = pendG = 0
          }
          rebase = false
        }
      } else if (batW < 0) {
        const c = -batW
        const cg = invW < 0 ? Math.min(-invW, c) : 0
        const cs = c - cg
        const solarHeld = L.known ? L.f * L.e_wh : 0
        L.e_wh = (L.known ? L.e_wh : 0) + c / 60
        L.f = (solarHeld + cs / 60) / L.e_wh
        L.known = true
      } else if (batW > 0 && L.known) {
        L.e_wh -= batW / 60 / BATTERY_ROUND_TRIP
        if (L.e_wh <= 0) L = emptyLedger()
      }

      if (hourly && i % 60 === 59) hourly.push({ ...L, soc: haveSoc })
    }

    const wh = new Map<string, [number, number]>()
    loads.forEach(([id], k) => wh.set(id, [loadSolar[k], loadGrid[k]]))
    wh.set(UNMONITORED_KEY, [unSolar, unGrid])
    return { wh, end: { ...L, soc: haveSoc } }
  }

  private async readSplitCache(date: string): Promise<DaySplit | null> {
    const c = await this.storage.caches.get<SplitCache>('split', date)
    if (!c || typeof c.solar_kwh !== 'object' || typeof c.grid_kwh !== 'object' || typeof c.ledger !== 'object') return null
    const wh = new Map<string, [number, number]>()
    for (const [k, v] of Object.entries(c.solar_kwh)) {
      if (typeof v !== 'number') continue
      const g = c.grid_kwh[k]
      wh.set(k, [v * 1000, typeof g === 'number' ? g * 1000 : 0])
    }
    const l = c.ledger
    const end: BatteryLedger =
      l.known && typeof l.e_wh === 'number' && typeof l.f === 'number'
        ? { e_wh: l.e_wh, f: l.f, known: true, soc: l.soc === true }
        : { ...emptyLedger(), soc: l.soc === true }
    return { wh, end }
  }

  private async writeSplitCache(date: string, ds: DaySplit): Promise<void> {
    const solar_kwh: Record<string, number> = {}
    const grid_kwh: Record<string, number> = {}
    for (const [k, [s, g]] of ds.wh) {
      solar_kwh[k] = s / 1000
      grid_kwh[k] = g / 1000
    }
    await this.storage.caches.put('split', date, { solar_kwh, grid_kwh, ledger: ds.end })
  }

  async daySplit(date: string, isToday: boolean, streams: StreamInfo[], start: BatteryLedger): Promise<DaySplit | null> {
    if (!isToday) {
      const cached = await this.readSplitCache(date)
      if (cached) return cached
    }
    const ds = await this.computeDaySplit(date, streams, start)
    if (!ds) return null
    if (!isToday) await this.writeSplitCache(date, ds)
    return ds
  }

  /** Ledger at the end of the day before `date`, splitting missed days on demand (up to `depth` back). */
  async ledgerBefore(date: string, depth = 7): Promise<BatteryLedger> {
    if (!isValidDate(date)) return emptyLedger()
    const prev = addDays(date, -1)
    const cached = await this.readSplitCache(prev)
    if (cached) return cached.end
    if (depth <= 0 || !(await this.storage.series.readMinutes(GRID_STREAM, prev))) return emptyLedger()
    const before = await this.ledgerBefore(prev, depth - 1)
    const ds = await this.daySplit(prev, false, this.streams(), before)
    return ds ? ds.end : emptyLedger()
  }

  /** Freeze a finished day's cost and split (midnight job). */
  async freezeDay(date: string): Promise<void> {
    const streams = this.streams()
    await this.dayCost(date, false, streams, true)
    await this.daySplit(date, false, streams, await this.ledgerBefore(date))
  }

  // ---- API views ------------------------------------------------------------------

  async batterySourceJson() {
    const date = today()
    const ds = await this.computeDaySplit(date, this.streams(), await this.ledgerBefore(date))
    const known = !!ds && ds.end.known && ds.end.e_wh > 0
    if (!known) return { known: false }
    const f = Math.min(Math.max(ds!.end.f, 0), 1)
    return { known: true, solar_pct: f * 100, grid_pct: (1 - f) * 100 }
  }

  /** {"nodes":[{id,role}],"days":[{date,kwh,cost?,solar_kwh?,grid_kwh?}],"currency"?} oldest first. */
  async dailyEnergyJson(days: number) {
    const streams = this.streams()
    const nodes = streams.map(s => ({ id: s.graphId, role: s.role }))
    const out: Record<string, unknown>[] = []
    const t = today()
    let currency: number | undefined
    let ledger: BatteryLedger | undefined

    for (let back = days - 1; back >= 0; back--) {
      const date = addDays(t, -back)
      const isToday = back === 0
      const kwh: Record<string, number> = {}
      for (const s of streams) {
        const stream = streamIdFor(s)
        const hourly = await this.storage.series.readHourly(stream, date)
        if (hourly) kwh[s.graphId] = hourly.reduce((a, r) => a + r.mw, 0) / 1e6
        else {
          const minutes = await this.storage.series.readMinutes(stream, date)
          if (minutes) kwh[s.graphId] = minutes.reduce((a, r) => a + r.mw, 0) / 60 / 1e6
        }
      }
      const day: Record<string, unknown> = { date, kwh }

      const dc = await this.dayCost(date, isToday, streams, true)
      if (dc) {
        const scale = 10 ** dc.decimals
        const cost: Record<string, number> = {}
        for (const [k, v] of Object.entries(dc.cost)) cost[k] = v / scale
        day.cost = cost
        currency = dc.currency
      }

      if (!ledger) ledger = await this.ledgerBefore(date)
      const ds = await this.daySplit(date, isToday, streams, ledger)
      if (ds) {
        const solar_kwh: Record<string, number> = {}
        const grid_kwh: Record<string, number> = {}
        for (const [k, [s, g]] of ds.wh) {
          solar_kwh[k] = s / 1000
          grid_kwh[k] = g / 1000
        }
        day.solar_kwh = solar_kwh
        day.grid_kwh = grid_kwh
        ledger = ds.end
      } else ledger = emptyLedger()
      out.push(day)
    }
    const root: Record<string, unknown> = { nodes, days: out }
    if (currency !== undefined) root.currency = currency
    return root
  }

  /** Hour-by-hour ledger trace for one day (today or earlier). */
  async batteryMixTraceJson(date: string) {
    const t = today()
    if (!isValidDate(date) || date > t) return null
    const start = await this.ledgerBefore(date)
    const hourly: BatteryLedger[] = []
    const ds = await this.computeDaySplit(date, this.streams(), start, hourly)
    const root: Record<string, unknown> = { date, has_data: !!ds }
    if (ds) {
      const ledgerJson = (l: BatteryLedger) => {
        const known = l.known && l.e_wh > 0
        if (!known) return { known: false }
        const f = Math.min(Math.max(l.f, 0), 1)
        return {
          known: true,
          solar_pct: Math.round(f * 1000) / 10,
          grid_pct: Math.round((1 - f) * 1000) / 10,
          held: Math.round(l.soc ? l.e_wh * 5 : l.e_wh * 10) / 10,
        }
      }
      const anchored = ds.end.soc
      const unit = (soc: boolean) => (soc ? 'percent of capacity above the 10% reserve' : 'Wh')
      root.anchored_to_soc = anchored
      root.held_unit = unit(anchored)
      root.start_held_unit = unit(start.soc)
      root.start = ledgerJson(start)
      let hours = hourly.length
      if (date === t) {
        const elapsed = Math.trunc((nowUnix() - dayStart(date)) / 3600) + 1
        if (elapsed >= 0 && elapsed < hours) hours = elapsed
      }
      root.hours = hourly.slice(0, hours).map((l, h) => ({ hour: h, ...ledgerJson(l) }))
    }
    return root
  }

  /** Drop and rebuild cost/split caches from `date` up to yesterday. -1 on bad input. */
  async recomputeFrom(date: string): Promise<number> {
    if (!isValidDate(date)) return -1
    const t = today()
    const days: string[] = []
    for (let d = date; d < t; d = addDays(d, 1)) {
      if (days.length >= 60) return -1
      days.push(d)
      await this.storage.caches.delete('cost', d)
      await this.storage.caches.delete('split', d)
    }
    if (!days.length) return 0
    const streams = this.streams()
    let ledger = await this.ledgerBefore(days[0])
    let done = 0
    for (const d of days) {
      await this.dayCost(d, false, streams, true)
      const ds = await this.daySplit(d, false, streams, ledger)
      if (ds) {
        ledger = ds.end
        done++
      } else ledger = emptyLedger()
    }
    return done
  }
}
