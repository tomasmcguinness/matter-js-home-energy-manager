import { afterEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { HemsConfig } from '../src/config.js'
import { Hems } from '../src/hems.js'
import { buildServer } from '../src/api/http.js'
import { originAllowed } from '../src/api/mcp.js'
import { freezeAt, tmpDir } from './helpers.js'

let app: FastifyInstance | undefined
afterEach(async () => {
  await app?.close()
  app = undefined
})

async function server() {
  const dataDir = await tmpDir()
  const config: HemsConfig = {
    httpPort: 0,
    httpHost: '127.0.0.1',
    timezone: 'Europe/London',
    dataDir,
    storage: { driver: 'json' },
    uiDir: path.join(dataDir, 'no-ui'),
    solar: { latitude: 0, longitude: 0, declination: 45, azimuth: 0, kwp: 4 },
    matter: { enabled: false, fabricLabel: 'test', fabricId: 1, port: 0, regulatoryCountryCode: 'XX' },
    mdns: { hostname: '' },
    name: 'Test HEMS',
  }
  const hems = new Hems(config, {
    solarProvider: {
      name: 'fake',
      fetch: async date => ({ date, estimates: [{ time: '12:00', watts: 2500 }, { time: '12:30', watts: 3500 }], total_wh: 6000 }),
    },
  })
  await hems.load()
  app = await buildServer(hems)
  return { app, hems }
}

describe('REST API', () => {
  it('serves the graph with the consumer unit seeded', async () => {
    const { app } = await server()
    const r = await app.inject({ method: 'GET', url: '/api/nodes' })
    expect(r.statusCode).toBe(200)
    expect(r.json().nodes.map((n: { id: string }) => n.id)).toContain('consumer_unit')
  })

  it('validates node and edge bodies as text errors', async () => {
    const { app } = await server()
    const r = await app.inject({ method: 'PUT', url: '/api/nodes/x', payload: { x: 1 } })
    expect(r.statusCode).toBe(400)
    expect(r.body).toBe('Missing x/y')
    const d = await app.inject({ method: 'DELETE', url: '/api/nodes/consumer_unit' })
    expect(d.statusCode).toBe(400)
  })

  it('places the grid meter and logs sample data through the pipeline', async () => {
    const { app, hems } = await server()
    const date = '2026-06-10'
    freezeAt('2026-06-11', 3)

    const g = await app.inject({ method: 'PUT', url: '/api/topology/grid', payload: { nodeId: 1, endpointId: 1, label: 'Grid' } })
    expect(g.json().edge.id).toBe('grid_meter-power-out-consumer_unit-grid')

    expect((await app.inject({ method: 'POST', url: `/api/test/generate-sample-data?date=${date}` })).statusCode).toBe(200)
    const grid = await app.inject({ method: 'GET', url: `/api/data/grid?date=${date}` })
    expect(grid.json().records).toHaveLength(1440)
    expect(typeof grid.json().records[0].power_w).toBe('number')

    expect((await app.inject({ method: 'POST', url: `/api/test/rollup-hourly?date=${date}` })).statusCode).toBe(200)
    const missing = await app.inject({ method: 'POST', url: '/api/test/rollup-hourly?date=2020-01-01' })
    expect(missing.statusCode).toBe(404)

    // Served from the background usage history: building until its first refresh.
    const building = await app.inject({ method: 'GET', url: '/api/data/daily-energy?days=2' })
    expect(building.json()).toEqual({ building: true, nodes: [], days: [] })
    await hems.energy.refreshHistory()
    const daily = await app.inject({ method: 'GET', url: '/api/data/daily-energy?days=2' })
    expect(daily.json().days).toHaveLength(2)
    expect(daily.json().days[0].kwh.grid_meter).toBeGreaterThan(0)

    // Manual pipeline: daily job uses the fake solar provider.
    const job = await app.inject({ method: 'POST', url: '/api/test/run-daily-job' })
    expect(job.statusCode).toBe(200)
    const solar = await app.inject({ method: 'GET', url: '/api/forecast/solar?date=2026-06-11' })
    expect(solar.statusCode).toBe(200)
    const surplus = await app.inject({ method: 'GET', url: '/api/forecast/surplus?date=2026-06-11' })
    expect(surplus.statusCode).toBe(200)
  })

  it('exposes the companion info endpoint', async () => {
    const { app } = await server()
    const r = await app.inject({ method: 'GET', url: '/api/companion/info' })
    expect(r.json()).toMatchObject({ v: 1, name: 'Test HEMS' })
  })

  it('unlinks a removed device from the graph but keeps its nodes', async () => {
    const { app, hems } = await server()
    await app.inject({ method: 'PUT', url: '/api/topology/grid', payload: { nodeId: 5, endpointId: 1, label: 'Grid' } })
    await app.inject({
      method: 'PUT',
      url: '/api/nodes/dishwasher/settings',
      payload: { label: 'Dishwasher', type: 'appliance', nodeId: 6, endpointId: 2, device: { nodeId: 5, endpointId: 3, deviceType: 117 } },
    })
    await app.inject({ method: 'PUT', url: '/api/nodes/other/settings', payload: { label: 'Other', nodeId: 7, endpointId: 1 } })

    const r = await app.inject({ method: 'DELETE', url: '/api/devices/5' })
    expect(r.statusCode).toBe(200)

    const grid = hems.topology.findNode('grid_meter')!.settings
    expect(grid.label).toBe('Grid')
    expect(grid.nodeId).toBeUndefined()
    expect(grid.endpointId).toBeUndefined()
    const dw = hems.topology.findNode('dishwasher')!.settings
    expect(dw.device).toBeUndefined()
    expect(dw.nodeId).toBe(6)
    expect(hems.topology.findNode('other')!.settings.nodeId).toBe(7)
    expect(hems.topology.streams().some(s => s.nodeId === 5)).toBe(false)
    expect(hems.topology.applianceLinks()).toEqual([])
  })

  it('rejects commissioning when Matter is off', async () => {
    const { app } = await server()
    const r = await app.inject({ method: 'POST', url: '/controller/commission', payload: { onboardingPayload: 'MT:Y.K90AFN00KA0648G00' } })
    expect(r.statusCode).toBe(503)
  })
})

describe('MCP', () => {
  it('lists the 13 tools and calls one', async () => {
    const { app } = await server()
    const headers = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' }
    const init = await app.inject({
      method: 'POST', url: '/mcp', headers,
      payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    })
    expect(init.statusCode).toBe(200)
    expect(init.json().result.serverInfo.name).toBe('home-energy-manager')

    const list = await app.inject({ method: 'POST', url: '/mcp', headers, payload: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} } })
    const tools = list.json().result.tools as { name: string }[]
    expect(tools).toHaveLength(13)

    const call = await app.inject({
      method: 'POST', url: '/mcp', headers,
      payload: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_topology', arguments: {} } },
    })
    const text = call.json().result.content[0].text
    expect(JSON.parse(text).nodes[0].id).toBe('consumer_unit')
  })

  it('blocks cross-origin browsers', () => {
    expect(originAllowed(undefined, 'hems:8080')).toBe(true)
    expect(originAllowed('http://hems:8080', 'hems:8080')).toBe(true)
    expect(originAllowed('http://evil.example', 'hems:8080')).toBe(false)
  })
})
