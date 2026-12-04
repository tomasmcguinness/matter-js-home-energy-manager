// Logged data: /api/data/*, /api/battery/source, /api/tariff.

import type { FastifyInstance } from 'fastify'
import type { Hems } from '../../hems.js'
import { sendError } from '../http.js'
import { dateOrToday, q } from '../params.js'

export function registerDataRoutes(app: FastifyInstance, hems: Hems): void {
  app.get('/api/data/grid', async req => hems.powerLogger.gridDayJson(dateOrToday(req)))

  app.get('/api/data/node', async (req, reply) => {
    const id = q(req).id
    if (!id) return sendError(reply, 400, 'Missing id')
    return hems.powerLogger.nodeDayJson(id, dateOrToday(req))
  })

  app.get('/api/data/daily-energy', async req => {
    let days = Number.parseInt(q(req).days ?? '30', 10)
    if (!Number.isFinite(days)) days = 30
    days = Math.min(Math.max(days, 1), 60)
    return hems.energy.dailyEnergyJson(days)
  })

  app.get('/api/battery/source', async () => hems.energy.batterySourceJson())

  app.get('/api/tariff', async req => hems.tariff.dayJson(dateOrToday(req)))
}
