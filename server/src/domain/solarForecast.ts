// Solar PV forecast (port of solar_forecast.c) behind a thin provider
// abstraction, so forecast.solar can be swapped for Open-Meteo, Solcast, etc.

import type { PowerRecord, Storage } from '../storage/types.js'
import { hourStartOn } from '../util/time.js'

export interface SolarSite {
  latitude: number
  longitude: number
  /** Panel tilt in degrees (0 = flat, 90 = vertical). */
  declination: number
  /** 0 = south, -90 = east, 90 = west (forecast.solar convention). */
  azimuth: number
  /** Installed peak power, kWp. */
  kwp: number
}

/** One sub-hourly estimate for the target date: local "HH:MM" + watts. */
export interface SolarEstimate {
  time: string
  watts: number
}

export interface SolarForecastResult {
  date: string
  estimates: SolarEstimate[]
  total_wh: number
}

export interface SolarForecastProvider {
  readonly name: string
  fetch(date: string): Promise<SolarForecastResult>
}

/** https://forecast.solar — free public API, no key. Keys of result.watts are local "YYYY-MM-DD HH:MM:SS". */
export class ForecastSolarProvider implements SolarForecastProvider {
  readonly name = 'forecast.solar'
  constructor(
    private site: SolarSite,
    private timeoutMs = 15_000,
  ) {}

  async fetch(date: string): Promise<SolarForecastResult> {
    const s = this.site
    const url = `https://api.forecast.solar/estimate/${s.latitude}/${s.longitude}/${s.declination}/${s.azimuth}/${s.kwp}`
    const res = await fetch(url, { signal: AbortSignal.timeout(this.timeoutMs) })
    if (res.status !== 200) throw new Error(`forecast.solar request failed: HTTP ${res.status}`)
    const raw = (await res.json()) as { result?: { watts?: Record<string, number>; watt_hours_day?: Record<string, number> } }
    const estimates: SolarEstimate[] = []
    for (const [key, watts] of Object.entries(raw.result?.watts ?? {})) {
      if (key.length < 16 || !key.startsWith(date)) continue
      estimates.push({ time: key.slice(11, 16), watts })
    }
    const total = raw.result?.watt_hours_day?.[date]
    return { date, estimates, total_wh: typeof total === 'number' ? Math.trunc(total) : 0 }
  }
}

/** Average the estimates per local hour into 24 hourly records (0 for hours without one). */
export function hourlySolar(date: string, estimates: SolarEstimate[]): PowerRecord[] {
  const sum = new Array<number>(24).fill(0)
  const count = new Array<number>(24).fill(0)
  for (const e of estimates) {
    const h = Number.parseInt(e.time.split(':')[0], 10)
    if (!(h >= 0 && h <= 23) || typeof e.watts !== 'number') continue
    sum[h] += Math.trunc(e.watts * 1000)
    count[h]++
  }
  return sum.map((s, h) => ({ t: hourStartOn(date, h), mw: count[h] ? Math.trunc(s / count[h]) : 0 }))
}

/** Fetch the forecast for `date` and store its hourly form. */
export async function fetchAndStoreSolar(storage: Storage, provider: SolarForecastProvider, date: string): Promise<SolarForecastResult> {
  const result = await provider.fetch(date)
  await storage.forecasts.write('solar', date, hourlySolar(date, result.estimates))
  return result
}
