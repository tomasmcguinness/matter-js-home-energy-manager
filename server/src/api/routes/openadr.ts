// OpenADR 3.1 VEN: /api/openadr/*.

import type { FastifyInstance } from 'fastify'
import type { Hems } from '../../hems.js'
import { sendError } from '../http.js'

export function registerOpenAdrRoutes(app: FastifyInstance, hems: Hems): void {
  app.get('/api/openadr/config', async () => hems.openAdr.configJson())

  /** Same keys as GET plus client_secret; absent keys (and an empty secret) keep their value. */
  app.put('/api/openadr/config', async (req, reply) => {
    if (!(await hems.openAdr.configUpdate(req.body))) return sendError(reply, 400, 'Invalid config')
    return hems.openAdr.configJson()
  })

  app.get('/api/openadr/status', async () => hems.openAdr.statusJson())

  app.post('/api/openadr/send-now', async (_req, reply) => {
    hems.openAdr.sendNowCmd()
    return reply.code(202).send({})
  })

  app.post('/api/openadr/reset', async (_req, reply) => {
    hems.openAdr.resetCmd()
    return reply.code(202).send({})
  })
}
