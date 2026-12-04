// Latest value of each subscribed Matter attribute, keyed by
// node/endpoint/cluster/attribute. Values are kept in raw Matter units (mW, mV,
// mA, half-percent) so the UI and the loggers read exactly what the firmware's
// ValueCache held.

export const EPM_CLUSTER = 0x0090 // Electrical Power Measurement
export const EPM_VOLTAGE = 0x0004
export const EPM_ACTIVE_CURRENT = 0x0005
export const EPM_ACTIVE_POWER = 0x0008
export const PS_CLUSTER = 0x002f // Power Source
export const PS_BAT_PERCENT = 0x000c

export interface ValueEntry {
  nodeId: number
  endpointId: number
  clusterId: number
  attributeId: number
  value: number
  /** Unix seconds of the last report. */
  lastUpdate: number
}

const key = (n: number, e: number, c: number, a: number) => `${n}/${e}/${c}/${a}`

export class ValueCache {
  #entries = new Map<string, ValueEntry>()

  set(nodeId: number, endpointId: number, clusterId: number, attributeId: number, value: number, at: number): void {
    this.#entries.set(key(nodeId, endpointId, clusterId, attributeId), {
      nodeId,
      endpointId,
      clusterId,
      attributeId,
      value,
      lastUpdate: at,
    })
  }

  get(nodeId: number, endpointId: number, clusterId: number, attributeId: number): ValueEntry | undefined {
    return this.#entries.get(key(nodeId, endpointId, clusterId, attributeId))
  }

  /** Drop everything cached for a node (it was removed). */
  forgetNode(nodeId: number): void {
    for (const [k, v] of this.#entries) if (v.nodeId === nodeId) this.#entries.delete(k)
  }

  snapshot(): ValueEntry[] {
    return [...this.#entries.values()]
  }

  clear(): void {
    this.#entries.clear()
  }
}
