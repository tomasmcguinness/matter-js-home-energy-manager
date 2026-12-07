// Electricity tariff (port of tariff.cpp + commodity_price.cpp).
//
// The tariff source is whatever Matter endpoint is wired to the consumer unit's
// `tariff` handle. Its Commodity Tariff cluster (0x0700) describes the current
// and next day; each is resolved to 96 x 15-minute price slots and persisted as
// a "tariff" day. Prices observed on the Commodity Price cluster (CurrentPrice
// attribute + PriceChange event) are recorded per slot as "price" days and laid
// over the schedule by loadDay(): the recorded price is what was charged. A past
// slot already recorded is kept: a replayed event or late report only fills
// blanks. The provider's PriceForecast is held (and persisted) so prices survive
// the source being unreachable and a restart; it prices any slot still blank.
//
// matter.js hands us decoded cluster structs, so unlike the firmware there is no
// TLV decoding here — only the resolution logic.

import type { Storage, TariffDay } from '../storage/types.js'
import { TARIFF_SLOT_MINUTES, TARIFF_SLOTS } from '../storage/types.js'
import { addDays, isValidDate, localDate, localMinuteOfDay, nowUnix } from '../util/time.js'
import type { Topology } from './topology.js'
import { log } from '../util/log.js'
import { priceForecastAt, priceForecastMerge, type PricePeriod } from './priceForecast.js'

const FLUSH_DELAY_MS = 2000
const PRICE_TICK_MS = 5 * 60 * 1000
const MAX_BACKFILL_S = 2 * 24 * 3600
const MATTER_EPOCH_OFFSET_S = 946_684_800
const FORECAST_KEEP_S = 100 * 86400 // longer than costs can be rebuilt for
const FORECAST_MAX = 1024
const FORECAST_DOC = 'price-forecast'
const REPAIR_MAX_DAYS = 120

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

  /** Load the persisted price forecast. */
  async load(): Promise<void> {
    await this.prices.load()
  }

  get source() {
    return this.#source
  }

  /** Re-derive the tariff source from the graph. Returns true if it changed. */
  refreshSource(topology: Topology): boolean {
    const next = topology.tariffSource()
    const changed = next?.nodeId !== this.#source?.nodeId || next?.endpointId !== this.#source?.endpointId
    // An assigned source went away, so its forecast no longer applies.
    if (changed && this.#source) this.prices.dropForecast()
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

  /**
   * A day's prices: recorded ones, then the schedule, then the provider's
   * forecast for whatever is still blank. Null when nothing prices it.
   */
  async loadDay(date: string): Promise<TariffDay | null> {
    return (await this.loadDayFilled(date)).day
  }

  /** As loadDay(), with `filled` marking the slots priced from the forecast. */
  async loadDayFilled(date: string): Promise<{ day: TariffDay | null; filled: boolean[] }> {
    if (!isValidDate(date)) return { day: null, filled: new Array<boolean>(TARIFF_SLOTS).fill(false) }
    return this.prices.fillFromForecast(date, await this.loadKnown(date))
  }

  /** The schedule for a day with recorded Commodity Price slots laid over it. */
  private async loadKnown(date: string): Promise<TariffDay | null> {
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
    if (this.#source) {
      root.disconnected_min = this.prices.disconnectedMinutes()
      const until = this.prices.forecastUntil()
      if (until > 0 && Number.isFinite(until)) root.forecast_until = until
    }
    const { day, filled } = await this.loadDayFilled(date)
    if (day) {
      root.currency = day.currency
      root.decimals = day.decimals
      root.unit = day.unit
      root.slots = day.price.map(p => (p === null || p === undefined ? null : p))
      root.forecast_slots = filled.flatMap((f, i) => (f ? [i] : []))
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

interface ForecastHeader {
  currency: number
  decimals: number
  unit: number
}

/** The persisted forecast; an open-ended period's end is null. */
interface ForecastDoc extends ForecastHeader {
  periods: { start: number; end: number | null; price: number }[]
}

/** Start of the 15-minute slot containing t; UTC offsets are multiples of it. */
const slotStart = (t: number) => t - (t % (TARIFF_SLOT_MINUTES * 60))

/** Local date and slot containing t. */
function slotOf(t: number): { date: string; slot: number } {
  return { date: localDate(t), slot: Math.trunc(localMinuteOfDay(t) / TARIFF_SLOT_MINUTES) }
}

export class CommodityPriceService {
  #currency = 0
  #decimals = 0
  #unit = 0
  #current: CurrentPrice | undefined
  #pending = new Map<string, (number | null)[]>()
  #flushTimer: NodeJS.Timeout | undefined
  #tickTimer: NodeJS.Timeout | undefined
  #forecast: PricePeriod[] = []
  #forecastHdr: ForecastHeader | undefined
  #forecastDirty = false
  #lastConnected = Date.now() // boot until the source first connects
  /** Serialises read-modify-writes of the price days (flush and repair). */
  #fileLock: Promise<unknown> = Promise.resolve()
  /** Whether a Matter node currently has a live subscription. */
  isConnected: (nodeId: number) => boolean = () => false

  constructor(
    private storage: Storage,
    private source: () => { nodeId: number; endpointId: number } | undefined,
  ) {}

  private withFileLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#fileLock.then(fn, fn)
    this.#fileLock = run.catch(() => undefined)
    return run
  }

  async load(): Promise<void> {
    const doc = await this.storage.documents.get<ForecastDoc>(FORECAST_DOC)
    if (!doc || !Array.isArray(doc.periods)) return
    this.#forecastHdr = { currency: doc.currency ?? 0, decimals: doc.decimals ?? 0, unit: doc.unit ?? 0 }
    this.#forecast = doc.periods
      .slice(0, FORECAST_MAX)
      .map(p => ({ start: p.start, end: p.end === null ? Infinity : p.end, price: p.price }))
    log.info('price', `Loaded price forecast, ${this.#forecast.length} period(s)`)
  }

  private sourceConnected(): boolean {
    const s = this.source()
    if (!s || !this.isConnected(s.nodeId)) return false
    this.#lastConnected = Date.now()
    return true
  }

  /** Whole minutes the tariff source has been without a subscription, 0 while it has one. */
  disconnectedMinutes(): number {
    if (this.sourceConnected()) return 0
    return Math.floor((Date.now() - this.#lastConnected) / 60_000)
  }

  /** When the forecast held runs out (unix seconds, Infinity if open-ended), 0 with none. */
  forecastUntil(): number {
    return this.#forecast.length ? this.#forecast[this.#forecast.length - 1].end : 0
  }

  /** Replace the forecast from the slot in progress on. An empty one is ignored (a provider still starting up). */
  applyForecast(incoming: PricePeriod[], now = nowUnix()): void {
    if (!incoming.length) return
    const hdr = this.#forecastHdr
    if (this.#currency !== 0 && hdr && hdr.decimals !== this.#decimals) {
      for (const p of this.#forecast) {
        for (let d = hdr.decimals; d < this.#decimals; d++) p.price *= 10
        for (let d = this.#decimals; d < hdr.decimals; d++) p.price = Math.trunc(p.price / 10)
      }
      hdr.decimals = this.#decimals
    }
    this.#forecast = priceForecastMerge(this.#forecast, incoming, slotStart(now), now - FORECAST_KEEP_S, FORECAST_MAX)
    this.#forecastDirty = true
    this.scheduleFlush()
  }

  /** Forget the forecast from now on: the tariff source was changed or removed. */
  dropForecast(now = nowUnix()): void {
    this.#forecast = priceForecastMerge(this.#forecast, [], slotStart(now), now - FORECAST_KEEP_S, FORECAST_MAX)
    this.#forecastDirty = true
    this.scheduleFlush()
  }

  /** Fill the blank slots of `base` that the forecast covers; `filled` marks each. */
  fillFromForecast(date: string, base: TariffDay | null): { day: TariffDay | null; filled: boolean[] } {
    const filled = new Array<boolean>(TARIFF_SLOTS).fill(false)
    if (!isValidDate(date) || !this.#forecast.length) return { day: base, filled }
    const hdr = this.#forecastHdr ?? { currency: 0, decimals: 0, unit: 0 }
    let out: TariffDay | null = base ? { ...base, price: [...base.price] } : null
    const [y, m, d] = date.split('-').map(Number)
    for (let i = 0; i < TARIFF_SLOTS; i++) {
      if (base && base.price[i] !== null && base.price[i] !== undefined) continue
      const t = Math.floor(new Date(y, m - 1, d, 0, i * TARIFF_SLOT_MINUTES).getTime() / 1000)
      let v = priceForecastAt(this.#forecast, t)
      if (v === undefined) continue
      if (!out) {
        out = { version: 1, currency: hdr.currency, decimals: hdr.decimals, unit: hdr.unit, price: new Array<number | null>(TARIFF_SLOTS).fill(null) }
      }
      for (let k = hdr.decimals; k < out.decimals; k++) v *= 10
      for (let k = out.decimals; k < hdr.decimals; k++) v = Math.trunc(v / 10)
      out.price[i] = v
      filled[i] = true
    }
    return { day: out, filled }
  }

  private async writeForecastIfDirty(): Promise<void> {
    if (!this.#forecastDirty) return
    this.#forecastDirty = false
    // The reports carrying these arrive with the forecast, in any order.
    if (this.source() && this.#currency !== 0) this.#forecastHdr = { currency: this.#currency, decimals: this.#decimals, unit: this.#unit }
    const hdr = this.#forecastHdr ?? { currency: 0, decimals: 0, unit: 0 }
    const doc: ForecastDoc = { ...hdr, periods: this.#forecast.map(p => ({ start: p.start, end: Number.isFinite(p.end) ? p.end : null, price: p.price })) }
    await this.storage.documents.put(FORECAST_DOC, doc)
    log.info('price', `Saved price forecast, ${this.#forecast.length} period(s)`)
  }

  /**
   * Replace the recorded prices of every local day from `from` to `to`
   * (inclusive; `to` no later than today) with one day's schedule, for when the
   * provider sent the wrong price or none. Slots still to come today are left
   * alone. Null if the arguments are invalid; otherwise the days written.
   */
  repair(from: string, to: string, price: number[], currency: number, decimals: number, now = nowUnix()): Promise<number | null> {
    const today = localDate(now)
    if (price.length !== TARIFF_SLOTS || price.some(p => !Number.isFinite(p))) return Promise.resolve(null)
    if (!isValidDate(from) || !isValidDate(to) || from > to || to > today) return Promise.resolve(null)
    const days: string[] = []
    for (let d = from; d <= to; d = addDays(d, 1)) {
      days.push(d)
      if (days.length > REPAIR_MAX_DAYS + 1) return Promise.resolve(null)
    }
    const slotNow = slotOf(now).slot
    return this.withFileLock(async () => {
      let written = 0
      for (const date of days) {
        const existing = await this.storage.tariffs.get('price', date)
        const out = existing ? [...existing.price] : new Array<number | null>(TARIFF_SLOTS).fill(null)
        const end = date === today ? slotNow + 1 : TARIFF_SLOTS
        for (let i = 0; i < end; i++) out[i] = price[i]
        await this.storage.tariffs.put('price', date, { version: 1, currency, decimals, unit: existing?.unit ?? 0, price: out })
        written++
      }
      log.warn('price', `Recorded prices replaced from ${from} to ${to}`)
      return written
    })
  }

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

  onPriceState(
    nodeId: number,
    endpointId: number,
    state: { currency?: unknown; tariffUnit?: unknown; currentPrice?: unknown; priceForecast?: unknown },
  ): void {
    if (!this.fromSource(nodeId, endpointId)) return
    if ('currency' in state) {
      const c = state.currency
      this.#currency = isObj(c) ? (num(c.currency) ?? 0) : 0
      this.#decimals = isObj(c) ? (num(c.decimalPoints) ?? 0) : 0
    }
    if ('tariffUnit' in state) this.#unit = num(state.tariffUnit) ?? 0
    if ('currentPrice' in state) this.applyPrice(state.currentPrice)
    if ('priceForecast' in state && Array.isArray(state.priceForecast)) {
      const periods: PricePeriod[] = []
      for (const s of state.priceForecast) {
        if (!isObj(s)) continue
        const price = num(s.price)
        const start = num(s.periodStart)
        if (price === undefined || start === undefined) continue
        const end = num(s.periodEnd)
        periods.push({ start: toUnix(start), end: end === undefined ? Infinity : toUnix(end), price })
      }
      this.applyForecast(periods)
    }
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
    // An open-ended price is only known to still hold while the source can
    // report a change; a slot recorded on a guess would not be corrected later.
    // One with an end holds until then regardless.
    const subscribed = this.sourceConnected()
    const now = nowUnix()
    const c = this.#current
    if (c && (c.end !== undefined || subscribed) && c.start <= now && (c.end === undefined || now < c.end)) {
      this.stampSlot(now, c.price)
      this.scheduleFlush()
    }
  }

  private scheduleFlush(): void {
    clearTimeout(this.#flushTimer)
    this.#flushTimer = setTimeout(() => void this.flush(), FLUSH_DELAY_MS)
  }

  /**
   * Merge the pending slots into the day records. A slot that is over and
   * already has a price keeps it: a report backdated to the start of its period,
   * or a replayed event, must not rewrite history. The slot in progress can
   * still change (allowing for the debounce delay across a boundary).
   */
  async flush(now = nowUnix()): Promise<void> {
    const pending = this.#pending
    this.#pending = new Map()
    await this.writeForecastIfDirty().catch(e => log.warn('price', `Cannot save the price forecast: ${(e as Error).message}`))
    const atNow = slotOf(now)
    const before = slotOf(now - 5)
    await this.withFileLock(async () => {
    for (const [date, slots] of pending) {
      const existing = await this.storage.tariffs.get('price', date)
      const price = existing ? [...existing.price] : new Array<number | null>(TARIFF_SLOTS).fill(null)
      slots.forEach((v, i) => {
        if (v === null) return
        const inProgress = (i === atNow.slot && date === atNow.date) || (i === before.slot && date === before.date)
        if (price[i] === null || price[i] === undefined || inProgress) price[i] = v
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
    })
  }
}
