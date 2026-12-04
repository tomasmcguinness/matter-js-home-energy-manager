// Consumption baseline, surplus regression and surplus forecast — straight
// ports of consumption_forecast.c, surplus_model.c and surplus_forecast.c with
// the same constants and the same edge-case behaviour.

import type { PowerRecord, Storage, SurplusModel } from '../storage/types.js'
import { GRID_STREAM } from '../storage/types.js'
import { addDays, dayOfWeek, hourStartOn, localHour, nowUnix, today } from '../util/time.js'

const HOURS = 24
const DOWS = 7

export const LOOKBACK_WEEKS = 4
const RECENT_SCAN_DAYS = 14
const RECENT_MAX_DAYS = 7

/** Days of history before the model fits a solar slope (else the fallback is used). */
export const SURPLUS_MODEL_MIN_DAYS = 4
/** Days of history at which the model is labelled "mature" (UI only). */
export const SURPLUS_MODEL_MATURE_DAYS = 14
/** ~(10 W)^2 in mW^2: below this the forecast is treated as constant. */
const VAR_EPS_MW2 = 1e8

export const SURPLUS_TRAIN_WINDOW_DAYS = 56

/** Hourly records into per-local-hour arrays; `present[h]` marks hours seen. */
function byHour(recs: PowerRecord[]): { mw: number[]; ts: number[]; present: boolean[] } {
  const mw = new Array<number>(HOURS).fill(0)
  const ts = new Array<number>(HOURS).fill(0)
  const present = new Array<boolean>(HOURS).fill(false)
  for (const r of recs) {
    const h = localHour(r.t)
    if (h < 0 || h >= HOURS) continue
    mw[h] = r.mw
    ts[h] = r.t
    present[h] = true
  }
  return { mw, ts, present }
}

// ---- Consumption baseline ----------------------------------------------------

export type ComputeResult = { ok: true; method: string; daysUsed: number } | { ok: false; reason: 'not_found' }

/**
 * Same weekday averaged over the last 4 weeks of grid-hourly history; when none
 * exists, the most recent (up to 7) days with data in a 14-day window.
 */
export async function computeConsumptionForecast(storage: Storage, targetDate: string): Promise<ComputeResult> {
  const sum = new Array<number>(HOURS).fill(0)
  const count = new Array<number>(HOURS).fill(0)
  let daysUsed = 0
  let method = 'same-weekday'

  const accumulate = async (date: string): Promise<boolean> => {
    const recs = await storage.series.readHourly(GRID_STREAM, date)
    if (!recs) return false
    for (const r of recs) {
      const h = localHour(r.t)
      sum[h] += r.mw
      count[h]++
    }
    return true
  }

  for (let w = 1; w <= LOOKBACK_WEEKS; w++) {
    if (await accumulate(addDays(targetDate, -7 * w))) daysUsed++
  }
  if (daysUsed === 0) {
    for (let d = 1; d <= RECENT_SCAN_DAYS && daysUsed < RECENT_MAX_DAYS; d++) {
      if (await accumulate(addDays(targetDate, -d))) daysUsed++
    }
    method = 'recent-days fallback'
  }
  if (daysUsed === 0) return { ok: false, reason: 'not_found' }

  const out: PowerRecord[] = []
  for (let h = 0; h < HOURS; h++) {
    out.push({ t: hourStartOn(targetDate, h), mw: count[h] > 0 ? Math.trunc(sum[h] / count[h]) : 0 })
  }
  await storage.forecasts.write('consumption', targetDate, out)
  return { ok: true, method, daysUsed }
}

// ---- Surplus regression ----------------------------------------------------------

/**
 * Fit surplus[h] = a[h]·solar_forecast[h] + b[h][dow] from up to `windowDays` of
 * history ending yesterday. Label = −grid (export). Returns usable day count.
 */
export async function trainSurplusModel(storage: Storage, windowDays = SURPLUS_TRAIN_WINDOW_DAYS): Promise<number> {
  const sx = new Array<number>(HOURS).fill(0)
  const sy = new Array<number>(HOURS).fill(0)
  const sxx = new Array<number>(HOURS).fill(0)
  const sxy = new Array<number>(HOURS).fill(0)
  const n = new Array<number>(HOURS).fill(0)
  const bsx = Array.from({ length: HOURS }, () => new Array<number>(DOWS).fill(0))
  const bsy = Array.from({ length: HOURS }, () => new Array<number>(DOWS).fill(0))
  const bcnt = Array.from({ length: HOURS }, () => new Array<number>(DOWS).fill(0))

  let usableDays = 0
  const now = nowUnix()
  const base = today()

  for (let d = 1; d <= windowDays; d++) {
    const date = addDays(base, -d)
    const dow = dayOfWeek(date)
    // A day teaches the forecast->surplus relationship only with BOTH the issued
    // forecast and the grid actuals; otherwise skip it entirely.
    const grid = await storage.series.readHourly(GRID_STREAM, date)
    if (!grid) continue
    const solar = await storage.forecasts.read('solar', date)
    if (!solar) continue
    const g = byHour(grid)
    const s = byHour(solar) // a missing hour in a present forecast = no generation (x = 0)

    let contributed = false
    for (let h = 0; h < HOURS; h++) {
      if (!g.present[h]) continue
      const x = s.mw[h]
      const y = -g.mw[h]
      sx[h] += x
      sy[h] += y
      sxx[h] += x * x
      sxy[h] += x * y
      n[h]++
      bsx[h][dow] += x
      bsy[h][dow] += y
      bcnt[h][dow]++
      contributed = true
    }
    if (contributed) usableDays++
  }

  const model: SurplusModel = {
    version: 1,
    usableDays,
    trainedUnix: now,
    a: new Array<number>(HOURS).fill(0),
    b: Array.from({ length: HOURS }, () => new Array<number>(DOWS).fill(0)),
    n: Array.from({ length: HOURS }, () => new Array<number>(DOWS).fill(0)),
  }
  for (let h = 0; h < HOURS; h++) {
    let slope = 0
    if (n[h] >= SURPLUS_MODEL_MIN_DAYS) {
      const meanX = sx[h] / n[h]
      const varX = sxx[h] / n[h] - meanX * meanX
      if (varX > VAR_EPS_MW2) {
        const denom = n[h] * sxx[h] - sx[h] * sx[h]
        slope = (n[h] * sxy[h] - sx[h] * sy[h]) / denom
      }
    }
    model.a[h] = Math.fround(slope)
    const c = n[h] > 0 ? (sy[h] - slope * sx[h]) / n[h] : 0
    for (let dow = 0; dow < DOWS; dow++) {
      model.b[h][dow] = Math.fround(bcnt[h][dow] > 0 ? (bsy[h][dow] - slope * bsx[h][dow]) / bcnt[h][dow] : c)
      model.n[h][dow] = bcnt[h][dow]
    }
  }
  await storage.models.putSurplusModel(model)
  return usableDays
}

export async function surplusModelStatus(storage: Storage): Promise<{ exists: boolean; usableDays: number; mature: boolean }> {
  const m = await storage.models.getSurplusModel()
  if (!m) return { exists: false, usableDays: 0, mature: false }
  return { exists: true, usableDays: m.usableDays, mature: m.usableDays >= SURPLUS_MODEL_MATURE_DAYS }
}

/** Model prediction for `date`, or null when the model is absent/immature or the solar forecast is missing. */
export async function predictSurplus(storage: Storage, date: string): Promise<PowerRecord[] | null> {
  const m = await storage.models.getSurplusModel()
  if (!m || m.usableDays < SURPLUS_MODEL_MIN_DAYS) return null
  const solar = await storage.forecasts.read('solar', date)
  if (!solar) return null
  const s = byHour(solar)
  const dow = dayOfWeek(date)
  const out: PowerRecord[] = []
  for (let h = 0; h < HOURS; h++) {
    const pred = m.a[h] * s.mw[h] + m.b[h][dow]
    out.push({ t: s.present[h] ? s.ts[h] : hourStartOn(date, h), mw: Math.round(pred) })
  }
  return out
}

export async function surplusModelJson(storage: Storage) {
  const m = await storage.models.getSurplusModel()
  if (!m) return { trained: false }
  return {
    trained: true,
    trained_unix: m.trainedUnix,
    usable_days: m.usableDays,
    hours: m.a.map((slope, hour) => ({
      hour,
      slope,
      intercept: m.b[hour].map((value, dow) => ({ dow, value, n: m.n[hour][dow] })),
    })),
  }
}

// ---- Surplus forecast ---------------------------------------------------------------

/** Cold-start fallback: surplus = solar forecast − consumption forecast. */
async function surplusFromSubtraction(storage: Storage, date: string): Promise<PowerRecord[] | null> {
  const solar = await storage.forecasts.read('solar', date)
  if (!solar) return null
  const con = await storage.forecasts.read('consumption', date)
  if (!con) return null
  const s = byHour(solar)
  const c = byHour(con)
  const out: PowerRecord[] = []
  for (let h = 0; h < HOURS; h++) {
    out.push({ t: s.ts[h] || hourStartOn(date, h), mw: s.mw[h] - c.mw[h] })
  }
  return out
}

/** Write surplus-<date> from the regression, else from the subtraction fallback. */
export async function computeSurplusForecast(storage: Storage, date: string): Promise<ComputeResult> {
  let method = 'regression'
  let out = await predictSurplus(storage, date)
  if (!out) {
    method = 'fallback (solar - consumption)'
    out = await surplusFromSubtraction(storage, date)
    if (!out) return { ok: false, reason: 'not_found' }
  }
  await storage.forecasts.write('surplus', date, out)
  return { ok: true, method, daysUsed: 0 }
}

export async function surplusForecastJson(storage: Storage, date: string) {
  const status = await surplusModelStatus(storage)
  const recs = (await storage.forecasts.read('surplus', date)) ?? []
  return {
    date,
    usable_days: status.usableDays,
    mature_days: SURPLUS_MODEL_MATURE_DAYS,
    learning: !status.mature,
    slots: recs.map(r => ({ hour_ts: r.t, surplus_w: r.mw / 1000 })),
  }
}

export async function hourlyForecastJson(storage: Storage, kind: 'solar' | 'consumption', date: string) {
  const recs = (await storage.forecasts.read(kind, date)) ?? []
  return { date, slots: recs.map(r => ({ hour_ts: r.t, power_w: r.mw / 1000 })) }
}
