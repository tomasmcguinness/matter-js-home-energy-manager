// HTTP server: REST API (same routes and JSON shapes as the firmware's
// web_server.c), WebSocket, MCP endpoint and the built React UI with SPA
// fallback.

import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify'
import fastifyStatic from '@fastify/static'
import fastifyWebsocket from '@fastify/websocket'
import { existsSync } from 'node:fs'
import type { Hems } from '../hems.js'
import { registerTopologyRoutes } from './routes/topology.js'
import { registerDeviceRoutes } from './routes/devices.js'
import { registerDataRoutes } from './routes/data.js'
import { registerForecastRoutes } from './routes/forecast.js'
import { registerTestRoutes } from './routes/test.js'
import { registerCompanionRoutes } from './routes/companion.js'
import { registerDebugRoutes } from './routes/debug.js'
import { registerOpenAdrRoutes } from './routes/openadr.js'
import { registerWebSocket } from './ws.js'
import { registerMcp } from './mcp.js'
import { log } from '../util/log.js'

/** Plain-text error, like esp_http_server's httpd_resp_send_err. */
export function sendError(reply: FastifyReply, status: number, message: string): FastifyReply {
  return reply.code(status).type('text/plain').send(message)
}

export async function buildServer(hems: Hems, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 1024 * 1024 })

  // Accept empty JSON bodies (several POST hooks carry none) and report bad JSON as 400.
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString()
    if (!text.trim()) return done(null, undefined)
    try {
      done(null, JSON.parse(text))
    } catch {
      const err = new Error('Bad JSON') as Error & { statusCode: number }
      err.statusCode = 400
      done(err, undefined)
    }
  })

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500
    if (status >= 500) log.error('http', err.message, err.stack)
    return sendError(reply, status, err.message || 'Internal error')
  })

  await app.register(fastifyWebsocket)
  registerWebSocket(app, hems)
  registerTopologyRoutes(app, hems)
  registerDeviceRoutes(app, hems)
  registerDataRoutes(app, hems)
  registerForecastRoutes(app, hems)
  registerTestRoutes(app, hems)
  registerCompanionRoutes(app, hems)
  registerDebugRoutes(app, hems)
  registerOpenAdrRoutes(app, hems)
  registerMcp(app, hems)

  const uiDir = hems.config.uiDir
  if (existsSync(uiDir)) {
    await app.register(fastifyStatic, { root: uiDir, wildcard: false })
    // SPA fallback: unknown GETs outside the API serve index.html.
    app.setNotFoundHandler((req, reply) => {
      const url = req.url.split('?')[0]
      if (req.method === 'GET' && !url.startsWith('/api/') && !url.startsWith('/debug/')) {
        return reply.sendFile('index.html')
      }
      return sendError(reply, 404, 'Not found')
    })
  } else {
    log.warn('http', `UI not built (${uiDir} missing) — run "npm run build -w ui"; serving the API only`)
    app.setNotFoundHandler((_req, reply) => sendError(reply, 404, 'Not found'))
  }
  return app
}
