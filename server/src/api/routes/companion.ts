// REST contract for the MCC iOS companion app (port of companion_api.c),
// namespaced under /api/companion because /api/nodes is the topology graph.
// Error bodies are shown to the user by the app, so they read as sentences.

import type { FastifyInstance } from 'fastify'
import os from 'node:os'
import type { Hems } from '../../hems.js'
import { CommissionError } from '../../matter/controller.js'
import { sendError } from '../http.js'
import { body, parseNodeId } from '../params.js'
import { removeDevice } from './devices.js'

function primaryIPv4(): string | null {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) if (a.family === 'IPv4' && !a.internal) return a.address
  }
  return null
}

export function registerCompanionRoutes(app: FastifyInstance, hems: Hems): void {
  app.get('/api/companion/info', async () => {
    const ip = primaryIPv4()
    const port = hems.config.httpPort
    return {
      v: 1,
      name: hems.config.name,
      ip,
      url: ip ? `http://${ip}${port === 80 ? '' : `:${port}`}` : null,
    }
  })

  app.get('/api/companion/nodes', async () => hems.devices.toCompanionJson())

  app.post('/api/companion/nodes', async (req, reply) => {
    const b = body(req)
    if (typeof b.setupCode !== 'string' || !b.setupCode) return sendError(reply, 400, 'A setupCode is required')
    if (!hems.matter.started) return sendError(reply, 503, 'The Matter controller is not running')
    try {
      return { nodeId: await hems.matter.commission(b.setupCode) }
    } catch (e) {
      if (e instanceof CommissionError && e.kind === 'invalid_code') return sendError(reply, 400, 'That setup code could not be read')
      if (e instanceof CommissionError && e.kind === 'timeout')
        return sendError(reply, 504, 'The device could not be found on the network. Check it is powered and in pairing mode.')
      return sendError(reply, 502, `The device could not be added: ${(e as Error).message}`)
    }
  })

  app.put<{ Params: { id: string } }>('/api/companion/nodes/:id/update', async (req, reply) => {
    const nodeId = parseNodeId(req.params.id)
    if (nodeId === undefined) return sendError(reply, 400, 'The node id in the URL is not a number')
    const b = body(req)
    if (typeof b.name !== 'string') return sendError(reply, 400, 'A name is required')
    if (!(await hems.devices.setName(nodeId, b.name))) return sendError(reply, 404, 'No device with that node id')
    return {}
  })

  app.delete<{ Params: { id: string } }>('/api/companion/nodes/:id', async (req, reply) => {
    const nodeId = parseNodeId(req.params.id)
    if (nodeId === undefined) return sendError(reply, 400, 'The node id in the URL is not a number')
    try {
      await removeDevice(hems, nodeId)
    } catch {
      return sendError(reply, 500, 'The device could not be removed')
    }
    return {}
  })
}
