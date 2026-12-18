// Registry of commissioned Matter devices and their endpoint structure (port of
// managers/device_manager.cpp). Persisted via ConfigStore as devices.json.

import type { ConfigStore, DeviceEndpoint, DeviceRecord } from '../storage/types.js'

export const DT_AGGREGATOR = 0x000e
export const DT_POWER_SOURCE = 0x0011
export const DT_BRIDGED_NODE = 0x0013
export const DT_SOLAR_POWER = 0x0017
export const DT_EVSE = 0x050c
export const DT_ELECTRICAL_SENSOR = 0x0510
export const DEM_CLUSTER = 0x0098

/** Interrogated structure of one endpoint (before parent resolution). */
export interface EndpointStructure {
  endpointId: number
  label: string
  deviceTypes: number[]
  serverClusters: number[]
  parts: number[]
}

export class DeviceRegistry {
  #devices: DeviceRecord[] = []
  #nextNodeId = 1
  #subscribed = new Set<number>()

  constructor(private store: ConfigStore) {}

  async load(): Promise<void> {
    const data = await this.store.getDevices()
    this.#devices = data?.devices ?? []
    // Re-derive parents so records saved by an older resolver are corrected.
    for (const d of this.#devices) resolveParents(d.endpoints)
    this.#nextNodeId = data?.nextNodeId ?? 1
  }

  async persist(): Promise<void> {
    await this.store.putDevices({ nextNodeId: this.#nextNodeId, devices: this.#devices })
  }

  /** Reserve the operational node id for the next commissioning. */
  /** Lowest Matter node id never handed out: past the counter and every known device. */
  get nextNodeId(): number {
    return Math.max(this.#nextNodeId, ...this.#devices.map(d => d.nodeId + 1))
  }

  /** Raise the counter (never lowers it). */
  async reserveNodeIdsBelow(next: number): Promise<void> {
    if (next <= this.#nextNodeId) return
    this.#nextNodeId = next
    await this.persist()
  }

  async allocateNodeId(inUse: (id: number) => boolean): Promise<number> {
    while (inUse(this.#nextNodeId)) this.#nextNodeId++
    const id = this.#nextNodeId++
    await this.persist()
    return id
  }

  get devices(): readonly DeviceRecord[] {
    return this.#devices
  }

  find(nodeId: number): DeviceRecord | undefined {
    return this.#devices.find(d => d.nodeId === nodeId)
  }

  setSubscribed(nodeId: number, on: boolean): void {
    if (on) this.#subscribed.add(nodeId)
    else this.#subscribed.delete(nodeId)
  }

  isSubscribed(nodeId: number): boolean {
    return this.#subscribed.has(nodeId)
  }

  /**
   * Record (or refresh) a device's structure from an interrogation. User-set
   * fields (device name, endpoint `included`) survive a re-interrogation.
   */
  async upsertFromInterrogation(
    nodeId: number,
    info: { vendorName: string; productName: string },
    endpoints: EndpointStructure[],
  ): Promise<void> {
    if (nodeId >= this.#nextNodeId) this.#nextNodeId = nodeId + 1 // removed ids are never reissued
    let dev = this.find(nodeId)
    if (!dev) {
      dev = { nodeId, vendorName: '', productName: '', name: '', endpoints: [] }
      this.#devices.push(dev)
    }
    dev.vendorName = info.vendorName
    dev.productName = info.productName
    const prev = new Map(dev.endpoints.map(e => [e.endpointId, e]))
    dev.endpoints = endpoints.map(s => ({
      endpointId: s.endpointId,
      label: s.label,
      included: prev.get(s.endpointId)?.included ?? false,
      hasDem: s.serverClusters.includes(DEM_CLUSTER),
      deviceTypes: [...new Set(s.deviceTypes)],
      parts: [...new Set(s.parts)],
    }))
    resolveParents(dev.endpoints)
    await this.persist()
  }

  async setName(nodeId: number, name: string): Promise<boolean> {
    const dev = this.find(nodeId)
    if (!dev) return false
    dev.name = name
    await this.persist()
    return true
  }

  async setEndpointIncluded(nodeId: number, endpointId: number, included: boolean): Promise<boolean> {
    const ep = this.find(nodeId)?.endpoints.find(e => e.endpointId === endpointId)
    if (!ep) return false
    ep.included = included
    await this.persist()
    return true
  }

  async remove(nodeId: number): Promise<void> {
    this.#devices = this.#devices.filter(d => d.nodeId !== nodeId)
    this.#subscribed.delete(nodeId)
    await this.persist()
  }

  async clear(): Promise<void> {
    this.#devices = []
    this.#nextNodeId = 1
    this.#subscribed.clear()
    await this.persist()
  }

  // ---- API shapes ------------------------------------------------------------

  toJson() {
    return {
      devices: this.#devices.map(d => ({
        nodeId: d.nodeId,
        vendorName: d.vendorName,
        productName: d.productName,
        name: d.name,
        hasSubscription: this.isSubscribed(d.nodeId),
        endpoints: d.endpoints.map(e => {
          const o: Record<string, unknown> = { endpointId: e.endpointId }
          if (e.parentEndpointId !== undefined) o.parentEndpointId = e.parentEndpointId
          Object.assign(o, {
            label: e.label,
            included: e.included,
            hasDem: e.hasDem,
            deviceTypes: e.deviceTypes,
            parts: e.parts,
          })
          return o
        }),
      })),
    }
  }

  /** Flat node list in the shape the MCC iOS companion app expects. */
  toCompanionJson() {
    const orNull = (s: string) => (s ? s : null)
    return this.#devices.map(d => ({
      nodeId: d.nodeId,
      vendorName: orNull(d.vendorName),
      productName: orNull(d.productName),
      nodeName: orNull(d.name),
      hasSubscription: this.isSubscribed(d.nodeId),
      endpoints: d.endpoints.map(e => ({
        endpointId: e.endpointId,
        endpointName: orNull(e.label),
        deviceTypes: e.deviceTypes,
      })),
    }))
  }

  /** Nodes that carry at least one Electrical Sensor endpoint. */
  nodesWithElectricalSensor(): number[] {
    return this.#devices
      .filter(d => d.endpoints.some(e => e.deviceTypes.includes(DT_ELECTRICAL_SENSOR)))
      .map(d => d.nodeId)
  }
}

/** The endpoint itself, or its nearest parent, that carries the device type. */
export function ancestorOfType(endpoints: readonly DeviceEndpoint[], endpointId: number, deviceType: number): DeviceEndpoint | undefined {
  const seen = new Set<number>()
  let cur = endpoints.find(e => e.endpointId === endpointId)
  while (cur && !seen.has(cur.endpointId)) {
    if (cur.deviceTypes.includes(deviceType)) return cur
    seen.add(cur.endpointId)
    const parent = cur.parentEndpointId
    cur = parent === undefined ? undefined : endpoints.find(e => e.endpointId === parent)
  }
  return undefined
}

/**
 * Each endpoint's parent is its deepest claimant in the PartsList tree rooted at
 * endpoint 0 (PartsList is transitive, so the root claims every endpoint).
 */
export function resolveParents(endpoints: DeviceEndpoint[]): void {
  const claimants = new Map<number, number[]>()
  for (const ep of endpoints) {
    for (const p of ep.parts) claimants.set(p, [...(claimants.get(p) ?? []), ep.endpointId])
  }
  // Depth is the longest claim chain above an endpoint. A breadth-first walk
  // from endpoint 0 would not do: the root's PartsList (and an aggregator's)
  // lists every descendant, so everything would sit at depth 1, and a bridged
  // EVSE's Electrical Sensor would tie its EVSE with the aggregator.
  const depth = new Map<number, number>()
  const visiting = new Set<number>()
  const depthOf = (id: number): number => {
    const known = depth.get(id)
    if (known !== undefined) return known
    if (visiting.has(id)) return 0 // a malformed, cyclic PartsList
    visiting.add(id)
    let d = 0
    for (const c of claimants.get(id) ?? []) d = Math.max(d, depthOf(c) + 1)
    visiting.delete(id)
    depth.set(id, d)
    return d
  }
  for (const ep of endpoints) {
    const cl = claimants.get(ep.endpointId)
    if (!cl) {
      delete ep.parentEndpointId
      continue
    }
    let best: number | undefined
    let bestDepth = -1
    for (const c of cl) {
      const d = depthOf(c)
      if (d > bestDepth) {
        bestDepth = d
        best = c
      }
    }
    if (best !== undefined) ep.parentEndpointId = best
  }
}
