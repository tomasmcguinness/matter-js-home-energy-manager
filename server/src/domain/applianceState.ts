// Live state of the Matter appliance devices linked to appliance nodes (port of
// appliance_state.cpp).
//
// An appliance node is metered by its settings.nodeId/endpointId (an Electrical
// Sensor). It may also carry settings.device = {nodeId, endpointId, deviceType,
// label}: a commissioned Dishwasher (0x0075) or Laundry Washer (0x0073)
// endpoint, e.g. a bridged appliance. The link adds what a meter can't see: the
// operational state, the selected program (the Dishwasher / Laundry Washer Mode)
// and the phase. The meter stays the source of power.
//
// Programs are keyed by a per-appliance catalogue the HEM owns, not by the
// device's mode value: a bridge may renumber its modes when the appliance's list
// of available programs changes. A label seen for the first time is appended;
// its index is the program id, stable for the life of the graph node.
//
// matter.js subscribes to every attribute of a commissioned peer, so unlike the
// firmware there is no per-link subscription to manage: linking a device only
// changes which reports are interpreted here.

import type { ApplianceStateRecord, Storage } from '../storage/types.js'
import { APPLIANCE_UNKNOWN } from '../storage/types.js'
import { nowUnix } from '../util/time.js'
import type { Topology } from './topology.js'
import type { ValueCache } from './valueCache.js'
import { log } from '../util/log.js'

export { APPLIANCE_UNKNOWN }

export const DT_DISHWASHER = 0x0075
export const DT_LAUNDRY_WASHER = 0x0073

export const OPERATIONAL_STATE_CLUSTER = 0x0060
export const OPSTATE_ATTR_PHASE_LIST = 0x0000
export const OPSTATE_ATTR_CURRENT_PHASE = 0x0001
export const OPSTATE_ATTR_COUNTDOWN = 0x0002
export const OPSTATE_ATTR_OPERATIONAL_STATE = 0x0004
export const DISHWASHER_MODE_CLUSTER = 0x0059
export const LAUNDRY_WASHER_MODE_CLUSTER = 0x0051
export const MODE_ATTR_CURRENT_MODE = 0x0001

// Matter OperationalStateEnum values the HEM interprets.
export const OP_STOPPED = 0x00
export const OP_RUNNING = 0x01
export const OP_PAUSED = 0x02
export const OP_ERROR = 0x03

export const APPLIANCE_PROGRAM_MAX = 16
const LABEL_LEN = 31 // the firmware keeps 32-byte, NUL-terminated labels
export const MAX_LINKS = 8

/** matter.js behavior ids of the clusters a linked device is read through. */
export const APPLIANCE_BEHAVIORS = ['operationalState', 'dishwasherMode', 'laundryWasherMode', 'bridgedDeviceBasicInformation']

function modeBehaviorFor(deviceType: number): string | undefined {
  if (deviceType === DT_DISHWASHER) return 'dishwasherMode'
  if (deviceType === DT_LAUNDRY_WASHER) return 'laundryWasherMode'
  return undefined
}

function modeClusterFor(deviceType: number): number {
  if (deviceType === DT_DISHWASHER) return DISHWASHER_MODE_CLUSTER
  if (deviceType === DT_LAUNDRY_WASHER) return LAUNDRY_WASHER_MODE_CLUSTER
  return 0
}

export interface ApplianceLive {
  nodeId: number
  endpointId: number
  deviceType: number
  reachable: boolean
  opState: number // APPLIANCE_UNKNOWN until reported
  programId: number // catalogue id of the current mode
  program: string // "" if unknown
  phase: number // APPLIANCE_UNKNOWN if null
  phaseName: string
  countdownS: number // -1 if null
  lastReportUnix: number // 0 if nothing reported yet
}

interface Link {
  graphId: string
  nodeId: number
  endpointId: number
  deviceType: number
  opState: number
  phase: number
  countdownS: number
  hasMode: boolean
  currentMode: number
  bridgedReachable: boolean // only bridges report it
  phases: string[]
  modes: { mode: number; label: string }[]
  lastReport: number
  catalogue: string[]
  catalogueDirty: boolean
}

const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : undefined)
const label = (v: unknown) => (typeof v === 'string' ? v.slice(0, LABEL_LEN) : '')

export class ApplianceStateService {
  #links: Link[] = []

  constructor(
    private storage: Storage,
    private topology: Topology,
    private values: ValueCache,
    /** Whether the Matter node currently has a live subscription. */
    private isConnected: (nodeId: number) => boolean = () => false,
  ) {}

  setConnectivity(fn: (nodeId: number) => boolean): void {
    this.isConnected = fn
  }

  /**
   * Re-read the links from the topology graph. A link that is unchanged keeps
   * what its device has reported so far; a new one loads its catalogue.
   * Returns the Matter nodes whose set of linked endpoints changed.
   */
  async refreshLinks(): Promise<number[]> {
    const next: Link[] = []
    for (const l of this.topology.applianceLinks()) {
      if (next.length >= MAX_LINKS) {
        log.warn('appliance', `More than ${MAX_LINKS} linked appliances; ignoring ${l.graphId}`)
        continue
      }
      next.push({
        ...l,
        opState: APPLIANCE_UNKNOWN,
        phase: APPLIANCE_UNKNOWN,
        countdownS: -1,
        hasMode: false,
        currentMode: 0,
        bridgedReachable: true,
        phases: [],
        modes: [],
        lastReport: 0,
        catalogue: [],
        catalogueDirty: false,
      })
    }

    const changed = new Set<number>()
    for (let i = 0; i < next.length; i++) {
      const l = next[i]
      const old = this.#links.find(o => o.graphId === l.graphId && o.nodeId === l.nodeId && o.endpointId === l.endpointId)
      if (old) {
        old.deviceType = l.deviceType
        next[i] = old
      } else {
        l.catalogue = await this.storage.appliances.getPrograms(l.graphId)
        changed.add(l.nodeId)
      }
    }
    for (const old of this.#links) {
      if (!next.some(l => l.nodeId === old.nodeId && l.endpointId === old.endpointId)) changed.add(old.nodeId)
    }
    this.#links = next
    if (changed.size) log.info('appliance', `${next.length} linked appliance device(s)`)
    return [...changed]
  }

  /** The Matter nodes that carry at least one linked appliance endpoint. */
  linkedNodes(): number[] {
    return [...new Set(this.#links.map(l => l.nodeId))]
  }

  isLinked(nodeId: number, endpointId: number): boolean {
    return this.#links.some(l => l.nodeId === nodeId && l.endpointId === endpointId)
  }

  private reachable(l: Link): boolean {
    return l.bridgedReachable && this.isConnected(l.nodeId)
  }

  /** Catalogue id of the device's current mode, appending its label if it is new. */
  private currentProgramId(l: Link): number {
    if (!l.hasMode) return APPLIANCE_UNKNOWN
    const name = l.modes.find(m => m.mode === l.currentMode)?.label
    if (!name) return APPLIANCE_UNKNOWN
    const i = l.catalogue.indexOf(name)
    if (i >= 0) return i
    if (l.catalogue.length >= APPLIANCE_PROGRAM_MAX) return APPLIANCE_UNKNOWN
    l.catalogue.push(name)
    l.catalogueDirty = true // written by the next log tick
    log.info('appliance', `${l.graphId}: new program "${name}" is id ${l.catalogue.length - 1}`)
    return l.catalogue.length - 1
  }

  /** Live state of the device linked to an appliance node, or undefined if it has none. */
  get(graphId: string): ApplianceLive | undefined {
    const l = this.#links.find(x => x.graphId === graphId)
    if (!l) return undefined
    const programId = this.currentProgramId(l)
    return {
      nodeId: l.nodeId,
      endpointId: l.endpointId,
      deviceType: l.deviceType,
      reachable: this.reachable(l),
      opState: l.opState,
      programId,
      program: programId !== APPLIANCE_UNKNOWN ? l.catalogue[programId] : '',
      phase: l.phase,
      phaseName: l.phase !== APPLIANCE_UNKNOWN && l.phase < l.phases.length ? l.phases[l.phase] : '',
      countdownS: l.countdownS,
      lastReportUnix: l.lastReport,
    }
  }

  /** Label of a catalogue program id, from the live link or, if no longer linked, the stored catalogue. */
  async programName(graphId: string, programId: number): Promise<string | undefined> {
    const l = this.#links.find(x => x.graphId === graphId)
    const catalogue = l ? l.catalogue : await this.storage.appliances.getPrograms(graphId)
    return programId < catalogue.length ? catalogue[programId] : undefined
  }

  /** Append the current state of every linked appliance for the minute just finished. */
  async logMinute(now = nowUnix()): Promise<void> {
    const minute = now - (now % 60) - 60 // matches the power record the same flush writes
    for (const l of this.#links) {
      const reachable = this.reachable(l)
      const rec: ApplianceStateRecord = {
        t: minute,
        op: reachable ? l.opState : APPLIANCE_UNKNOWN,
        program: this.currentProgramId(l),
        phase: reachable ? l.phase : APPLIANCE_UNKNOWN,
        reachable,
      }
      try {
        if (l.catalogueDirty) {
          l.catalogueDirty = false
          await this.storage.appliances.putPrograms(l.graphId, [...l.catalogue])
        }
        await this.storage.appliances.appendState(l.graphId, [rec])
      } catch (e) {
        log.warn('appliance', `Cannot log state for ${l.graphId}: ${(e as Error).message}`)
      }
    }
  }

  /**
   * Feed the latest state of one Operational State, Dishwasher Mode, Laundry
   * Washer Mode or Bridged Device Basic Information behavior. Reports for
   * endpoints that aren't linked are ignored.
   */
  onState(nodeId: number, endpointId: number, behaviorId: string, state: Record<string, unknown>, properties?: string[]): void {
    const l = this.#links.find(x => x.nodeId === nodeId && x.endpointId === endpointId)
    if (!l) return
    const has = (p: string) => (!properties || properties.includes(p)) && p in state
    let known = false

    if (behaviorId === 'operationalState') {
      if (has('operationalState')) {
        const v = num(state.operationalState)
        if (v !== undefined) l.opState = v
        known = true
      }
      if (has('currentPhase')) {
        const v = num(state.currentPhase)
        l.phase = v === undefined ? APPLIANCE_UNKNOWN : v
        known = true
      }
      if (has('countdownTime')) {
        const v = num(state.countdownTime)
        l.countdownS = v === undefined ? -1 : v
        known = true
      }
      if (has('phaseList')) {
        l.phases = Array.isArray(state.phaseList) ? state.phaseList.map(label) : []
        known = true
      }
    } else if (behaviorId === modeBehaviorFor(l.deviceType)) {
      // Dishwasher Mode and Laundry Washer Mode are both Mode Base clusters.
      if (has('supportedModes') && Array.isArray(state.supportedModes)) {
        l.modes = state.supportedModes
          .filter((m): m is Record<string, unknown> => typeof m === 'object' && m !== null)
          .map(m => ({ mode: num(m.mode) ?? -1, label: label(m.label) }))
        known = true
      }
      if (has('currentMode')) {
        const v = num(state.currentMode)
        if (v !== undefined) {
          l.currentMode = v
          l.hasMode = true
        }
        known = true
      }
    } else if (behaviorId === 'bridgedDeviceBasicInformation') {
      if (has('reachable') && typeof state.reachable === 'boolean') {
        l.bridgedReachable = state.reachable
        known = true
      }
    }
    if (!known) return
    l.lastReport = nowUnix()

    // Mirror the integers into the ValueCache so the UI's attribute_batch frame
    // carries live state without a poll.
    const at = l.lastReport
    if (behaviorId === 'operationalState') {
      if (l.opState !== APPLIANCE_UNKNOWN) this.values.set(nodeId, endpointId, OPERATIONAL_STATE_CLUSTER, OPSTATE_ATTR_OPERATIONAL_STATE, l.opState, at)
      if (l.phase !== APPLIANCE_UNKNOWN) this.values.set(nodeId, endpointId, OPERATIONAL_STATE_CLUSTER, OPSTATE_ATTR_CURRENT_PHASE, l.phase, at)
    } else if (l.hasMode && behaviorId === modeBehaviorFor(l.deviceType)) {
      this.values.set(nodeId, endpointId, modeClusterFor(l.deviceType), MODE_ATTR_CURRENT_MODE, l.currentMode, at)
    }
  }
}
