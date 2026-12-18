// Latest value of each subscribed Matter attribute, keyed by
// node/endpoint/cluster/attribute. Values are kept in raw Matter units (mW, mV,
// mA, half-percent) so the UI and the loggers read exactly what the firmware's
// ValueCache held.
//
// A value can be dropped (invalidate) when it can no longer be trusted: the
// device reported null, or its subscription ended. The entry is kept with its
// last update time, which tells a dropped value from one never seen; the next
// set() restores it.

export const EPM_CLUSTER = 0x0090 // Electrical Power Measurement
export const EPM_VOLTAGE = 0x0004
export const EPM_ACTIVE_CURRENT = 0x0005
export const EPM_ACTIVE_POWER = 0x0008
export const PS_CLUSTER = 0x002f // Power Source
export const PS_BAT_PERCENT = 0x000c
export const EVSE_CLUSTER = 0x0099 // Energy EVSE
export const EVSE_SOC = 0x0030 // StateOfCharge: the car's battery in whole percent (0..100), null when unknown

export interface ValueEntry {
  nodeId: number
  endpointId: number
  clusterId: number
  attributeId: number
  value: number
  /** False after invalidate(), until the next set(). */
  valid: boolean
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
      valid: true,
      lastUpdate: at,
    })
  }

  /** The current value, or undefined if there is none or it was dropped. */
  get(nodeId: number, endpointId: number, clusterId: number, attributeId: number): ValueEntry | undefined {
    const e = this.#entries.get(key(nodeId, endpointId, clusterId, attributeId))
    return e?.valid ? e : undefined
  }

  /** Drop the value held for one key, keeping the entry. */
  invalidate(nodeId: number, endpointId: number, clusterId: number, attributeId: number): void {
    const e = this.#entries.get(key(nodeId, endpointId, clusterId, attributeId))
    if (e) e.valid = false
  }

  /** Drop every value of a node (its subscription ended or it was removed). */
  invalidateNode(nodeId: number): void {
    for (const e of this.#entries.values()) if (e.nodeId === nodeId) e.valid = false
  }

  /** Drop everything cached for a node (it was removed). */
  forgetNode(nodeId: number): void {
    for (const [k, v] of this.#entries) if (v.nodeId === nodeId) this.#entries.delete(k)
  }

  /** Every entry, dropped ones included (check `valid`). */
  snapshot(): ValueEntry[] {
    return [...this.#entries.values()]
  }

  clear(): void {
    this.#entries.clear()
  }
}
