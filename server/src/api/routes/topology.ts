// Topology graph routes: /api/nodes, /api/edges, /api/topology/{grid,solar,tariff,evse}.

import type { FastifyInstance } from 'fastify'
import type { Hems } from '../../hems.js'
import { NotDeletableError, CONSUMER_UNIT_ID, EVSE_HANDLE, GRID_NODE_ID } from '../../domain/topology.js'
import { DT_ELECTRICAL_SENSOR, DT_EVSE, DT_POWER_SOURCE, ancestorOfType } from '../../domain/deviceRegistry.js'
import { EVSE_CLUSTER, EVSE_SOC } from '../../domain/valueCache.js'
import { sendError } from '../http.js'
import { body } from '../params.js'
import { log } from '../../util/log.js'

type RoleBody = { nodeId?: unknown; endpointId?: unknown; label?: unknown }

function roleArgs(b: RoleBody): { nodeId: number; endpointId: number; label: string } | undefined {
  if (typeof b.nodeId !== 'number' || typeof b.endpointId !== 'number' || typeof b.label !== 'string') return undefined
  return { nodeId: b.nodeId, endpointId: b.endpointId, label: b.label }
}

export function registerTopologyRoutes(app: FastifyInstance, hems: Hems): void {
  const topo = hems.topology
  const cuPos = () => {
    const cu = topo.findNode(CONSUMER_UNIT_ID)
    return { x: cu?.x ?? 0, y: cu?.y ?? 0 }
  }

  app.get('/api/nodes', async () => topo.toJson(true))

  app.put<{ Params: { id: string } }>('/api/nodes/:id', async (req, reply) => {
    const b = body(req)
    if (typeof b.x !== 'number' || typeof b.y !== 'number') return sendError(reply, 400, 'Missing x/y')
    const settings = b.settings && typeof b.settings === 'object' && !Array.isArray(b.settings) ? (b.settings as Record<string, unknown>) : undefined
    await topo.upsertNode(req.params.id, b.x, b.y, settings)
    return {}
  })

  app.put<{ Params: { id: string } }>('/api/nodes/:id/settings', async (req, reply) => {
    const b = req.body
    if (!b || typeof b !== 'object' || Array.isArray(b)) return sendError(reply, 400, 'Invalid JSON')
    await topo.updateSettings(req.params.id, b as Record<string, unknown>)
    return {}
  })

  app.delete<{ Params: { id: string } }>('/api/nodes/:id', async (req, reply) => {
    try {
      await topo.deleteNode(req.params.id)
    } catch (e) {
      if (e instanceof NotDeletableError) return sendError(reply, 400, 'Node cannot be deleted')
      throw e
    }
    return {}
  })

  app.post('/api/edges', async (req, reply) => {
    const b = body(req)
    if (typeof b.id !== 'string' || typeof b.source !== 'string' || typeof b.target !== 'string') {
      return sendError(reply, 400, 'Missing id/source/target')
    }
    await topo.upsertEdge({
      id: b.id,
      source: b.source,
      target: b.target,
      sourceHandle: typeof b.sourceHandle === 'string' ? b.sourceHandle : undefined,
      targetHandle: typeof b.targetHandle === 'string' ? b.targetHandle : undefined,
    })
    return {}
  })

  app.delete<{ Params: { id: string } }>('/api/edges/:id', async req => {
    await topo.deleteEdge(req.params.id)
    return {}
  })

  // Role shortcuts: each places the node and its consumer-unit edge server-side.

  app.put('/api/topology/grid', async (req, reply) => {
    const a = roleArgs(body(req))
    if (!a) return sendError(reply, 400, 'Missing nodeId/endpointId/label')
    const { x, y } = cuPos()
    const settings = { label: a.label, type: 'device', nodeId: a.nodeId, endpointId: a.endpointId }
    const node = { id: GRID_NODE_ID, x: x - 220, y }
    await topo.upsertNode(node.id, node.x, node.y, settings)
    const edge = { id: 'grid_meter-power-out-consumer_unit-grid', source: GRID_NODE_ID, sourceHandle: 'power-out', target: CONSUMER_UNIT_ID, targetHandle: 'grid' }
    await topo.upsertEdge(edge)
    return { node: { ...node, settings }, edge }
  })

  app.put('/api/topology/tariff', async (req, reply) => {
    const a = roleArgs(body(req))
    if (!a) return sendError(reply, 400, 'Missing nodeId/endpointId/label')
    const { x, y } = cuPos()
    const settings = { label: a.label, type: 'tariff', nodeId: a.nodeId, endpointId: a.endpointId }
    const node = { id: 'tariff', x: x - 220, y: y + 120 }
    await topo.upsertNode(node.id, node.x, node.y, settings)
    const edge = { id: 'tariff-tariff-out-consumer_unit-tariff', source: 'tariff', sourceHandle: 'tariff-out', target: CONSUMER_UNIT_ID, targetHandle: 'tariff' }
    await topo.upsertEdge(edge)
    return { node: { ...node, settings }, edge }
  })

  // The EV charger: its Electrical Sensor on the consumer unit's `evse` circuit.
  // GET answers on this server only, so the UI can tell it from the firmware.
  // soc_pct is the car's state of charge, when the charger reports it.
  app.get('/api/topology/evse', async () => {
    const n = topo.findNode(EVSE_HANDLE)
    if (!n) return { node: null }
    const out: Record<string, unknown> = { node: { id: n.id, x: n.x, y: n.y, settings: n.settings } }
    const s = topo.streams().find(st => st.graphId === EVSE_HANDLE)
    const soc = s ? hems.values.get(s.nodeId, s.socEndpointId ?? s.endpointId, EVSE_CLUSTER, EVSE_SOC) : undefined
    if (soc) out.soc_pct = soc.value
    return out
  })

  app.put('/api/topology/evse', async (req, reply) => {
    const a = roleArgs(body(req))
    if (!a) return sendError(reply, 400, 'Missing nodeId/endpointId/label')
    const { x, y } = cuPos()
    // The car's state of charge is on the EVSE endpoint (Energy EVSE cluster), above its Electrical Sensor.
    const evseEp = ancestorOfType(hems.devices.find(a.nodeId)?.endpoints ?? [], a.endpointId, DT_EVSE)
    const settings: Record<string, unknown> = { label: a.label, type: 'evse', nodeId: a.nodeId, endpointId: a.endpointId }
    if (evseEp) settings.evseEndpointId = evseEp.endpointId
    const node = { id: EVSE_HANDLE, x: x + 220, y: y + 220 }
    await topo.upsertNode(node.id, node.x, node.y, settings)
    const edge = { id: 'consumer_unit-evse-evse-power-in', source: CONSUMER_UNIT_ID, sourceHandle: EVSE_HANDLE, target: EVSE_HANDLE, targetHandle: 'power-in' }
    await topo.upsertEdge(edge)
    return { node: { ...node, settings }, edge }
  })

  app.put('/api/topology/solar', async (req, reply) => {
    const a = roleArgs(body(req))
    if (!a) return sendError(reply, 400, 'Missing nodeId/endpointId/label')
    const { x, y } = cuPos()
    const settings = { label: a.label, type: 'solarInverter', nodeId: a.nodeId, endpointId: a.endpointId }
    const node = { id: 'solar_inverter', x, y: y + 220 }
    await topo.upsertNode(node.id, node.x, node.y, settings)
    const edge = {
      id: 'solar_inverter-power-out-consumer_unit-solar_input',
      source: 'solar_inverter',
      sourceHandle: 'power-out',
      target: CONSUMER_UNIT_ID,
      targetHandle: 'solar_input',
    }
    await topo.upsertEdge(edge)

    // A hybrid inverter exposes PV strings and the battery as child endpoints
    // of its Solar Power endpoint: a child with the Power Source device type is
    // the battery, any other electrical-sensor child is a PV string.
    const dev = hems.devices.find(a.nodeId)
    const parts = dev?.endpoints.find(e => e.endpointId === a.endpointId)?.parts ?? []
    let pv = 0
    for (const child of parts) {
      const ep = dev!.endpoints.find(e => e.endpointId === child)
      const types = ep?.deviceTypes ?? []
      const isBattery = types.includes(DT_POWER_SOURCE)
      const isSensor = types.includes(DT_ELECTRICAL_SENSOR)
      if (!isBattery && !isSensor) continue
      try {
        if (isBattery) {
          const id = `battery_${child}`
          await topo.upsertNode(id, node.x, node.y + 160, { nodeId: a.nodeId, endpointId: child, label: 'Battery', type: 'battery' })
          await topo.upsertEdge({ id: `solar_inverter-battery-${id}-power-in`, source: 'solar_inverter', target: id, sourceHandle: 'battery', targetHandle: 'power-in' })
        } else {
          const id = `pv_string_${child}`
          await topo.upsertNode(id, node.x + 220, node.y - 60 + pv * 90, {
            nodeId: a.nodeId,
            endpointId: child,
            label: `PV String ${pv + 1}`,
            type: 'pvString',
          })
          await topo.upsertEdge({ id: `${id}-power-out-solar_inverter-dc_in`, source: id, target: 'solar_inverter', sourceHandle: 'power-out', targetHandle: 'dc_in' })
          pv++
        }
      } catch (e) {
        log.warn('topology', `Failed to add solar child ${child}: ${(e as Error).message}`)
      }
    }
    return { node: { ...node, settings }, edge }
  })
}
