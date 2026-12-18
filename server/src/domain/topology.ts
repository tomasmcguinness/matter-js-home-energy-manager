// The home's electrical topology graph (port of managers/node_manager.cpp plus
// the role-derivation helpers spread through the firmware).
//
// The graph is the source of truth: nodes + edges persisted as JSON. Roles are
// not stored — "the handle IS the role": whatever is wired into the consumer
// unit's `grid` handle is the grid meter, `solar*` handles are generation,
// `tariff` is the price source, anything else is a load.

import { EventEmitter } from 'node:events'
import type { ConfigStore, Graph, GraphEdge, GraphNode } from '../storage/types.js'
import type { ValueCache } from './valueCache.js'
import { isSafeToken } from '../util/time.js'

export const CONSUMER_UNIT_ID = 'consumer_unit'
export const GRID_NODE_ID = 'grid_meter'

export type StreamRole = 'grid' | 'solar' | 'load' | 'battery'

/** A metered topology node that the power logger records. */
export interface StreamInfo {
  graphId: string
  nodeId: number // Matter node id
  endpointId: number
  role: StreamRole
  isGrid: boolean
}

export interface ApplianceInfo {
  graphId: string
  name: string
}

export class NotDeletableError extends Error {}

const DEFAULT_CU: GraphNode = {
  id: CONSUMER_UNIT_ID,
  x: 0,
  y: 0,
  settings: { label: '🏠 Consumer Unit', type: 'consumerUnit', deletable: false },
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

export class Topology extends EventEmitter {
  #nodes: GraphNode[] = []
  #edges: GraphEdge[] = []

  constructor(
    private store: ConfigStore,
    private values?: ValueCache,
  ) {
    super()
  }

  async load(): Promise<void> {
    const g = await this.store.getGraph()
    this.#nodes = (g?.nodes ?? []).filter(n => typeof n.id === 'string').map(n => ({
      id: n.id,
      x: typeof n.x === 'number' ? n.x : 0,
      y: typeof n.y === 'number' ? n.y : 0,
      settings: n.settings && typeof n.settings === 'object' ? n.settings : {},
    }))
    this.#edges = (g?.edges ?? []).filter(e => typeof e.id === 'string')
    if (!this.findNode(CONSUMER_UNIT_ID)) {
      this.#nodes.push(structuredClone(DEFAULT_CU))
      await this.persist()
    }
  }

  // ---- reads ---------------------------------------------------------------

  get nodes(): readonly GraphNode[] {
    return this.#nodes
  }

  get edges(): readonly GraphEdge[] {
    return this.#edges
  }

  findNode(id: string): GraphNode | undefined {
    return this.#nodes.find(n => n.id === id)
  }

  /** Graph JSON for the API: each Matter-backed node carries its live cached values. */
  toJson(withValues = true): Graph & { nodes: (GraphNode & { values?: unknown[] })[] } {
    const snap = withValues && this.values ? this.values.snapshot() : []
    return {
      nodes: this.#nodes.map(n => {
        const out: GraphNode & { values?: unknown[] } = structuredClone(n)
        const nid = n.settings.nodeId
        const eid = n.settings.endpointId
        if (withValues && typeof nid === 'number' && typeof eid === 'number') {
          const vals = snap
            .filter(v => v.valid && v.nodeId === nid && v.endpointId === eid)
            .map(v => ({ clusterId: v.clusterId, attributeId: v.attributeId, value: v.value }))
          if (vals.length) out.values = vals
        }
        return out
      }),
      edges: this.#edges.map(e => {
        const out: GraphEdge = { id: e.id, source: e.source, target: e.target }
        if (e.sourceHandle) out.sourceHandle = e.sourceHandle
        if (e.targetHandle) out.targetHandle = e.targetHandle
        return out
      }),
    }
  }

  // ---- writes (each persists and emits "changed") ---------------------------

  async upsertNode(id: string, x: number, y: number, settings?: Record<string, unknown>): Promise<void> {
    const n = this.findNode(id)
    if (n) {
      n.x = x
      n.y = y
      if (settings) n.settings = structuredClone(settings)
    } else {
      this.#nodes.push({ id, x, y, settings: settings ? structuredClone(settings) : {} })
    }
    await this.commit()
  }

  async updateSettings(id: string, settings: Record<string, unknown>): Promise<void> {
    const n = this.findNode(id)
    if (n) n.settings = structuredClone(settings)
    else this.#nodes.push({ id, x: 0, y: 0, settings: structuredClone(settings) })
    await this.commit()
  }

  /**
   * Delete a node and every edge touching it. A solar inverter takes its PV
   * strings (`dc_in`) and battery (`battery`) with it. Throws NotDeletableError
   * for nodes marked `deletable: false`.
   */
  async deleteNode(id: string): Promise<void> {
    const n = this.findNode(id)
    if (n && n.settings.deletable === false) throw new NotDeletableError(`Node ${id} cannot be deleted`)
    const removed = new Set([id])
    for (const e of this.#edges) {
      if (e.target === id && e.targetHandle === 'dc_in') removed.add(e.source)
      if (e.source === id && e.sourceHandle === 'battery') removed.add(e.target)
    }
    this.#nodes = this.#nodes.filter(x => !removed.has(x.id))
    this.#edges = this.#edges.filter(e => !removed.has(e.source) && !removed.has(e.target))
    await this.commit()
  }

  /**
   * A Matter node left the fabric: drop every graph reference to it (a meter's
   * settings.nodeId/endpointId, which also covers the tariff source, and an
   * appliance's linked settings.device). The graph nodes themselves stay, since
   * logged streams and learned profiles are keyed by their ids and a
   * replacement device can be wired to them. Returns whether anything changed.
   */
  async unlinkMatterNode(nodeId: number): Promise<boolean> {
    let changed = false
    for (const n of this.#nodes) {
      if (n.settings.nodeId === nodeId) {
        delete n.settings.nodeId
        delete n.settings.endpointId
        changed = true
      }
      const d = n.settings.device as Record<string, unknown> | undefined
      if (d && typeof d === 'object' && d.nodeId === nodeId) {
        delete n.settings.device
        changed = true
      }
    }
    if (changed) await this.commit()
    return changed
  }

  async upsertEdge(edge: GraphEdge): Promise<void> {
    const clean: GraphEdge = { id: edge.id, source: edge.source, target: edge.target }
    if (edge.sourceHandle) clean.sourceHandle = edge.sourceHandle
    if (edge.targetHandle) clean.targetHandle = edge.targetHandle
    const i = this.#edges.findIndex(e => e.id === edge.id)
    if (i >= 0) this.#edges[i] = clean
    else this.#edges.push(clean)
    await this.commit()
  }

  async deleteEdge(id: string): Promise<void> {
    this.#edges = this.#edges.filter(e => e.id !== id)
    await this.commit()
  }

  async clear(): Promise<void> {
    this.#nodes = [structuredClone(DEFAULT_CU)]
    this.#edges = []
    await this.commit()
  }

  private async persist(): Promise<void> {
    await this.store.putGraph(this.toJson(false))
  }

  private async commit(): Promise<void> {
    await this.persist()
    this.emit('changed')
  }

  // ---- role derivation -----------------------------------------------------

  /** The main CU or any sub consumer unit: a board that loads hang off. */
  isDistributionNode(id: string | undefined): boolean {
    if (!id) return false
    if (id === CONSUMER_UNIT_ID) return true
    return this.findNode(id)?.settings.type === 'subConsumerUnit'
  }

  /**
   * Every metered node the logger records (port of refresh_streams): nodes wired
   * to a distribution board (role from the board handle) plus the battery hung
   * off an inverter's `battery` handle. Each must map to a Matter endpoint.
   */
  streams(): StreamInfo[] {
    const connected: [string, StreamRole][] = []
    const seen = (id: string) => connected.some(c => c[0] === id)
    for (const e of this.#edges) {
      if (!e.source || !e.target) continue
      if (e.sourceHandle === 'battery') {
        if (!seen(e.target)) connected.push([e.target, 'battery'])
        continue
      }
      const srcDist = this.isDistributionNode(e.source)
      const tgtDist = this.isDistributionNode(e.target)
      let other: string
      let cuHandle: string | undefined
      if (srcDist && !tgtDist) {
        other = e.target
        cuHandle = e.sourceHandle
      } else if (tgtDist && !srcDist) {
        other = e.source
        cuHandle = e.targetHandle
      } else continue
      if (cuHandle === 'tariff') continue // the tariff source meters nothing
      const isGrid = other === GRID_NODE_ID || cuHandle === 'grid'
      const role: StreamRole = isGrid ? 'grid' : cuHandle?.startsWith('solar') ? 'solar' : 'load'
      if (!seen(other)) connected.push([other, role])
    }

    const out: StreamInfo[] = []
    for (const [gid, role] of connected) {
      if (!isSafeToken(gid)) continue
      const n = this.findNode(gid)
      const nid = n?.settings.nodeId
      const eid = n?.settings.endpointId
      if (typeof nid === 'number' && typeof eid === 'number') {
        out.push({ graphId: gid, nodeId: nid, endpointId: eid, role, isGrid: role === 'grid' })
      }
    }
    return out
  }

  /** User-facing name: settings.name, then settings.label, else undefined. */
  displayName(id: string): string | undefined {
    const s = this.findNode(id)?.settings
    const name = str(s?.name)
    if (name) return name
    const label = str(s?.label)
    return label || undefined
  }

  /**
   * Appliances: the non-board end of any edge touching a distribution board,
   * except the grid meter and grid/solar/battery/tariff handles (port of
   * enumerate_appliances). Max 32, first-seen order.
   */
  appliances(): ApplianceInfo[] {
    const out: ApplianceInfo[] = []
    for (const e of this.#edges) {
      if (!e.source || !e.target) continue
      const srcDist = this.isDistributionNode(e.source)
      const tgtDist = this.isDistributionNode(e.target)
      let other: string
      let handle: string | undefined
      if (srcDist && !tgtDist) {
        other = e.target
        handle = e.sourceHandle
      } else if (tgtDist && !srcDist) {
        other = e.source
        handle = e.targetHandle
      } else continue
      if (other === GRID_NODE_ID) continue
      if (handle && (handle.startsWith('grid') || handle.startsWith('solar') || handle.startsWith('battery'))) continue
      if (handle === 'tariff') continue // the tariff source meters nothing
      if (!isSafeToken(other)) continue
      if (out.some(a => a.graphId === other)) continue
      if (out.length >= 32) break
      out.push({ graphId: other, name: this.displayName(other) ?? other })
    }
    return out
  }

  /** settings.excludeFromLearning: training skips it and leaves any existing profile as it is. */
  isExcludedFromLearning(graphId: string): boolean {
    return this.findNode(graphId)?.settings.excludeFromLearning === true
  }

  /**
   * settings.excludeFromScheduling marks a non-deferrable appliance (a hob, an
   * oven). One that isn't learned has no profile to place, so excluding it from
   * learning excludes it from scheduling too.
   */
  isExcludedFromScheduling(graphId: string): boolean {
    return this.findNode(graphId)?.settings.excludeFromScheduling === true || this.isExcludedFromLearning(graphId)
  }

  /**
   * Matter appliance devices linked to appliance nodes: settings.device =
   * {nodeId, endpointId, deviceType, label}. The meter (settings.nodeId /
   * endpointId) stays the source of power; the link adds operational state,
   * program and phase.
   */
  applianceLinks(): { graphId: string; nodeId: number; endpointId: number; deviceType: number }[] {
    const out: { graphId: string; nodeId: number; endpointId: number; deviceType: number }[] = []
    for (const n of this.#nodes) {
      const d = n.settings.device as Record<string, unknown> | undefined
      if (!d || typeof d !== 'object') continue
      if (typeof d.nodeId !== 'number' || typeof d.endpointId !== 'number') continue
      if (!isSafeToken(n.id)) continue
      out.push({ graphId: n.id, nodeId: d.nodeId, endpointId: d.endpointId, deviceType: typeof d.deviceType === 'number' ? d.deviceType : 0 })
    }
    return out
  }

  /** The Matter node/endpoint wired to the CU's `tariff` handle, if any. */
  tariffSource(): { nodeId: number; endpointId: number } | undefined {
    let tariffId: string | undefined
    for (const e of this.#edges) {
      if (e.target === CONSUMER_UNIT_ID && e.targetHandle === 'tariff') {
        tariffId = e.source
        break
      }
      if (e.source === CONSUMER_UNIT_ID && e.sourceHandle === 'tariff') {
        tariffId = e.target
        break
      }
    }
    if (!tariffId) return undefined
    const s = this.findNode(tariffId)?.settings
    if (typeof s?.nodeId === 'number' && typeof s?.endpointId === 'number') {
      return { nodeId: s.nodeId, endpointId: s.endpointId }
    }
    return undefined
  }

  /**
   * Matter endpoints already claimed by a graph node: as a meter
   * (settings.nodeId/endpointId), or with role "device" as an appliance's linked
   * device (settings.device), so one endpoint can be both an appliance's meter
   * and its device.
   */
  usedEndpoints(role: 'meter' | 'device' = 'meter'): { nodeId: number; endpointId: number }[] {
    const out: { nodeId: number; endpointId: number }[] = []
    for (const n of this.#nodes) {
      const claim = (role === 'device' ? n.settings.device : n.settings) as Record<string, unknown> | undefined
      if (!claim || typeof claim !== 'object') continue
      const nid = claim.nodeId
      const eid = claim.endpointId
      if (typeof nid === 'number' && typeof eid === 'number') out.push({ nodeId: nid, endpointId: eid })
    }
    return out
  }
}
