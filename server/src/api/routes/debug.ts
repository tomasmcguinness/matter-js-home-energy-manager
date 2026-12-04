// Stored-data browser (replaces the firmware's /debug/files over LittleFS/SD).
// The ESP-only network diagnostics (/debug/mdns, /debug/ping6, /debug/routes6)
// have no equivalent here — use the host's own tools.

import type { FastifyInstance } from 'fastify'
import type { Hems } from '../../hems.js'
import { sendError } from '../http.js'
import { q } from '../params.js'

export function registerDebugRoutes(app: FastifyInstance, hems: Hems): void {
  app.get('/debug/files', async req => {
    const { prefix, date } = q(req)
    return { base: hems.storage.describe(), files: await hems.storage.list({ prefix, date }) }
  })

  app.get<{ Params: { '*': string } }>('/debug/files/*', async (req, reply) => {
    const name = req.params['*']
    if (!name) return sendError(reply, 400, 'Invalid filename')
    const text = await hems.storage.readItem(name)
    if (text === null) return sendError(reply, 404, 'Not found')
    return reply.type('text/plain').send(text)
  })
}
