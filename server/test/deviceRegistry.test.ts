import { describe, expect, it } from 'vitest'
import { DeviceRegistry } from '../src/domain/deviceRegistry.js'
import type { ConfigStore, DeviceRegistryData } from '../src/storage/types.js'

function memoryStore(): ConfigStore {
  let devices: DeviceRegistryData | null = null
  return {
    getDevices: async () => devices,
    putDevices: async d => {
      devices = structuredClone(d)
    },
  } as ConfigStore
}

describe('DeviceRegistry parents', () => {
  // A Matterbridge-style bridge: root and aggregator PartsLists are transitive,
  // and a bridged EVSE composes a Power Source, an Electrical Sensor and a DEM.
  const bridge = (label: (ep: number) => string) => [
    { endpointId: 0, label: '', deviceTypes: [0x0016], serverClusters: [], parts: [1, 419, 420, 421, 422] },
    { endpointId: 1, label: label(1), deviceTypes: [0x000e], serverClusters: [], parts: [419, 420, 421, 422] },
    { endpointId: 419, label: label(419), deviceTypes: [0x050c, 0x0013], serverClusters: [], parts: [420, 421, 422] },
    { endpointId: 420, label: '', deviceTypes: [0x0011], serverClusters: [], parts: [] },
    { endpointId: 421, label: '', deviceTypes: [0x0510], serverClusters: [], parts: [] },
    { endpointId: 422, label: '', deviceTypes: [0x050d], serverClusters: [], parts: [] },
  ]

  it('gives a bridged child its bridged node as parent, not the aggregator', async () => {
    const reg = new DeviceRegistry(memoryStore())
    await reg.upsertFromInterrogation(12, { vendorName: 'V', productName: 'P' }, bridge(ep => (ep === 1 ? 'Matterbridge Aggregator' : ep === 419 ? 'Evse' : '')))
    const parent = (id: number) => reg.find(12)!.endpoints.find(e => e.endpointId === id)!.parentEndpointId
    expect(parent(1)).toBe(0)
    expect(parent(419)).toBe(1)
    expect(parent(420)).toBe(419)
    expect(parent(421)).toBe(419)
    expect(parent(422)).toBe(419)
  })

  it('handles tree (non-transitive) PartsLists too', async () => {
    const reg = new DeviceRegistry(memoryStore())
    await reg.upsertFromInterrogation(3, { vendorName: 'V', productName: 'P' }, [
      { endpointId: 0, label: '', deviceTypes: [0x0016], serverClusters: [], parts: [1] },
      { endpointId: 1, label: '', deviceTypes: [0x000e], serverClusters: [], parts: [2] },
      { endpointId: 2, label: '', deviceTypes: [0x0013], serverClusters: [], parts: [3] },
      { endpointId: 3, label: '', deviceTypes: [0x0510], serverClusters: [], parts: [] },
    ])
    expect(reg.find(3)!.endpoints.map(e => e.parentEndpointId)).toEqual([undefined, 0, 1, 2])
  })
})
