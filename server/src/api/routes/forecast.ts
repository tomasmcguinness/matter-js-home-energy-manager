// Forecasts, profiles and schedule: /api/forecast/*, /api/appliance/*, /api/schedule.

import type { FastifyInstance } from 'fastify'
import type { Hems } from '../../hems.js'
import { hourlyForecastJson, surplusForecastJson, surplusModelJson } from '../../domain/forecasting.js'
import { allApplianceProfilesJson, applianceProfileJson, scheduleJson } from '../../domain/appliances.js'
import { sendError } from '../http.js'
import { dateOrToday, dateOrTomorrow, q } from '../params.js'
import { isValidDate } from '../../util/time.js'

export function registerForecastRoutes(app: FastifyInstance, hems: Hems): void {
  const { storage, topology } = hems
  const safe = (d: string) => (isValidDate(d) ? d : undefined)

  app.get('/api/forecast/solar', async (req, reply) => {
    const d = safe(dateOrToday(req))
    return d ? hourlyForecastJson(storage, 'solar', d) : sendError(reply, 400, 'Invalid date')
  })

  app.get('/api/forecast/consumption', async (req, reply) => {
    const d = safe(dateOrTomorrow(req))
    return d ? hourlyForecastJson(storage, 'consumption', d) : sendError(reply, 400, 'Invalid date')
  })

  app.get('/api/forecast/surplus', async (req, reply) => {
    const d = safe(dateOrTomorrow(req))
    return d ? surplusForecastJson(storage, d) : sendError(reply, 400, 'Invalid date')
  })

  app.get('/api/forecast/surplus/model', async () => surplusModelJson(storage))

  /** Fetch tomorrow's solar forecast now, refit the model, rebuild tomorrow's consumption + surplus. */
  app.post('/api/forecast/solar/fetch', async (_req, reply) => {
    try {
      return await hems.jobs.serial(() => hems.jobs.refreshTomorrow())
    } catch (e) {
      return sendError(reply, 500, `Forecast fetch failed: ${(e as Error).message}`)
    }
  })

  app.get('/api/appliance/profile', async (req, reply) => {
    const id = q(req).id
    if (!id) return sendError(reply, 400, 'Missing id')
    return applianceProfileJson(storage, id)
  })

  app.get('/api/appliance/profiles', async () => allApplianceProfilesJson(storage, topology))

  app.get('/api/schedule', async req => scheduleJson(storage, topology, dateOrTomorrow(req)))
}
