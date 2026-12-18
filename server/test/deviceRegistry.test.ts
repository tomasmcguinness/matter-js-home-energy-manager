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

describe('DeviceRegistry TagList', () => {
  it('stores the Descriptor TagList and names standard tags in the API', async () => {
    const reg = new DeviceRegistry(memoryStore())
    await reg.upsertFromInterrogation(5, { vendorName: 'V', productName: 'P' }, [
      { endpointId: 0, label: '', deviceTypes: [0x0016], serverClusters: [], parts: [1, 2], tags: [] },
      {
        endpointId: 1,
        label: '',
        deviceTypes: [0x0510],
        serverClusters: [],
        parts: [],
        tags: [
          { namespaceId: 0x0a, tag: 1 },
          { namespaceId: 0x07, tag: 2, label: 'Phase B' },
        ],
      },
      { endpointId: 2, label: '', deviceTypes: [0x0510], serverClusters: [], parts: [], tags: [{ mfgCode: 0xfff1, namespaceId: 3, tag: 4 }] },
    ])
    const eps = reg.toJson().devices[0].endpoints as Array<Record<string, unknown>>
    expect(eps[0].tags).toBeUndefined()
    expect(eps[1].tags).toEqual([
      { namespaceId: 0x0a, tag: 1, namespace: 'Electrical Measurement', name: 'AC' },
      { namespaceId: 0x07, tag: 2, label: 'Phase B', namespace: 'Number', name: 'Two' },
    ])
    expect(eps[2].tags).toEqual([{ mfgCode: 0xfff1, namespaceId: 3, tag: 4 }])
    // Stored raw, without the derived names.
    expect(reg.find(5)!.endpoints[1].tags).toEqual([
      { namespaceId: 0x0a, tag: 1 },
      { namespaceId: 0x07, tag: 2, label: 'Phase B' },
    ])
  })
})
