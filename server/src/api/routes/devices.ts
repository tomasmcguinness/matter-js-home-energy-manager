// Device (Matter fabric) routes: /api/devices*, /controller/*, /api/factory-reset.

import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Hems } from '../../hems.js'
import { DT_ELECTRICAL_SENSOR, DT_SOLAR_POWER, ancestorOfType } from '../../domain/deviceRegistry.js'
import { CommissionError } from '../../matter/controller.js'
import { sendError } from '../http.js'
import { body, parseNodeId, q } from '../params.js'
import { log } from '../../util/log.js'

/** Remove a device: unpair from the fabric (or forget if unreachable), then from the registry. */
export async function removeDevice(hems: Hems, nodeId: number): Promise<void> {
  if (hems.matter.started) await hems.matter.remove(nodeId)
  await hems.devices.remove(nodeId)
}

export function commissionErrorReply(reply: FastifyReply, e: unknown): FastifyReply {
  if (e instanceof CommissionError) {
    switch (e.kind) {
      case 'invalid_code':
        return sendError(reply, 400, 'Invalid onboarding payload')
      case 'timeout':
        return sendError(reply, 504, e.message)
      case 'busy':
        return sendError(reply, 409, e.message)
      default:
        return sendError(reply, 502, e.message)
    }
  }
  return sendError(reply, 500, (e as Error).message ?? 'Commissioning failed')
}

export function registerDeviceRoutes(app: FastifyInstance, hems: Hems): void {
  const devices = hems.devices

  app.get('/api/devices', async () => devices.toJson())

  /** One entry per device: its electrical-sensor (or, preferred, solar-power) endpoint. */
  app.get('/api/devices/simple', async () => ({
    devices: devices.devices.map(d => {
      const sensor = d.endpoints.find(e => e.deviceTypes.includes(DT_ELECTRICAL_SENSOR))
      const solar = d.endpoints.find(e => e.deviceTypes.includes(DT_SOLAR_POWER))
      return {
        nodeId: d.nodeId,
        endpointId: solar?.endpointId ?? sensor?.endpointId ?? 0,
        label: 'device name',
        hasElectricalSensor: !!sensor,
        hasSolarPower: !!solar,
        hasDem: d.endpoints.some(e => e.hasDem),
      }
    }),
  }))

  /**
   * Endpoints matching any of the device types in ?deviceTypeId= (comma-separated,
   * decimal or 0x hex, up to 4) not yet claimed by a graph node; label inherited
   * from the nearest labelled ancestor. With role=device, the claims are
   * appliances' linked devices (settings.device) instead of meters, so one
   * endpoint can be an appliance's meter and its device. With ?within= (one
   * device type), only endpoints that are, or sit under, an endpoint of that
   * type: an EVSE's Electrical Sensor.
   */
  app.get('/api/devices/endpoints', async (req, reply) => {
    const raw = q(req).deviceTypeId
    const parseType = (t: string) =>
      /^0x[0-9a-f]+$/i.test(t) ? Number.parseInt(t, 16) : /^\d+$/.test(t) ? Number.parseInt(t, 10) : Number.NaN
    const filters: number[] = []
    for (const part of (raw ?? '').split(',')) {
      if (filters.length >= 4) break
      const n = parseType(part.trim())
      if (Number.isNaN(n)) break
      filters.push(n)
    }
    if (!filters.length) return sendError(reply, 400, 'Missing deviceTypeId')
    const withinRaw = q(req).within
    const within = withinRaw === undefined ? undefined : parseType(withinRaw.trim())
    if (within !== undefined && Number.isNaN(within)) return sendError(reply, 400, 'Invalid within')
    const used = hems.topology.usedEndpoints(q(req).role === 'device' ? 'device' : 'meter')
    const endpoints = []
    for (const d of devices.devices) {
      const deviceName = d.name || d.productName
      for (const ep of d.endpoints) {
        const matched = filters.find(f => ep.deviceTypes.includes(f))
        if (matched === undefined) continue
        if (used.some(u => u.nodeId === d.nodeId && u.endpointId === ep.endpointId)) continue
        if (within !== undefined && !ancestorOfType(d.endpoints, ep.endpointId, within)) continue
        let label = ep.label || undefined
        let parent = ep.parentEndpointId
        const seen = new Set<number>()
        while (!label && parent !== undefined && !seen.has(parent)) {
          seen.add(parent)
          const p = d.endpoints.find(e => e.endpointId === parent)
          if (!p) break
          if (p.label) label = p.label
          parent = p.parentEndpointId
        }
        endpoints.push({ nodeId: d.nodeId, endpointId: ep.endpointId, label: label ?? '', deviceName: deviceName ?? '', deviceType: matched })
      }
    }
    return { endpoints }
  })

  app.delete<{ Params: { nodeId: string } }>('/api/devices/:nodeId', async (req, reply) => {
    const nodeId = parseNodeId(req.params.nodeId)
    if (nodeId === undefined) return sendError(reply, 400, 'Invalid URI')
    await removeDevice(hems, nodeId)
    return {}
  })

  app.put<{ Params: { nodeId: string } }>('/api/devices/:nodeId/name', async (req, reply) => {
    const nodeId = parseNodeId(req.params.nodeId)
    if (nodeId === undefined) return sendError(reply, 400, 'Invalid URI')
    const b = body(req)
    if (typeof b.name !== 'string') return sendError(reply, 400, 'Missing name')
    if (!(await devices.setName(nodeId, b.name))) return sendError(reply, 404, 'Device not found')
    return {}
  })

  app.put<{ Params: { nodeId: string; ep: string } }>('/api/devices/:nodeId/endpoints/:ep', async (req, reply) => {
    const nodeId = parseNodeId(req.params.nodeId)
    const ep = parseNodeId(req.params.ep)
    if (nodeId === undefined || ep === undefined) return sendError(reply, 400, 'Invalid URI')
    const b = body(req)
    if (typeof b.included !== 'boolean') return sendError(reply, 400, 'Missing included')
    if (!(await devices.setEndpointIncluded(nodeId, ep, b.included))) return sendError(reply, 404, 'Not found')
    return {}
  })

  app.post<{ Params: { nodeId: string } }>('/api/devices/:nodeId/interrogate', async (req, reply) => {
    const nodeId = parseNodeId(req.params.nodeId)
    if (nodeId === undefined) return sendError(reply, 400, 'Invalid URI')
    if (!hems.matter.peer(nodeId)) return sendError(reply, 404, 'Device not found')
    // Accepted: the read completes in the background, as on the firmware.
    hems.matter.interrogate(nodeId).catch(e => log.warn('devices', `Interrogation of ${nodeId} failed: ${(e as Error).message}`))
    return reply.code(202).send({})
  })

  app.post<{ Params: { nodeId: string } }>('/api/devices/:nodeId/commissioning-window', async (req, reply) => {
    const nodeId = parseNodeId(req.params.nodeId)
    if (nodeId === undefined) return sendError(reply, 400, 'Invalid URI')
    try {
      return await hems.matter.openCommissioningWindow(nodeId)
    } catch (e) {
      return commissionErrorReply(reply, e)
    }
  })

  app.post('/controller/commission', async (req, reply) => {
    const b = body(req)
    if (typeof b.onboardingPayload !== 'string') return sendError(reply, 400, 'Missing onboardingPayload')
    if (!hems.matter.started) return sendError(reply, 503, 'Matter controller is not running')
    try {
      return { nodeId: await hems.matter.commission(b.onboardingPayload) }
    } catch (e) {
      return commissionErrorReply(reply, e)
    }
  })

  app.post('/controller/unpair', async (req, reply) => {
    const b = body(req)
    if (typeof b.nodeId !== 'number') return sendError(reply, 400, 'Missing nodeId')
    try {
      await hems.matter.decommission(b.nodeId)
    } catch (e) {
      return sendError(reply, 500, `Unpair failed: ${(e as Error).message}`)
    }
    return {}
  })

  /** Wipe devices, graph, history and fabric, then exit so a supervisor restarts the server. */
  app.post('/api/factory-reset', async (_req, reply) => {
    await hems.factoryReset()
    reply.send({})
    log.warn('hems', 'Factory reset complete; restarting')
    setTimeout(() => process.exit(0), 500)
    return reply
  })
}
