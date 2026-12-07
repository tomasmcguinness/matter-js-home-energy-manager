// /ws: once a second, every client receives the full value cache as
// {"type":"attribute_batch","data":[{nodeId,endpointId,clusterId,attributeId,value}]}
// (same frame as the firmware). A value that has been dropped (null report, or
// the subscription ended) carries value null, so pages stop showing it as live.
// Commissioning success is pushed as {"type":"device_commissioned","data":{vendorName,productName}}
// and OpenADR VEN status changes as {"type":"openadr_status","data":{...}}.

import type { FastifyInstance } from 'fastify'
import type { WebSocket } from 'ws'
import type { Hems } from '../hems.js'

const BROADCAST_MS = 1000

export function registerWebSocket(app: FastifyInstance, hems: Hems): void {
  const clients = new Set<WebSocket>()

  const send = (msg: unknown) => {
    const text = JSON.stringify(msg)
    for (const c of clients) if (c.readyState === c.OPEN) c.send(text)
  }
  hems.broadcast = send

  app.get('/ws', { websocket: true }, socket => {
    clients.add(socket)
    socket.on('close', () => clients.delete(socket))
    socket.on('error', () => clients.delete(socket))
    // Client messages are ignored, as on the firmware.
  })

  const timer = setInterval(() => {
    if (clients.size === 0) return
    const data = hems.values.snapshot().map(v => ({
      nodeId: v.nodeId,
      endpointId: v.endpointId,
      clusterId: v.clusterId,
      attributeId: v.attributeId,
      value: v.valid ? v.value : null,
    }))
    if (data.length) send({ type: 'attribute_batch', data })
  }, BROADCAST_MS)
  app.addHook('onClose', async () => clearInterval(timer))
}
