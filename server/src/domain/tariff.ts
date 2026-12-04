// Electricity tariff (port of tariff.cpp + commodity_price.cpp).
//
// The tariff source is whatever Matter endpoint is wired to the consumer unit's
// `tariff` handle. Its Commodity Tariff cluster (0x0700) describes the current
// and next day; each is resolved to 96 x 15-minute price slots and persisted as
// a "tariff" day. Prices observed on the Commodity Price cluster (CurrentPrice
// attribute + PriceChange event) are recorded per slot as "price" days and laid
// over the schedule by loadDay(): the recorded price is what was charged.
//
// matter.js hands us decoded cluster structs, so unlike the firmware there is no
// TLV decoding here — only the resolution logic.

import type { Storage, TariffDay } from '../storage/types.js'
import { TARIFF_SLOT_MINUTES, TARIFF_SLOTS } from '../storage/types.js'
import { isValidDate, localDate, localMinuteOfDay, nowUnix } from '../util/time.js'
import type { Topology } from './topology.js'
import { log } from '../util/log.js'

const FLUSH_DELAY_MS = 2000
const PRICE_TICK_MS = 5 * 60 * 1000
const MAX_BACKFILL_S = 2 * 24 * 3600
const MATTER_EPOCH_OFFSET_S = 946_684_800

/** matter.js converts epoch-s to unix; accept raw Matter-epoch values too. */
export function toUnix(epochS: number): number {
  return epochS < 900_000_000 ? epochS + MATTER_EPOCH_OFFSET_S : epochS
}

const num = (v: unknown): number | undefined =>
  typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : undefined

interface DayEntry {
  id: number
  start: number
  duration: number // -1 = until the next entry
}
interface Period {
  entryIds: number[]
  componentIds: number[]
}
interface Component {
  id: number
  price?: number
  threshold?: number
}
interface Day {
  unixDate: number
  entryIds: number[]
}

/** Shape of the decoded Commodity Tariff attributes we use (matter.js names). */
export interface CommodityTariffState {
  tariffInfo?: unknown
  tariffUnit?: unknown
  dayEntries?: unknown
  tariffPeriods?: unknown
  tariffComponents?: unknown
  currentDay?: unknown
  nextDay?: unknown
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null

function decodeDay(v: unknown): Day | undefined {
  if (!isObj(v)) return undefined
  const date = num(v.date)
  if (date === undefined) return undefined
  const ids = Array.isArray(v.dayEntryIds) ? v.dayEntryIds.map(Number) : []
  return { unixDate: toUnix(date), entryIds: ids }
}

/** Local date a DayStruct is for: the local date of its midday (servers may send local or UTC midnight). */
function dateOfDay(unixDate: number): string {
  return localDate(unixDate + 12 * 3600)
}

export class TariffService {
  #source: { nodeId: number; endpointId: number } | undefined
  #currency = 0
  #decimals = 0
  #unit = 0
  #provider = ''
  #label = ''
  #entries: DayEntry[] = []
  #periods: Period[] = []
  #components: Component[] = []
  #currentDay: Day | undefined
  #nextDay: Day | undefined
  #flushTimer: NodeJS.Timeout | undefined

  readonly prices: CommodityPriceService

  constructor(private storage: Storage) {
    this.prices = new CommodityPriceService(storage, () => this.#source)
  }

  get source() {
    return this.#source
  }

  /** Re-derive the tariff source from the graph. Returns true if it changed. */
  refreshSource(topology: Topology): boolean {
    const next = topology.tariffSource()
    const changed = next?.nodeId !== this.#source?.nodeId || next?.endpointId !== this.#source?.endpointId
    this.#source = next
    if (changed) {
      this.#provider = ''
      this.#label = ''
      this.#currency = this.#decimals = this.#unit = 0
      this.#entries = []
      this.#periods = []
      this.#components = []
      this.#currentDay = this.#nextDay = undefined
      this.prices.reset()
      log.info('tariff', next ? `Tariff source: node ${next.nodeId} endpoint ${next.endpointId}` : 'No tariff source assigned')
    }
    return changed
  }

  isSource(nodeId: number, endpointId: number): boolean {
    return this.#source?.nodeId === nodeId && this.#source?.endpointId === endpointId
  }

  /** Feed the latest Commodity Tariff state of an endpoint (any subset of attributes). */
  onTariffState(nodeId: number, endpointId: number, state: CommodityTariffState): void {
    if (!this.isSource(nodeId, endpointId)) return
    if ('tariffInfo' in state) {
      const info = state.tariffInfo
      this.#provider = ''
      this.#label = ''
      this.#currency = 0
      this.#decimals = 0
      if (isObj(info)) {
        if (typeof info.providerName === 'string') this.#provider = info.providerName
        if (typeof info.tariffLabel === 'string') this.#label = info.tariffLabel
        if (isObj(info.currency)) {
          this.#currency = num(info.currency.currency) ?? 0
          this.#decimals = num(info.currency.decimalPoints) ?? 0
        }
        if (info.blockMode !== null && info.blockMode !== undefined && info.blockMode !== 0) {
          log.warn('tariff', "Block tariff: costs use the lowest block's price")
        }
      }
    }
    if ('tariffUnit' in state) this.#unit = num(state.tariffUnit) ?? 0
    if ('dayEntries' in state) {
      this.#entries = Array.isArray(state.dayEntries)
        ? state.dayEntries.filter(isObj).map(e => ({
            id: num(e.dayEntryId) ?? 0,
            start: num(e.startTime) ?? 0,
            duration: num(e.duration) ?? -1,
          }))
        : []
    }
    if ('tariffPeriods' in state) {
      this.#periods = Array.isArray(state.tariffPeriods)
        ? state.tariffPeriods.filter(isObj).map(p => ({
            entryIds: Array.isArray(p.dayEntryIds) ? p.dayEntryIds.map(Number) : [],
            componentIds: Array.isArray(p.tariffComponentIds) ? p.tariffComponentIds.map(Number) : [],
          }))
        : []
    }
    if ('tariffComponents' in state) {
      this.#components = Array.isArray(state.tariffComponents)
        ? state.tariffComponents.filter(isObj).map(c => {
            const out: Component = { id: num(c.tariffComponentId) ?? 0 }
            if (isObj(c.price) && num(c.price.price) !== undefined) out.price = num(c.price.price)
            if (c.threshold !== null && c.threshold !== undefined) out.threshold = num(c.threshold)
            return out
          })
        : []
    }
    if ('currentDay' in state) this.#currentDay = decodeDay(state.currentDay)
    if ('nextDay' in state) this.#nextDay = decodeDay(state.nextDay)
    this.scheduleFlush()
  }

  /** Sum of the period's un-thresholded components; block tariffs fall back to the lowest block. */
  private entryPrice(entryId: number): number | null {
    let found = false
    let total = 0
    let block: { threshold: number; price: number } | undefined
    for (const p of this.#periods) {
      if (!p.entryIds.includes(entryId)) continue
      for (const cid of p.componentIds) {
        for (const c of this.#components) {
          if (c.id !== cid || c.price === undefined) continue
          if (c.threshold === undefined) {
            total += c.price
            found = true
          } else if (!block || c.threshold < block.threshold) {
            block = { threshold: c.threshold, price: c.price }
          }
        }
      }
    }
    if (found) return total
    if (block) return block.price
    return null
  }

  /** Each slot takes the entry with the latest start at/before it, unless its duration has elapsed. */
  resolveDay(day: Day): (number | null)[] {
    const out: (number | null)[] = []
    for (let slot = 0; slot < TARIFF_SLOTS; slot++) {
      const minute = slot * TARIFF_SLOT_MINUTES
      let best: DayEntry | undefined
      for (const id of day.entryIds) {
        for (const e of this.#entries) {
          if (e.id !== id || e.start > minute) continue
          if (!best || e.start > best.start) best = e
        }
      }
      if (!best || (best.duration >= 0 && minute >= best.start + best.duration)) out.push(null)
      else out.push(this.entryPrice(best.id))
    }
    return out
  }

  private scheduleFlush(): void {
    clearTimeout(this.#flushTimer)
    this.#flushTimer = setTimeout(() => void this.flush(), FLUSH_DELAY_MS)
  }

  async flush(): Promise<void> {
    if (this.#unit === 1) log.warn('tariff', 'Tariff is priced per kVAh; treating it as per kWh')
    for (const d of [this.#currentDay, this.#nextDay]) {
      if (!d) continue
      const date = dateOfDay(d.unixDate)
      await this.storage.tariffs.put('tariff', date, {
        version: 1,
        currency: this.#currency,
        decimals: this.#decimals,
        unit: this.#unit,
        price: this.resolveDay(d),
      })
      log.info('tariff', `Wrote tariff for ${date}`)
    }
  }

  /** The schedule for a day with recorded Commodity Price slots laid over it. */
  async loadDay(date: string): Promise<TariffDay | null> {
    if (!isValidDate(date)) return null
    const tariff = await this.storage.tariffs.get('tariff', date)
    const recorded = await this.storage.tariffs.get('price', date)
    if (!recorded) return tariff
    if (!tariff) return recorded
    const out: TariffDay = { ...tariff, price: [...tariff.price] }
    for (let i = 0; i < TARIFF_SLOTS; i++) {
      let v = recorded.price[i]
      if (v === null || v === undefined) continue
      for (let d = recorded.decimals; d < out.decimals; d++) v *= 10
      for (let d = out.decimals; d < recorded.decimals; d++) v = Math.trunc(v / 10)
      out.price[i] = v
    }
    return out
  }

  async dayJson(date: string) {
    const root: Record<string, unknown> = { date: isValidDate(date) ? date : '', assigned: this.#source !== undefined }
    if (this.#provider) root.provider = this.#provider
    if (this.#label) root.label = this.#label
    const day = await this.loadDay(date)
    if (day) {
      root.currency = day.currency
      root.decimals = day.decimals
      root.unit = day.unit
      root.slots = day.price.map(p => (p === null || p === undefined ? null : p))
    } else {
      root.slots = []
    }
    return root
  }

  stop(): void {
    clearTimeout(this.#flushTimer)
    this.prices.stop()
  }
}

// ---------------------------------------------------------------------------------------

interface CurrentPrice {
  start: number
  end?: number
  price: number
}

export class CommodityPriceService {
  #currency = 0
  #decimals = 0
  #unit = 0
  #current: CurrentPrice | undefined
  #pending = new Map<string, (number | null)[]>()
  #flushTimer: NodeJS.Timeout | undefined
  #tickTimer: NodeJS.Timeout | undefined

  constructor(
    private storage: Storage,
    private source: () => { nodeId: number; endpointId: number } | undefined,
  ) {}

  start(): void {
    this.#tickTimer = setInterval(() => this.tick(), PRICE_TICK_MS)
  }

  stop(): void {
    clearInterval(this.#tickTimer)
    clearTimeout(this.#flushTimer)
  }

  reset(): void {
    this.#currency = this.#decimals = this.#unit = 0
    this.#current = undefined
  }

  private fromSource(nodeId: number, endpointId: number): boolean {
    const s = this.source()
    return s !== undefined && s.nodeId === nodeId && s.endpointId === endpointId
  }

  onPriceState(nodeId: number, endpointId: number, state: { currency?: unknown; tariffUnit?: unknown; currentPrice?: unknown }): void {
    if (!this.fromSource(nodeId, endpointId)) return
    if ('currency' in state) {
      const c = state.currency
      this.#currency = isObj(c) ? (num(c.currency) ?? 0) : 0
      this.#decimals = isObj(c) ? (num(c.decimalPoints) ?? 0) : 0
    }
    if ('tariffUnit' in state) this.#unit = num(state.tariffUnit) ?? 0
    if ('currentPrice' in state) this.applyPrice(state.currentPrice)
  }

  onPriceChangeEvent(nodeId: number, endpointId: number, payload: unknown): void {
    if (!this.fromSource(nodeId, endpointId)) return
    if (isObj(payload)) this.applyPrice(payload.currentPrice)
  }

  /** Make a CommodityPriceStruct current and record the slots it covers. */
  applyPrice(v: unknown): void {
    let p: CurrentPrice | undefined
    if (isObj(v) && num(v.price) !== undefined && num(v.periodStart) !== undefined) {
      const end = num(v.periodEnd)
      p = { start: toUnix(num(v.periodStart)!), price: num(v.price)! }
      if (end !== undefined) p.end = toUnix(end)
    }
    // A replayed event older than the price we hold records its slots but stays history.
    if (!this.#current || !p || p.start >= this.#current.start) this.#current = p
    if (p && this.stampPeriod(p)) {
      log.info('price', `Price ${p.price} from ${p.start}`)
      this.scheduleFlush()
    }
  }

  private stampSlot(t: number, price: number): void {
    const date = localDate(t)
    const slot = Math.trunc(localMinuteOfDay(t) / TARIFF_SLOT_MINUTES)
    if (slot < 0 || slot >= TARIFF_SLOTS) return
    let day = this.#pending.get(date)
    if (!day) {
      day = new Array<number | null>(TARIFF_SLOTS).fill(null)
      this.#pending.set(date, day)
    }
    day[slot] = price
  }

  /** Stamp every slot from the start up to the end or now (future slots are recorded as they arrive). */
  stampPeriod(p: CurrentPrice, now = nowUnix()): boolean {
    const start = Math.max(p.start, now - MAX_BACKFILL_S)
    const end = p.end !== undefined && p.end < now ? p.end : now
    if (start > now || (p.end !== undefined && p.end <= start)) return false
    let t = start
    do {
      this.stampSlot(t, p.price)
      const dt = new Date(t * 1000)
      t += (TARIFF_SLOT_MINUTES - (dt.getMinutes() % TARIFF_SLOT_MINUTES)) * 60 - dt.getSeconds()
    } while (t < end)
    return true
  }

  private tick(): void {
    const now = nowUnix()
    const c = this.#current
    if (c && c.start <= now && (c.end === undefined || now < c.end)) {
      this.stampSlot(now, c.price)
      this.scheduleFlush()
    }
  }

  private scheduleFlush(): void {
    clearTimeout(this.#flushTimer)
    this.#flushTimer = setTimeout(() => void this.flush(), FLUSH_DELAY_MS)
  }

  async flush(): Promise<void> {
    const pending = this.#pending
    this.#pending = new Map()
    for (const [date, slots] of pending) {
      const existing = await this.storage.tariffs.get('price', date)
      const price = existing ? [...existing.price] : new Array<number | null>(TARIFF_SLOTS).fill(null)
      slots.forEach((v, i) => {
        if (v !== null) price[i] = v
      })
      await this.storage.tariffs.put('price', date, {
        version: 1,
        currency: this.#currency,
        decimals: this.#decimals,
        unit: this.#unit,
        price,
      })
      log.info('price', `Recorded price for ${date}`)
    }
  }
}
