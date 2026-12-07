// Logged data: /api/data/*, /api/battery/source, /api/cost/*, /api/tariff*, /api/diagnostics.

import type { FastifyInstance } from 'fastify'
import type { Hems } from '../../hems.js'
import { TARIFF_SLOT_MINUTES, TARIFF_SLOTS } from '../../storage/types.js'
import { isValidDate } from '../../util/time.js'
import { sendError } from '../http.js'
import { body, dateOrToday, q } from '../params.js'

/**
 * A tariff provider's day schedule ({start:"HH:MM", price} in minor units per
 * kWh, starts increasing from 00:00 on 15-minute boundaries) as 96 slot prices
 * in major units x 10^5. Null if malformed.
 */
export function ratesToSlots(rates: unknown): number[] | null {
  if (!Array.isArray(rates) || rates.length === 0) return null
  const price = new Array<number>(TARIFF_SLOTS)
  let slot = 0
  let current = 0
  let first = true
  for (const rate of rates) {
    if (typeof rate !== 'object' || rate === null) return null
    const { start, price: value } = rate as { start?: unknown; price?: unknown }
    if (typeof start !== 'string' || typeof value !== 'number' || !(value >= 0 && value < 1000)) return null
    const m = /^(\d+):(\d+)$/.exec(start)
    if (!m) return null
    const h = Number(m[1])
    const min = Number(m[2])
    if (h < 0 || h >= 24 || min < 0 || min >= 60 || min % TARIFF_SLOT_MINUTES !== 0) return null
    const at = (h * 60 + min) / TARIFF_SLOT_MINUTES
    if (first ? at !== 0 : at <= slot) return null
    for (let i = slot; i < at; i++) price[i] = current
    slot = at
    current = Math.round(value * 1000) // pence -> major unit x 10^5
    first = false
  }
  for (let i = slot; i < TARIFF_SLOTS; i++) price[i] = current
  return price
}

export function registerDataRoutes(app: FastifyInstance, hems: Hems): void {
  app.get('/api/data/grid', async req => hems.powerLogger.gridDayJson(dateOrToday(req)))

  app.get('/api/data/node', async (req, reply) => {
    const { id, days } = q(req)
    if (!id) return sendError(reply, 400, 'Missing id')
    // ?days=N switches to the hourly heatmap over the last N days.
    if (days) {
      const n = Math.min(Math.max(Number.parseInt(days, 10) || 1, 1), 60)
      const json = await hems.energy.heatmapJson(id, n)
      return json ?? sendError(reply, 400, 'Invalid id')
    }
    return hems.powerLogger.nodeDayJson(id, dateOrToday(req))
  })

  app.get('/api/data/daily-energy', async req => {
    let days = Number.parseInt(q(req).days ?? '30', 10)
    if (!Number.isFinite(days)) days = 30
    days = Math.min(Math.max(days, 1), 60)
    return hems.energy.dailyEnergyJson(days)
  })

  app.get('/api/battery/source', async () => hems.energy.batterySourceJson())

  app.get('/api/cost/now', async () => hems.energy.liveCostJson())

  app.get('/api/cost/slots', async () => hems.energy.costSlotsJson())

  app.get('/api/tariff', async req => hems.tariff.dayJson(dateOrToday(req)))

  /**
   * PUT {"from","to","currency","rates":[{"start":"HH:MM","price":6.6}]}: replace
   * the recorded prices of those days, for when the provider sent the wrong
   * price or none. Costs already worked out need recompute_days.
   */
  app.put('/api/tariff/recorded', async (req, reply) => {
    const b = body(req)
    const { from, to, currency } = b
    const price = ratesToSlots(b.rates)
    if (typeof from !== 'string' || typeof to !== 'string' || typeof currency !== 'number' || !(currency > 0 && currency < 1000) || !price) {
      return sendError(reply, 400, 'Bad from/to/currency/rates')
    }
    const days = await hems.tariff.prices.repair(from, to, price, Math.trunc(currency), 5)
    if (days === null) return sendError(reply, 400, 'Bad date range')
    return { days_written: days }
  })

  /** The HEM's process state and a day's subscription events. */
  app.get('/api/diagnostics', async (req, reply) => {
    const date = q(req).date
    if (date !== undefined && !isValidDate(date)) return reply.code(400).type('application/json').send('{"error":"bad date"}')
    return hems.subLog.diagnosticsJson(date)
  })
}
