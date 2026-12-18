// Per-stream power logging (port of node_power_logger.cpp's sampling/rollup
// half and power_logger.c).
//
// Every 15 s the active power of every metered topology node is pulled from the
// ValueCache (polling rather than logging on each report means a stalled or
// bursty subscription can't leave gaps); every minute the average is appended.
// The grid is persisted to the "grid" stream, everything else to "node:<id>";
// a battery's state of charge additionally goes to "soc:<id>".

import type { PowerRecord, Storage, StreamId } from '../storage/types.js'
import { GRID_STREAM, nodeStream, socStream } from '../storage/types.js'
import { dayStart, isSafeToken, isValidDate, localHour, localHourStart, nowUnix, today } from '../util/time.js'
import type { StreamInfo, Topology } from './topology.js'
import type { ValueCache } from './valueCache.js'
import { EPM_ACTIVE_POWER, EPM_CLUSTER, EVSE_CLUSTER, EVSE_SOC, PS_BAT_PERCENT, PS_CLUSTER } from './valueCache.js'
import { log } from '../util/log.js'

export const SAMPLE_MS = 15_000
export const FLUSH_MS = 60_000
/** Minutes in a local day (1380..1500 across DST changes), indexed from local midnight. */
export const MAX_DAY_MINUTES = 1500

interface Accumulator {
  info: StreamInfo
  sumMw: number
  count: number
  minute: number
  socHalfPct: number
}

export function streamIdFor(s: { graphId: string; isGrid: boolean }): StreamId {
  return s.isGrid ? GRID_STREAM : nodeStream(s.graphId)
}

/** Average minute records into hour records (only hours that have data). */
export function rollupToHourly(recs: PowerRecord[]): PowerRecord[] {
  const sum = new Array<number>(24).fill(0)
  const count = new Array<number>(24).fill(0)
  const ts = new Array<number>(24).fill(0)
  for (const r of recs) {
    const h = localHour(r.t)
    if (ts[h] === 0) ts[h] = localHourStart(r.t)
    sum[h] += r.mw
    count[h]++
  }
  const out: PowerRecord[] = []
  for (let h = 0; h < 24; h++) if (count[h] > 0) out.push({ t: ts[h], mw: Math.trunc(sum[h] / count[h]) })
  return out
}

/** Minute records into a per-minute-of-day array from local midnight; gaps hold `fill`. */
export function minutesArray(recs: PowerRecord[], start: number, fill: number): number[] {
  const out = new Array<number>(MAX_DAY_MINUTES).fill(fill)
  for (const r of recs) {
    const idx = Math.trunc((r.t - start) / 60)
    if (idx >= 0 && idx < MAX_DAY_MINUTES) out[idx] = r.mw
  }
  return out
}

export class PowerLogger {
  #acc: Accumulator[] = []
  #sampleTimer: NodeJS.Timeout | undefined
  #flushTimer: NodeJS.Timeout | undefined

  constructor(
    private storage: Storage,
    private topology: Topology,
    private values: ValueCache,
    /** Runs in each flush, after the minute's power is written (linked appliance state). */
    private onFlush: () => Promise<void> = async () => {},
  ) {}

  start(): void {
    this.refreshStreams()
    this.#sampleTimer = setInterval(() => this.sample(), SAMPLE_MS)
    this.#flushTimer = setInterval(() => void this.flush(), FLUSH_MS)
  }

  async stop(): Promise<void> {
    clearInterval(this.#sampleTimer)
    clearInterval(this.#flushTimer)
    await this.flush()
  }

  /** Streams currently tracked (rebuilt from the graph on every flush). */
  streams(): StreamInfo[] {
    return this.#acc.map(a => a.info)
  }

  refreshStreams(): void {
    const next = this.topology.streams()
    this.#acc = next.map(info => ({ info, sumMw: 0, count: 0, minute: 0, socHalfPct: -1 }))
  }

  sample(at = nowUnix()): void {
    const minuteStart = at - (at % 60)
    for (const a of this.#acc) {
      const p = this.values.get(a.info.nodeId, a.info.endpointId, EPM_CLUSTER, EPM_ACTIVE_POWER)
      if (p) {
        if (a.count === 0) a.minute = minuteStart
        a.sumMw += p.value
        a.count++
      }
      if (a.info.role === 'battery') {
        const soc = this.values.get(a.info.nodeId, a.info.endpointId, PS_CLUSTER, PS_BAT_PERCENT)
        if (soc && soc.value >= 0 && soc.value <= 200) a.socHalfPct = soc.value
      } else if (a.info.role === 'evse') {
        // The car's state of charge, whole percent, logged in the same half-percent units.
        const soc = this.values.get(a.info.nodeId, a.info.socEndpointId ?? a.info.endpointId, EVSE_CLUSTER, EVSE_SOC)
        if (soc && soc.value >= 0 && soc.value <= 100) a.socHalfPct = soc.value * 2
      }
    }
  }

  async flush(): Promise<void> {
    const pending: { info: StreamInfo; rec: PowerRecord; soc: number }[] = []
    for (const a of this.#acc) {
      if (a.count === 0) continue
      pending.push({ info: a.info, rec: { t: a.minute, mw: Math.trunc(a.sumMw / a.count) }, soc: a.socHalfPct })
      a.sumMw = 0
      a.count = 0
      a.minute = 0
      a.socHalfPct = -1
    }
    for (const p of pending) {
      try {
        await this.storage.series.appendMinutes(streamIdFor(p.info), [p.rec])
        if (p.soc >= 0) await this.storage.series.appendMinutes(socStream(p.info.graphId), [{ t: p.rec.t, mw: p.soc }])
      } catch (e) {
        log.warn('power', `Cannot write minute for ${p.info.graphId}: ${(e as Error).message}`)
      }
    }
    // Linked appliance devices log their state alongside the minute's power.
    await this.onFlush().catch(e => log.warn('power', `Appliance state log failed: ${(e as Error).message}`))
    // Pick up topology edits for the next minute.
    this.refreshStreams()
  }

  /** Roll up a day's minute files to hourly, for the grid and every node stream. */
  async rollupHourly(date: string): Promise<{ grid: boolean; nodes: number }> {
    const grid = await this.rollupStream(GRID_STREAM, date)
    const nodes = await this.storage.series.listStreams(date, 'node:')
    for (const s of nodes) await this.rollupStream(s, date)
    log.info('power', `Hourly rollup complete for ${date} (grid ${grid ? 'yes' : 'no'}, ${nodes.length} node(s))`)
    return { grid, nodes: nodes.length }
  }

  async rollupStream(stream: StreamId, date: string): Promise<boolean> {
    const recs = await this.storage.series.readMinutes(stream, date)
    if (!recs) return false
    await this.storage.series.writeHourly(stream, date, rollupToHourly(recs))
    return true
  }

  // ---- API readers ---------------------------------------------------------

  async gridDayJson(date: string) {
    const recs = isValidDate(date) ? ((await this.storage.series.readMinutes(GRID_STREAM, date)) ?? []) : []
    return { records: recs.map(r => ({ minute: r.t, power_w: r.mw / 1000 })) }
  }

  async nodeDayJson(graphId: string, date: string) {
    const recs =
      isSafeToken(graphId) && isValidDate(date) ? ((await this.storage.series.readMinutes(nodeStream(graphId), date)) ?? []) : []
    return { records: recs.map(r => ({ minute: r.t, power_w: r.mw / 1000 })) }
  }

  /** One stream's day as an array from midnight (null = no reading), minute or hourly averages. */
  async seriesJson(graphId: string, date: string, hourly: boolean) {
    if (!isSafeToken(graphId) || !isValidDate(date)) return null
    const role = this.streams().find(s => s.graphId === graphId)?.role
    const stream = role === 'grid' ? GRID_STREAM : nodeStream(graphId)
    const recs = await this.storage.series.readMinutes(stream, date)
    const NONE = Number.MIN_SAFE_INTEGER
    const mw = recs ? minutesArray(recs, dayStart(date), NONE) : []
    let last = -1
    mw.forEach((v, i) => {
      if (v !== NONE) last = i
    })
    const step = hourly ? 60 : 1
    const power: (number | null)[] = []
    for (let i = 0; i <= last; i += step) {
      let sum = 0
      let n = 0
      for (let j = i; j < i + step && j <= last; j++) {
        if (mw[j] !== NONE) {
          sum += mw[j]
          n++
        }
      }
      power.push(n === 0 ? null : Math.round(sum / n / 100) / 10)
    }
    const out: Record<string, unknown> = { node_id: graphId, date }
    if (role) out.role = role
    Object.assign(out, {
      resolution: hourly ? 'hourly' : 'minute',
      step_minutes: step,
      first_sample: '00:00 local',
      sign:
        'raw meter reading: + = power into the node (grid import, load consumption, battery charging); ' +
        '- = power out of it (grid export, inverter generating, battery discharging)',
      power_w: power,
    })
    return out
  }

  /** Per-stream freshness: last report age and today's minute-file completeness. */
  async streamHealthJson() {
    const date = today()
    const start = dayStart(date)
    const now = nowUnix()
    const elapsed = Math.min(Math.trunc((now - start) / 60), MAX_DAY_MINUTES)
    const streams = []
    for (const s of this.streams()) {
      const o: Record<string, unknown> = { id: s.graphId, role: s.role }
      const v = this.values.get(s.nodeId, s.endpointId, EPM_CLUSTER, EPM_ACTIVE_POWER)
      if (v) {
        o.last_report_age_s = now - v.lastUpdate
        o.last_power_w = v.value / 1000
      } else o.last_report_age_s = null
      const recs = await this.storage.series.readMinutes(streamIdFor(s), date)
      let records = 0
      let gap = 0
      let largest = 0
      if (recs) {
        const NONE = Number.MIN_SAFE_INTEGER
        const mw = minutesArray(recs, start, NONE)
        for (let i = 0; i < elapsed; i++) {
          if (mw[i] !== NONE) {
            records++
            gap = 0
          } else if (++gap > largest) largest = gap
        }
      } else largest = elapsed
      o.minutes_recorded_today = records
      o.largest_gap_minutes = largest
      streams.push(o)
    }
    return { date, minutes_elapsed_today: elapsed, streams }
  }
}
