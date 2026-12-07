// Scheduled jobs (ports of the timers in solar_forecast.c and node_power_logger.cpp):
//  - 02:00 local: retrain the appliance profiles; with solar wired, also fetch
//    today's solar forecast, retrain the surplus model, rebuild the consumption
//    fallback and today's surplus.
//  - catch-up at boot (and hourly): with solar wired, run the daily job if
//    today's surplus is missing.
//  - midnight: roll up yesterday to hourly, freeze its cost/split, build
//    tomorrow's consumption forecast.

import type { Hems } from '../hems.js'
import { addDays, clockIsSet, nextLocalHour, nowUnix, today } from '../util/time.js'
import { log } from '../util/log.js'
import {
  SURPLUS_TRAIN_WINDOW_DAYS,
  computeConsumptionForecast,
  computeSurplusForecast,
  trainSurplusModel,
} from './forecasting.js'
import { PROFILE_WINDOW_DAYS, trainAllApplianceProfiles } from './appliances.js'
import { fetchAndStoreSolar, type SolarForecastResult } from './solarForecast.js'

export const DAILY_JOB_HOUR = 2
const CATCHUP_CHECK_MS = 60 * 60 * 1000

/** Longest a single setTimeout may wait; longer delays are re-armed in steps. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1

function at(unixSec: number, fn: () => void): NodeJS.Timeout {
  const delay = Math.max(0, unixSec - nowUnix()) * 1000
  if (delay > MAX_TIMEOUT_MS) return setTimeout(() => at(unixSec, fn), MAX_TIMEOUT_MS)
  return setTimeout(fn, delay)
}

export class Jobs {
  #timers: NodeJS.Timeout[] = []
  #running: Promise<unknown> = Promise.resolve()

  constructor(private hems: Hems) {}

  start(): void {
    this.scheduleDaily()
    this.scheduleMidnight()
    void this.serial(() => this.catchUp())
    this.#timers.push(setInterval(() => void this.serial(() => this.catchUp()), CATCHUP_CHECK_MS))
  }

  stop(): void {
    for (const t of this.#timers) clearTimeout(t)
    this.#timers = []
  }

  /** Run jobs one at a time (they share files and the model). */
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#running.then(fn, fn)
    this.#running = next.catch(() => undefined)
    return next
  }

  private scheduleDaily(): void {
    const when = nextLocalHour(DAILY_JOB_HOUR)
    log.info('jobs', `Daily forecast job scheduled in ${when - nowUnix()} s`)
    this.#timers.push(
      at(when, () => {
        void this.serial(() => this.runDailyJob()).catch(e => log.warn('jobs', `Daily job failed: ${(e as Error).message}`))
        this.scheduleDaily()
      }),
    )
  }

  private scheduleMidnight(): void {
    const when = nextLocalHour(0)
    this.#timers.push(
      at(when, () => {
        void this.serial(() => this.runMidnight()).catch(e => log.warn('jobs', `Midnight job failed: ${(e as Error).message}`))
        this.scheduleMidnight()
      }),
    )
  }

  /**
   * Forecasting only means something once solar is wired: without it there is
   * no surplus to predict, and a home on plugs and clamps alone shouldn't call
   * the forecast provider every night.
   */
  private forecastingConfigured(): boolean {
    return this.hems.energy.hasRole('solar')
  }

  /** The nightly pipeline for today. Throws if the solar fetch fails (as the firmware returns early). */
  async runDailyJob(): Promise<void> {
    if (!clockIsSet()) throw new Error('Wall clock not set')
    const { storage, topology, solarProvider } = this.hems
    const target = today()
    // Independent of the forecast, so a failed fetch doesn't skip it.
    try {
      await trainAllApplianceProfiles(storage, topology, PROFILE_WINDOW_DAYS)
    } catch (e) {
      log.warn('jobs', `Appliance profile training failed: ${(e as Error).message}`)
    }
    if (!this.forecastingConfigured()) {
      log.info('jobs', 'No solar inverter wired — skipping the solar and surplus forecast')
      return
    }
    await fetchAndStoreSolar(storage, solarProvider, target)
    await trainSurplusModel(storage, SURPLUS_TRAIN_WINDOW_DAYS)
    const cf = await computeConsumptionForecast(storage, target)
    if (!cf.ok) log.warn('jobs', `Consumption forecast for ${target}: no prior data (fallback only)`)
    const sf = await computeSurplusForecast(storage, target)
    if (!sf.ok) log.warn('jobs', `Surplus forecast for ${target}: inputs missing`)
    else log.info('jobs', `Surplus forecast computed for ${target} [${sf.method}]`)
  }

  /** Run the daily job if today's surplus forecast (its final output) is missing. */
  async catchUp(): Promise<void> {
    if (!clockIsSet()) return
    // Without solar there is never a surplus forecast, so this would re-run the
    // job on every check. The 02:00 run still refreshes the appliance profiles.
    if (!this.forecastingConfigured()) return
    const target = today()
    if (await this.hems.storage.forecasts.read('surplus', target)) return
    log.info('jobs', `No surplus forecast for ${target} — running daily job now`)
    try {
      await this.runDailyJob()
    } catch (e) {
      log.warn('jobs', `Catch-up daily job failed: ${(e as Error).message}`)
    }
  }

  async runMidnight(): Promise<void> {
    const t = today()
    const yesterday = addDays(t, -1)
    await this.hems.powerLogger.rollupHourly(yesterday)
    await this.hems.energy.freezeDay(yesterday)
    await computeConsumptionForecast(this.hems.storage, addDays(t, 1))
  }

  /** Manual refresh: fetch tomorrow's forecast, refit, rebuild tomorrow's consumption + surplus. */
  async refreshTomorrow(): Promise<SolarForecastResult> {
    const { storage, solarProvider } = this.hems
    const tomorrow = addDays(today(), 1)
    const result = await fetchAndStoreSolar(storage, solarProvider, tomorrow)
    await trainSurplusModel(storage, SURPLUS_TRAIN_WINDOW_DAYS)
    await computeConsumptionForecast(storage, tomorrow)
    await computeSurplusForecast(storage, tomorrow)
    return result
  }
}
