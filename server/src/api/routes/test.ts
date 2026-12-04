// Manual pipeline hooks used by the UI's Test page: /api/test/*.

import type { FastifyInstance } from 'fastify'
import type { Hems } from '../../hems.js'
import { computeConsumptionForecast, trainSurplusModel } from '../../domain/forecasting.js'
import { trainAllApplianceProfiles } from '../../domain/appliances.js'
import { GRID_STREAM, type PowerRecord } from '../../storage/types.js'
import { dayStart, isValidDate } from '../../util/time.js'
import { sendError } from '../http.js'
import { q } from '../params.js'

/** Deterministic pseudo-random generator seeded from the date (same date -> same shape). */
function seeded(date: string): () => number {
  let s = 0
  for (const c of date) s = (Math.imul(s, 31) + c.charCodeAt(0)) >>> 0
  return () => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0
    return (s >>> 16) & 0x7fff
  }
}

/** A synthetic day of grid power: base load, morning/evening peaks, midday solar export. */
export function sampleGridDay(date: string): PowerRecord[] {
  const midnight = dayStart(date)
  const rand = seeded(date)
  const out: PowerRecord[] = []
  for (let m = 0; m < 1440; m++) {
    const hour = m / 60
    const base = 400
    const morning = hour >= 7 && hour < 9 ? 1800 * Math.sin((Math.PI * (hour - 7)) / 2) : 0
    const evening = hour >= 17 && hour < 21 ? 2500 * Math.sin((Math.PI * (hour - 17)) / 4) : 0
    const solar = hour >= 9 && hour < 17 ? 3000 * Math.sin((Math.PI * (hour - 9)) / 8) : 0
    const noise = (rand() % 301) - 150
    out.push({ t: midnight + m * 60, mw: Math.trunc((base + morning + evening - solar + noise) * 1000) })
  }
  return out
}

export function registerTestRoutes(app: FastifyInstance, hems: Hems): void {
  const { storage } = hems
  const requireDate = (d: string | undefined) => (d && isValidDate(d) ? d : undefined)

  app.post('/api/test/generate-sample-data', async (req, reply) => {
    const date = requireDate(q(req).date)
    if (!date) return sendError(reply, 400, 'Missing date')
    await storage.series.writeMinutes(GRID_STREAM, date, sampleGridDay(date))
    return {}
  })

  app.post('/api/test/rollup-hourly', async (req, reply) => {
    const date = requireDate(q(req).date)
    if (!date) return sendError(reply, 400, 'Missing date')
    const r = await hems.powerLogger.rollupHourly(date)
    if (!r.grid) return sendError(reply, 404, 'No minute data for date')
    return {}
  })

  app.post('/api/test/consumption-forecast/compute', async (req, reply) => {
    const date = requireDate(q(req).date)
    if (!date) return sendError(reply, 400, 'Missing date')
    const r = await computeConsumptionForecast(storage, date)
    if (!r.ok) return sendError(reply, 404, 'No prior same-weekday data')
    return {}
  })

  app.post('/api/test/run-daily-job', async (_req, reply) => {
    try {
      await hems.jobs.serial(() => hems.jobs.runDailyJob())
    } catch (e) {
      return sendError(reply, 500, `Daily job failed: ${(e as Error).message}`)
    }
    return {}
  })

  app.post('/api/test/surplus-model/train', async () => ({
    usable_days: await hems.jobs.serial(() => trainSurplusModel(storage)),
  }))

  app.post('/api/test/appliance-profiles/train', async () => {
    await hems.jobs.serial(() => trainAllApplianceProfiles(storage, hems.topology))
    return { trained: true }
  })
}
