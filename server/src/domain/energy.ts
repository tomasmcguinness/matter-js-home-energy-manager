// Daily energy, cost and the solar/grid split with its battery ledger, the live
// cost, the usage forecast and heatmap (port of the analytics half of
// node_power_logger.cpp).
//
// A day's solar/grid split and, when it has a tariff, its cost come from one
// pass over its minute data. Grid import the house uses costs that slot's price.
// Import that charges the battery is not charged to the loads running then: the
// ledger keeps it as the cost of the grid energy the battery holds, and the loads
// pay it when that energy is discharged. Solar, used directly or from the
// battery, is free.
//
// Finished days are computed once and cached (CacheStore "cost"/"split", tagged
// with the cost model so older caches are recomputed); today is always computed
// live. The battery ledger chains day to day.
//
// The usage history behind /api/data/daily-energy is rendered ahead of time in
// the background (every five minutes, and after a recompute) and answered from
// memory; finished days are kept across restarts.

import type { Storage } from '../storage/types.js'
import { GRID_STREAM, TARIFF_SLOT_MINUTES, TARIFF_SLOTS, nodeStream, socStream } from '../storage/types.js'
import { addDays, clockIsSet, dayStart, isSafeToken, isValidDate, localDate, localHour, localMinuteOfDay, nowUnix, today } from '../util/time.js'
import type { StreamInfo, StreamRole } from './topology.js'
import type { TariffService } from './tariff.js'
import type { TariffDay } from '../storage/types.js'
import { EPM_ACTIVE_POWER, EPM_CLUSTER, type ValueCache } from './valueCache.js'
import { MAX_DAY_MINUTES, minutesArray, streamIdFor } from './powerLogger.js'
import { log } from '../util/log.js'

export const UNMONITORED_KEY = '__unmonitored'
const BATTERY_ROUND_TRIP = 0.9
/** The inverter never discharges below this (half-percent units: 20 = 10 %). */
const BATTERY_RESERVE_HALF_PCT = 20
/** Bump when the way a day is costed changes, so cached costs are recomputed. 2: battery discharge carries the price of the grid charge it holds. */
export const COST_MODEL = 2
const MAX_RECOMPUTE_DAYS = 90

export const HISTORY_DAYS = 60 // the most any caller asks for, today included
const HISTORY_REFRESH_MS = 5 * 60 * 1000
const HISTORY_FORMAT = 2 // bump when a row's fields or their meaning change
const HISTORY_DOC = 'usage-history'

const USAGE_LOOKBACK_WEEKS = 4
const USAGE_RECENT_SCAN_DAYS = 14
const USAGE_RECENT_MAX_DAYS = 7
const USAGE_CHARGING_MIN_MW = 50 * 1000 // battery intake that counts as charging

/** Power a device supplies to the premises (stored readings keep the raw Matter sign). */
const supplied = (rawMw: number) => -rawMw

export interface DayCost {
  currency: number
  decimals: number
  cost: Record<string, number> // money units (x10^decimals), incl. UNMONITORED_KEY
}

/**
 * Energy held in the battery and the fraction of it that came from solar.
 * Unknown origin (cold start, or drained) counts as grid. On days with a
 * state-of-charge log `e_wh` is the usable charge above the reserve in
 * half-percent units (`soc`); otherwise Wh integrated from the battery's power.
 * `gk` is the kWh of priced grid charge it still holds and `gc` what that cost
 * (major currency units), so gc / gk is the average price paid per kWh charged.
 */
export interface BatteryLedger {
  e_wh: number
  f: number
  known: boolean
  soc: boolean
  gk: number
  gc: number
}

export const emptyLedger = (): BatteryLedger => ({ e_wh: 0, f: 0, known: false, soc: false, gk: 0, gc: 0 })

export interface DaySplit {
  wh: Map<string, [number, number]> // id -> (solar Wh, grid Wh)
  end: BatteryLedger
  /** The day has a tariff, so `cost` is filled. */
  priced: boolean
  cost: DayCost | null
}

/** One 15-minute tariff slot: energy used and its cost (major units), PV generation, last SoC reading. */
export interface SlotCost {
  kwh: number
  cost: number
  priced: boolean
  pv_kwh: number
  soc_half: number // -1 = no reading in the slot
}

interface SplitCache {
  model?: number
  solar_kwh: Record<string, number>
  grid_kwh: Record<string, number>
  ledger: { e_wh?: number; f?: number; known?: boolean; soc?: boolean; grid_kwh?: number; grid_cost?: number }
}

interface CostCache extends DayCost {
  model?: number
}

interface HistoryRow {
  date: string
  currency: number // -1 when the day has no cost
  row: Record<string, unknown>
}

interface HistoryDoc {
  format: number
  nodes: { id: string; role: StreamRole }[]
  rows: HistoryRow[]
}

/** The lowest price in a day's tariff (major units), or -1 when nothing is priced. */
function cheapestPrice(t: TariffDay): number {
  let lo: number | null = null
  for (const p of t.price) if (p !== null && p !== undefined && (lo === null || p < lo)) lo = p
  return lo === null ? -1 : lo / 10 ** t.decimals
}

/** Price per kWh delivered of the grid energy the battery holds, grossed up for round-trip losses. */
function batteryGridPrice(L: BatteryLedger, fallback: number): number {
  const into = L.gk > 1e-6 ? L.gc / L.gk : fallback
  return into / BATTERY_ROUND_TRIP
}

const r1 = (v: number) => Math.round(v * 10) / 10

export class EnergyAnalytics {
  #today: { date: string; ledger: BatteryLedger; slots?: SlotCost[]; priced: boolean; currency: number } = {
    date: '',
    ledger: emptyLedger(),
    priced: false,
    currency: 0,
  }
  #histRows: HistoryRow[] = []
  #histToday: HistoryRow | undefined
  #histNodes = '[]'
  #histReady = false
  #histStaleFrom = ''
  #histTimer: NodeJS.Timeout | undefined
  #histLoaded = false
  /** Serialises the day computations that read and write the caches. */
  #compute: Promise<unknown> = Promise.resolve()

  constructor(
    private storage: Storage,
    private tariff: TariffService,
    private streams: () => StreamInfo[],
    private values?: ValueCache,
    /** Display names of appliances, by graph id. */
    private names: () => Map<string, string> = () => new Map(),
  ) {}

  private withCompute<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#compute.then(fn, fn)
    this.#compute = run.catch(() => undefined)
    return run
  }

  hasRole(role: StreamRole): boolean {
    return this.streams().some(s => s.role === role)
  }

  private async loadMinutes(stream: string, date: string, fill = 0): Promise<number[] | null> {
    const recs = await this.storage.series.readMinutes(stream, date)
    return recs ? minutesArray(recs, dayStart(date), fill) : null
  }

  // ---- split and cost -------------------------------------------------------------

  /**
   * One pass over a day's minutes: the solar/grid split of every load and the
   * unmonitored remainder, the battery ledger at the end, and with a tariff the
   * cost. `hourly` collects the ledger at the end of each hour and `slots` the
   * per-slot energy and cost. Null without grid data.
   */
  async computeDaySplit(
    date: string,
    streams: StreamInfo[],
    startLedger: BatteryLedger,
    hourly?: BatteryLedger[],
    slots?: SlotCost[],
  ): Promise<DaySplit | null> {
    if (!isValidDate(date)) return null
    const start = dayStart(date)
    const tariff = await this.tariff.loadDay(date)
    const priced = tariff !== null
    const scale = tariff ? 10 ** tariff.decimals : 1
    let cheapest = tariff ? cheapestPrice(tariff) : -1
    if (cheapest < 0) cheapest = 0
    if (slots) {
      slots.length = 0
      for (let i = 0; i < TARIFF_SLOTS; i++) slots.push({ kwh: 0, cost: 0, priced: false, pv_kwh: 0, soc_half: -1 })
    }

    const grid = await this.loadMinutes(GRID_STREAM, date)
    if (!grid) return null
    const inv = new Array<number>(MAX_DAY_MINUTES).fill(0)
    const bat = new Array<number>(MAX_DAY_MINUTES).fill(0)
    const ev = new Array<number>(MAX_DAY_MINUTES).fill(0) // what a V2G charger feeds the house
    let soc: number[] | null = null
    const loads: [string, number[]][] = []
    for (const s of streams) {
      if (s.isGrid) continue
      const m = (await this.loadMinutes(nodeStream(s.graphId), date)) ?? new Array<number>(MAX_DAY_MINUTES).fill(0)
      if (s.role === 'solar') for (let i = 0; i < MAX_DAY_MINUTES; i++) inv[i] += supplied(m[i])
      else if (s.role === 'battery') {
        for (let i = 0; i < MAX_DAY_MINUTES; i++) bat[i] += supplied(m[i])
        if (!soc) soc = await this.loadMinutes(socStream(s.graphId), date, -1)
      } else {
        // An EV charger is a load while charging the car; while discharging it (V2G) it supplies the house.
        loads.push([s.graphId, m])
        if (s.role === 'evse') for (let i = 0; i < MAX_DAY_MINUTES; i++) ev[i] += Math.max(0, supplied(m[i]))
      }
    }
    const haveSoc = soc !== null

    const loadSolar = new Array<number>(loads.length).fill(0)
    const loadGrid = new Array<number>(loads.length).fill(0)
    const loadCost = new Array<number>(loads.length).fill(0)
    let unSolar = 0
    let unGrid = 0
    let unCost = 0
    let L: BatteryLedger = { ...startLedger }
    // A Wh ledger is re-based onto the first SoC reading (keeping its mix); the reverse drops history.
    let rebase = haveSoc && !L.soc
    if (!haveSoc && L.soc) L = emptyLedger()
    let pendS = 0
    let pendG = 0
    let pendGk = 0
    let pendGc = 0

    for (let i = 0; i < MAX_DAY_MINUTES; i++) {
      const slot = Math.trunc(localMinuteOfDay(start + i * 60) / TARIFF_SLOT_MINUTES)
      const inDay = slot >= 0 && slot < TARIFF_SLOTS
      const slotPrice = tariff && inDay ? tariff.price[slot] : null
      const slotPriced = slotPrice !== null && slotPrice !== undefined
      const price = slotPriced ? slotPrice / scale : 0

      const gridW = grid[i] / 1000
      const invW = inv[i] / 1000
      const batW = bat[i] / 1000 // supplied: + discharging, - charging
      const evW = ev[i] / 1000

      let loadsSum = 0
      for (const [, m] of loads) loadsSum += m[i] > 0 ? m[i] / 1000 : 0
      let total = gridW + invW + evW
      if (loadsSum > total) total = loadsSum // metering disagreement: never a negative remainder

      if (total > 0) {
        const g = Math.min(gridW > 0 ? gridW / total : 0, 1)
        const invPos = invW > 0 ? invW : 0
        // The non-grid share comes from the inverter and a V2G car, pro rata; the car's is not solar.
        const invShare = invPos + evW > 0 ? invPos / (invPos + evW) : 1
        const dis = batW > 0 ? batW : 0
        const b = invPos > 0 ? Math.min(dis, invPos) / invPos : 0
        const f = L.known ? L.f : 0
        const s = (1 - g) * invShare * (1 - b + b * f)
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

        if (priced) {
          // Import the house used, at this slot's price, plus the grid share of
          // the battery's output at what that charge cost.
          const usedImport = gridW > 0 ? Math.min(gridW, total) : 0
          const batHouse = total * (1 - g) * invShare * b
          const cost = (usedImport / 60000) * price + (batHouse / 60000) * (1 - f) * batteryGridPrice(L, cheapest)
          loads.forEach(([, m], k) => {
            if (m[i] > 0) loadCost[k] += cost * (m[i] / 1000 / total)
          })
          unCost += cost * ((total - loadsSum) / total)
          if (slots && inDay) slots[slot].cost += cost
        }
        if (slots && inDay) slots[slot].kwh += total / 60000
      }
      if (slots && inDay) {
        const sc = slots[slot]
        if (slotPriced) sc.priced = true
        // PV generation: the inverter's AC output less what the battery supplied to it.
        const pvW = invW - batW
        if (pvW > 0) sc.pv_kwh += pvW / 60000
        if (haveSoc && soc![i] >= 0) sc.soc_half = soc![i]
      }

      // Update the battery ledger with this minute's flow.
      if (haveSoc) {
        if (batW < 0) {
          const c = -batW
          const cg = invW < 0 ? Math.min(-invW, c) : 0 // pulled from the AC side
          pendS += c - cg
          pendG += cg
          if (slotPriced && cg > 0) {
            pendGk += cg / 60000
            pendGc += (cg / 60000) * price
          }
        }
        const sv = soc![i]
        if (sv >= 0) {
          const u = sv > BATTERY_RESERVE_HALF_PCT ? sv - BATTERY_RESERVE_HALF_PCT : 0
          const held = L.known ? L.e_wh : 0
          if (u <= 0) {
            L = emptyLedger() // down to the reserve: nothing usable left
            pendS = pendG = pendGk = pendGc = 0
          } else if (rebase && L.known) {
            L.e_wh = u
            pendS = pendG = pendGk = pendGc = 0
          } else if (u > held) {
            // The rise takes the mix of the charge that produced it.
            const pend = pendS + pendG
            const r = pend > 0 ? pendS / pend : L.known ? L.f : 0
            L.f = (L.f * held + r * (u - held)) / u
            L.e_wh = u
            L.known = true
            L.gk += pendGk // the grid charge comes in at what it cost
            L.gc += pendGc
            pendS = pendG = pendGk = pendGc = 0
          } else if (u < held) {
            const keep = u / held // the grid charge leaves in proportion
            L.gk *= keep
            L.gc *= keep
            L.e_wh = u
            pendS = pendG = pendGk = pendGc = 0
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
        if (slotPriced && cg > 0) {
          L.gk += cg / 60000
          L.gc += (cg / 60000) * price
        }
      } else if (batW > 0 && L.known) {
        const before = L.e_wh
        L.e_wh -= batW / 60 / BATTERY_ROUND_TRIP
        if (L.e_wh <= 0) L = emptyLedger()
        else {
          L.gk *= L.e_wh / before
          L.gc *= L.e_wh / before
        }
      }

      if (hourly && i % 60 === 59) hourly.push({ ...L, soc: haveSoc })
    }

    const wh = new Map<string, [number, number]>()
    loads.forEach(([id], k) => wh.set(id, [loadSolar[k], loadGrid[k]]))
    wh.set(UNMONITORED_KEY, [unSolar, unGrid])
    let cost: DayCost | null = null
    if (tariff) {
      // Costs are kept in the tariff's money units (value x 10^decimals), as cached.
      const c: Record<string, number> = {}
      loads.forEach(([id], k) => (c[id] = loadCost[k] * scale))
      c[UNMONITORED_KEY] = unCost * scale
      cost = { currency: tariff.currency, decimals: tariff.decimals, cost: c }
    }
    return { wh, end: { ...L, soc: haveSoc }, priced, cost }
  }

  /** The day's cost on its own (null without tariff or grid data). */
  async computeDayCost(date: string, streams: StreamInfo[], start?: BatteryLedger): Promise<DayCost | null> {
    const ds = await this.computeDaySplit(date, streams, start ?? (await this.ledgerBefore(date)))
    return ds?.cost ?? null
  }

  private async readSplitCache(date: string): Promise<Omit<DaySplit, 'priced' | 'cost'> | null> {
    const c = await this.storage.caches.get<SplitCache>('split', date)
    if (!c || typeof c.solar_kwh !== 'object' || typeof c.grid_kwh !== 'object' || typeof c.ledger !== 'object') return null
    // Splits cached before the ledger carried the cost of its grid charge are recomputed.
    if (c.model !== COST_MODEL) return null
    const wh = new Map<string, [number, number]>()
    for (const [k, v] of Object.entries(c.solar_kwh)) {
      if (typeof v !== 'number') continue
      const g = c.grid_kwh[k]
      wh.set(k, [v * 1000, typeof g === 'number' ? g * 1000 : 0])
    }
    const l = c.ledger
    const end = emptyLedger()
    end.soc = l.soc === true
    if (l.known && typeof l.e_wh === 'number' && typeof l.f === 'number') {
      end.e_wh = l.e_wh
      end.f = l.f
      end.known = true
      if (typeof l.grid_kwh === 'number' && typeof l.grid_cost === 'number') {
        end.gk = l.grid_kwh
        end.gc = l.grid_cost
      }
    }
    return { wh, end }
  }

  private async writeSplitCache(date: string, ds: DaySplit): Promise<void> {
    const solar_kwh: Record<string, number> = {}
    const grid_kwh: Record<string, number> = {}
    for (const [k, [s, g]] of ds.wh) {
      solar_kwh[k] = s / 1000
      grid_kwh[k] = g / 1000
    }
    const L = ds.end
    await this.storage.caches.put('split', date, {
      model: COST_MODEL,
      solar_kwh,
      grid_kwh,
      ledger: { e_wh: L.e_wh, f: L.f, known: L.known, soc: L.soc, grid_kwh: L.gk, grid_cost: L.gc },
    })
  }

  private async readCostCache(date: string): Promise<DayCost | null> {
    const c = await this.storage.caches.get<CostCache>('cost', date)
    if (!c || typeof c.currency !== 'number' || typeof c.decimals !== 'number' || typeof c.cost !== 'object') return null
    if (c.model !== COST_MODEL) return null
    return { currency: c.currency, decimals: c.decimals, cost: c.cost }
  }

  /**
   * A day's split and (with a tariff) cost. A finished day's data never
   * changes, so it is computed once and cached; today is always computed live.
   * The pass starts from `start`, or the previous day's closing ledger.
   */
  async dayFigures(date: string, isToday: boolean, streams: StreamInfo[], start?: BatteryLedger, slots?: SlotCost[]): Promise<DaySplit | null> {
    if (!isToday) {
      const cached = await this.readSplitCache(date)
      if (cached) {
        if (!(await this.tariff.loadDay(date))) return { ...cached, priced: false, cost: null } // nothing to price
        const cost = await this.readCostCache(date)
        if (cost) return { ...cached, priced: true, cost }
      }
    }
    const from = start ?? (await this.ledgerBefore(date))
    const ds = await this.computeDaySplit(date, streams, from, undefined, slots)
    if (!ds) return null
    if (!isToday) {
      await this.writeSplitCache(date, ds)
      if (ds.cost) await this.storage.caches.put('cost', date, { model: COST_MODEL, ...ds.cost })
    }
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
    const ds = await this.dayFigures(prev, false, this.streams(), before)
    return ds ? ds.end : emptyLedger()
  }

  /** Freeze a finished day's split and cost, carrying the battery ledger on (midnight job). */
  freezeDay(date: string): Promise<void> {
    return this.withCompute(async () => {
      await this.dayFigures(date, false, this.streams())
    })
  }

  private todayStore(date: string, ds: DaySplit, slots?: SlotCost[]): void {
    this.#today.date = date
    this.#today.ledger = ds.end
    if (slots) {
      this.#today.slots = slots
      this.#today.priced = ds.priced
      this.#today.currency = ds.cost?.currency ?? 0
    }
  }

  // ---- API views ------------------------------------------------------------------

  async batterySourceJson() {
    const date = today()
    // Today's split, run from yesterday's closing ledger, leaves the ledger as it stands now.
    const ds = await this.computeDaySplit(date, this.streams(), await this.ledgerBefore(date))
    if (ds) this.todayStore(date, ds)
    const known = !!ds && ds.end.known && ds.end.e_wh > 0
    if (!known) return { known: false }
    const f = Math.min(Math.max(ds!.end.f, 0), 1)
    return { known: true, solar_pct: f * 100, grid_pct: (1 - f) * 100 }
  }

  /** One day of the usage history. Days are rendered oldest first, so the day before already has its ledger cached. */
  private async renderDay(date: string, isToday: boolean, streams: StreamInfo[]): Promise<HistoryRow> {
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
    const row: Record<string, unknown> = { date, kwh }
    let currency = -1
    const slots: SlotCost[] | undefined = isToday ? [] : undefined
    const ds = await this.dayFigures(date, isToday, streams, undefined, slots)
    if (ds) {
      if (isToday) this.todayStore(date, ds, slots)
      // Cost in major currency units, so days priced with different precision still add up.
      if (ds.cost) {
        const scale = 10 ** ds.cost.decimals
        const cost: Record<string, number> = {}
        for (const [k, v] of Object.entries(ds.cost.cost)) cost[k] = v / scale
        row.cost = cost
        currency = ds.cost.currency
      }
      const solar_kwh: Record<string, number> = {}
      const grid_kwh: Record<string, number> = {}
      for (const [k, [s, g]] of ds.wh) {
        solar_kwh[k] = s / 1000
        grid_kwh[k] = g / 1000
      }
      row.solar_kwh = solar_kwh
      row.grid_kwh = grid_kwh
    }
    return { date, currency, row }
  }

  // ---- usage history --------------------------------------------------------------

  /** Load the kept history and refresh it every few minutes. */
  start(): void {
    const tick = () => void this.refreshHistory().catch(e => log.warn('energy', `Usage history refresh failed: ${(e as Error).message}`))
    tick()
    this.#histTimer = setInterval(tick, HISTORY_REFRESH_MS)
    this.#histTimer.unref()
  }

  stop(): void {
    clearInterval(this.#histTimer)
  }

  private async loadHistory(): Promise<void> {
    this.#histLoaded = true
    const doc = await this.storage.documents.get<HistoryDoc>(HISTORY_DOC)
    if (!doc || doc.format !== HISTORY_FORMAT || !Array.isArray(doc.rows) || !Array.isArray(doc.nodes)) return
    this.#histRows = doc.rows.filter(r => r && isValidDate(r.date) && typeof r.row === 'object')
    this.#histNodes = JSON.stringify(doc.nodes)
    this.#histReady = true
    log.info('energy', `Loaded usage history (${this.#histRows.length} day(s))`)
  }

  /**
   * Bring the history up to date: render what is missing or stale, reuse the
   * rest, and always re-render today. The current rows keep being served until
   * this finishes.
   */
  refreshHistory(): Promise<void> {
    return this.withCompute(async () => {
      if (!this.#histLoaded) await this.loadHistory()
      if (!clockIsSet()) return
      const streams = this.streams()
      const nodesArr = streams.map(s => ({ id: s.graphId, role: s.role }))
      const nodes = JSON.stringify(nodesArr)
      const t = today()
      const staleFrom = this.#histStaleFrom
      this.#histStaleFrom = ''

      // The rows hold one figure per stream, so a topology edit touches all of them.
      const rebuild = nodes !== this.#histNodes
      let changed = rebuild
      const rows: HistoryRow[] = []
      for (let back = HISTORY_DAYS - 1; back >= 1; back--) {
        const date = addDays(t, -back)
        const have = rebuild ? undefined : this.#histRows.find(r => r.date === date)
        if (have && (!staleFrom || date < staleFrom)) rows.push(have)
        else {
          rows.push(await this.renderDay(date, false, streams))
          changed = true
        }
      }
      const todayRow = await this.renderDay(t, true, streams)

      if (changed) {
        this.#histRows = rows
        this.#histNodes = nodes
      }
      this.#histToday = todayRow
      this.#histReady = true
      if (changed) {
        await this.storage.documents.put(HISTORY_DOC, { format: HISTORY_FORMAT, nodes: nodesArr, rows } satisfies HistoryDoc)
        log.info('energy', `Usage history updated to ${t}`)
      }
    })
  }

  /** {"nodes":[{id,role}],"days":[{date,kwh,cost?,solar_kwh?,grid_kwh?}],"currency"?} oldest first; {"building":true,...} until ready. */
  dailyEnergyJson(days: number) {
    days = Math.min(Math.max(Math.trunc(days) || 1, 1), HISTORY_DAYS)
    if (!this.#histReady || !clockIsSet()) return { building: true, nodes: [], days: [] }
    const t = today()
    const out: Record<string, unknown>[] = []
    let currency = -1
    for (let back = days - 1; back >= 0; back--) {
      const date = addDays(t, -back)
      const row = this.#histToday?.date === date ? this.#histToday : this.#histRows.find(r => r.date === date)
      if (row) {
        out.push(row.row)
        if (row.currency >= 0) currency = row.currency
      } else out.push({ date, kwh: {} }) // a day with no row yet goes out as a day with no data
    }
    const root: Record<string, unknown> = { nodes: JSON.parse(this.#histNodes), days: out }
    if (currency >= 0) root.currency = currency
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
        const o: Record<string, unknown> = {
          known: true,
          solar_pct: Math.round(f * 1000) / 10,
          grid_pct: Math.round((1 - f) * 1000) / 10,
          // State-of-charge days hold usable charge in half-percent; older days hold Wh.
          held: Math.round(l.soc ? l.e_wh * 5 : l.e_wh * 10) / 10,
          // Priced grid charge still held, what it cost, and so what was paid per kWh.
          grid_kwh_charged: Math.round(l.gk * 1000) / 1000,
          grid_cost: Math.round(l.gc * 10000) / 10000,
        }
        if (l.gk > 1e-6) o.grid_price_per_kwh = Math.round((l.gc / l.gk) * 10000) / 10000
        return o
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

  /**
   * Drop and rebuild the cost/split caches from `date` up to yesterday (at most
   * 90 days), then re-render the usage history from that date. -1 on bad input.
   */
  async recomputeFrom(date: string): Promise<number> {
    const done = await this.withCompute(async () => {
      if (!isValidDate(date)) return -1
      const t = today()
      const days: string[] = []
      for (let d = date; d < t; d = addDays(d, 1)) {
        if (days.length >= MAX_RECOMPUTE_DAYS) return -1
        days.push(d)
      }
      if (!days.length) return 0
      // Later days chain their battery ledger from earlier ones, so every cache is dropped before any is rebuilt.
      for (const d of days) {
        await this.storage.caches.delete('cost', d)
        await this.storage.caches.delete('split', d)
      }
      const streams = this.streams()
      let ledger = await this.ledgerBefore(days[0])
      let n = 0
      for (const d of days) {
        const ds = await this.dayFigures(d, false, streams, ledger)
        if (ds) {
          ledger = ds.end
          n++
        } else ledger = emptyLedger() // no grid data: the battery's history is lost
      }
      return n
    })
    if (done >= 0) {
      if (!this.#histStaleFrom || date < this.#histStaleFrom) this.#histStaleFrom = date
      void this.refreshHistory().catch(() => undefined)
    }
    return done
  }

  // ---- heatmap --------------------------------------------------------------------

  /**
   * Hourly mean (Wh) and peak (W, sign of the largest-magnitude reading) of one
   * stream over the last `days` days, oldest first. A day whose minute data is
   * gone falls back to the hourly rollup, with no peak. Null for an unsafe id.
   */
  async heatmapJson(graphId: string, days: number) {
    if (!isSafeToken(graphId)) return null
    const info = this.streams().find(s => s.graphId === graphId)
    const root: Record<string, unknown> = { id: graphId }
    if (info) root.role = info.role
    const stream = info ? streamIdFor(info) : graphId === 'grid' ? GRID_STREAM : nodeStream(graphId)
    const t = today()
    const out = []
    for (let back = days - 1; back >= 0; back--) {
      const date = addDays(t, -back)
      const sum = new Array<number>(24).fill(0)
      const count = new Array<number>(24).fill(0)
      const peak = new Array<number>(24).fill(0)
      let recs = await this.storage.series.readMinutes(stream, date)
      const havePeak = recs !== null
      if (!recs) recs = await this.storage.series.readHourly(stream, date)
      for (const r of recs ?? []) {
        const h = localHour(r.t)
        sum[h] += r.mw
        if (count[h] === 0 || Math.abs(r.mw) > Math.abs(peak[h])) peak[h] = r.mw
        count[h]++
      }
      out.push({
        date,
        // The hour's mean power in W is its energy in Wh.
        wh: sum.map((s, h) => (count[h] ? Math.round(s / count[h] / 100) / 10 : null)),
        peak_w: peak.map((p, h) => (count[h] && havePeak ? Math.round(p / 100) / 10 : null)),
      })
    }
    root.days = out
    return root
  }

  // ---- usage forecast -------------------------------------------------------------

  private async hourlyByHour(stream: string, date: string): Promise<{ mw: number[]; have: boolean[] } | null> {
    const recs = await this.storage.series.readHourly(stream, date)
    if (!recs) return null
    const mw = new Array<number>(24).fill(0)
    const have = new Array<boolean>(24).fill(false)
    for (const r of recs) {
      const h = localHour(r.t)
      mw[h] = r.mw
      have[h] = true
    }
    return { mw, have }
  }

  /**
   * Expected usage for a day, per appliance and for the unmonitored remainder:
   * each stream's hourly history averaged over the same weekday in the last few
   * weeks, or the most recent days without that. Null on a bad date.
   */
  async usageForecastJson(date: string) {
    if (!isValidDate(date)) return null
    const hasGrid = async (d: string) => (await this.storage.series.readHourly(GRID_STREAM, d)) !== null

    // Only days with grid data count: the unmonitored remainder needs it.
    const days: string[] = []
    let method = 'same-weekday'
    for (let w = 1; w <= USAGE_LOOKBACK_WEEKS; w++) {
      const prior = addDays(date, -7 * w)
      if (await hasGrid(prior)) days.push(prior)
    }
    if (!days.length) {
      method = 'recent-days'
      for (let d = 1; d <= USAGE_RECENT_SCAN_DAYS && days.length < USAGE_RECENT_MAX_DAYS; d++) {
        const prior = addDays(date, -d)
        if (await hasGrid(prior)) days.push(prior)
      }
    }

    const streams = this.streams()
    const loads = streams.filter(s => s.role === 'load')
    const loadSum = loads.map(() => new Array<number>(24).fill(0))
    const otherSum = new Array<number>(24).fill(0)
    const count = new Array<number>(24).fill(0)

    for (const day of days) {
      const grid = await this.hourlyByHour(GRID_STREAM, day)
      if (!grid) continue
      // What the house used is grid plus inverter output; the battery's flow is already in the inverter's reading.
      // An EV charger's flow is netted out too: charging the car is not the house's consumption, V2G output feeds it.
      const sup = new Array<number>(24).fill(0)
      const loadMw = loads.map(() => new Array<number>(24).fill(0))
      let k = 0
      for (const s of streams) {
        const isLoad = s.role === 'load'
        if (isLoad || s.role === 'solar' || s.role === 'evse') {
          const v = await this.hourlyByHour(nodeStream(s.graphId), day)
          if (v) for (let h = 0; h < 24; h++) {
            if (isLoad) loadMw[k][h] = v.mw[h] > 0 ? v.mw[h] : 0
            else sup[h] += supplied(v.mw[h])
          }
        }
        if (isLoad) k++
      }
      for (let h = 0; h < 24; h++) {
        if (!grid.have[h]) continue
        count[h]++
        let loadsTotal = 0
        for (let l = 0; l < loads.length; l++) {
          loadSum[l][h] += loadMw[l][h]
          loadsTotal += loadMw[l][h]
        }
        const house = grid.mw[h] + sup[h]
        if (house > loadsTotal) otherSum[h] += house - loadsTotal
      }
    }

    // Scheduled battery charging from the grid: what the inverter draws in hours
    // when the battery is taking charge, averaged over the most recent days (a
    // charge schedule follows the tariff rather than the weekday).
    const haveBattery = streams.some(s => s.role === 'battery')
    const chargeSum = new Array<number>(24).fill(0)
    const chargeCount = new Array<number>(24).fill(0)
    let chargeDays = 0
    for (let d = 1; haveBattery && d <= USAGE_RECENT_SCAN_DAYS && chargeDays < USAGE_RECENT_MAX_DAYS; d++) {
      const prior = addDays(date, -d)
      const grid = await this.hourlyByHour(GRID_STREAM, prior)
      if (!grid) continue
      chargeDays++
      const invDraw = new Array<number>(24).fill(0)
      const batCharge = new Array<number>(24).fill(0) // raw sign: + = into the device
      for (const s of streams) {
        const isBattery = s.role === 'battery'
        if (!isBattery && s.role !== 'solar') continue
        const v = await this.hourlyByHour(nodeStream(s.graphId), prior)
        if (!v) continue
        for (let h = 0; h < 24; h++) (isBattery ? batCharge : invDraw)[h] += v.mw[h]
      }
      for (let h = 0; h < 24; h++) {
        if (!grid.have[h]) continue
        chargeCount[h]++
        if (batCharge[h] >= USAGE_CHARGING_MIN_MW && invDraw[h] > 0) chargeSum[h] += invDraw[h]
      }
    }

    const avg = (sum: number[], n: number[]) => sum.map((s, h) => r1(n[h] ? s / n[h] / 1000 : 0))
    const names = this.names()
    const root: Record<string, unknown> = {
      date,
      method,
      days_used: days.length,
      appliances: loads.map((s, l) => ({ graph_id: s.graphId, name: names.get(s.graphId) || s.graphId, power_w: avg(loadSum[l], count) })),
      other_w: avg(otherSum, count),
    }
    if (haveBattery) {
      root.battery_days_used = chargeDays
      root.battery_charge_w = avg(chargeSum, chargeCount)
    }
    return root
  }

  // ---- live cost ------------------------------------------------------------------

  /**
   * The cost of what the house is drawing right now, priced as the daily cost
   * is: import the house uses costs the current slot's price, the battery's
   * output what its grid charge cost (its solar share is free), solar nothing.
   * Import charging the battery is reported on its own.
   */
  async liveCostJson() {
    const streams = this.streams()
    const live = streams.map(s => {
      const v = this.values?.get(s.nodeId, s.endpointId, EPM_CLUSTER, EPM_ACTIVE_POWER)
      return { s, have: v !== undefined, mw: v?.value ?? 0 }
    })
    const grid = live.find(l => l.s.role === 'grid')
    if (!grid || !grid.have) return { available: false }

    const gridW = grid.mw / 1000
    let invW = 0
    let batW = 0
    let evW = 0
    let loadsSum = 0
    let haveBattery = false
    let complete = true
    for (const l of live) {
      if (l === grid) continue
      if (!l.have) {
        complete = false
        continue
      }
      if (l.s.role === 'solar') invW += supplied(l.mw) / 1000
      else if (l.s.role === 'battery') {
        batW += supplied(l.mw) / 1000
        haveBattery = true
      } else if (l.mw > 0) loadsSum += l.mw / 1000
      else if (l.s.role === 'evse') evW += supplied(l.mw) / 1000 // V2G: the car feeds the house
    }
    let total = gridW + invW + evW
    if (loadsSum > total) total = loadsSum
    if (total < 0) total = 0

    const g = Math.min(total > 0 && gridW > 0 ? gridW / total : 0, 1)
    const invPos = invW > 0 ? invW : 0
    const invShare = invPos + evW > 0 ? invPos / (invPos + evW) : 1 // the inverter's part of the non-grid share
    const dis = batW > 0 ? batW : 0
    const b = invPos > 0 ? Math.min(dis, invPos) / invPos : 0

    // Price in force now, in major currency units per kWh.
    const now = nowUnix()
    const date = localDate(now)
    let priced = false
    let price = 0
    let cheapest = 0
    let currency = 0
    const tariff = await this.tariff.loadDay(date)
    if (tariff) {
      const slot = Math.trunc(localMinuteOfDay(now) / TARIFF_SLOT_MINUTES)
      const p = tariff.price[slot]
      if (p !== null && p !== undefined) {
        priced = true
        price = p / 10 ** tariff.decimals
        currency = tariff.currency
        cheapest = Math.max(cheapestPrice(tariff), 0)
      }
    }

    // The ledger as of the last time today was computed (at most a few minutes old).
    const L = this.#today.date === date ? this.#today.ledger : emptyLedger()
    const f = L.known ? L.f : 0
    const batPrice = batteryGridPrice(L, cheapest) * (1 - f) // per kWh delivered, solar share free

    const importW = gridW > 0 ? gridW : 0
    const usedImport = Math.min(importW, total)
    const batHouse = total * (1 - g) * invShare * b
    const rate = (usedImport / 1000) * price + (batHouse / 1000) * batPrice // per hour
    const chargeRate = ((importW - usedImport) / 1000) * price // import going into the battery

    const root: Record<string, unknown> = { available: true, complete, priced }
    if (priced) {
      root.currency = currency
      root.price = price
    }
    root.consumption_w = total
    root.import_w = importW
    root.export_w = gridW < 0 ? -gridW : 0
    const nonGrid = total * (1 - g)
    root.sources_w = { grid: total * g, solar: nonGrid * invShare * (1 - b), battery: nonGrid * invShare * b }
    // A V2G car's output; its charge was already costed to the charger as a load, so it is free here.
    if (live.some(l => l.s.role === 'evse')) (root.sources_w as Record<string, number>).vehicle = nonGrid * (1 - invShare)
    if (priced) {
      root.cost_per_hour = rate
      if (total > 0) root.effective_price = rate / (total / 1000)
      if (haveBattery) {
        root.battery_price = batPrice
        root.battery_charge_cost_per_hour = chargeRate
      }
    }
    const names = this.names()
    root.loads = live
      .filter(l => l.s.role === 'load' || l.s.role === 'evse')
      .map(l => {
        const o: Record<string, unknown> = { id: l.s.graphId, name: names.get(l.s.graphId) || l.s.graphId }
        if (l.have) {
          const w = l.mw > 0 ? l.mw / 1000 : 0
          o.power_w = w
          if (priced) o.cost_per_hour = total > 0 ? (rate * w) / total : 0
        }
        return o
      })
    const un: Record<string, unknown> = { power_w: total - loadsSum }
    if (priced) un.cost_per_hour = total > 0 ? (rate * (total - loadsSum)) / total : rate
    root.unmonitored = un
    return root
  }

  /** Today's per-slot energy, cost, PV and SoC, from the last history refresh. */
  costSlotsJson() {
    const t = today()
    const ready = !!this.#today.slots && this.#today.date === t
    const root: Record<string, unknown> = { date: t, building: !ready }
    if (ready) {
      root.priced = this.#today.priced
      if (this.#today.priced) root.currency = this.#today.currency
      root.slots = this.#today.slots!.map(sl => {
        const o: Record<string, unknown> = { kwh: Math.round(sl.kwh * 10000) / 10000 }
        if (sl.priced) o.cost = Math.round(sl.cost * 100000) / 100000
        o.solar_kwh = Math.round(sl.pv_kwh * 10000) / 10000
        if (sl.soc_half >= 0) o.soc_pct = sl.soc_half / 2
        return o
      })
    }
    return root
  }
}
