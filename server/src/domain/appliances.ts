// Appliance profile learning and the surplus scheduler — ports of
// appliance_profile.c and scheduler.c.

import type { ApplianceProfile, Storage } from '../storage/types.js'
import { nodeStream } from '../storage/types.js'
import { addDays, isSafeToken, isValidDate, nowUnix, today } from '../util/time.js'
import type { Topology } from './topology.js'

// Standby estimation: modal 5 W band of a 0..2000 W histogram.
const STANDBY_BIN_W = 5
const STANDBY_MAX_W = 2000
const STANDBY_NBINS = STANDBY_MAX_W / STANDBY_BIN_W

// Cycle detection (hysteresis + gap tolerance), relative to learned standby.
const ON_MARGIN_MW = 30 * 1000
const OFF_MARGIN_MW = 15 * 1000
const ON_REL_NUM = 3
const ON_REL_DEN = 10
const GAP_TOLERANCE_MIN = 5
const MIN_CYCLE_MIN = 5

export const PROFILE_WINDOW_DAYS = 30

interface CycleStats {
  count: number
  sumPow: number
  sumsqPow: number
  sumLen: number
  sumsqLen: number
}

function recordCycle(st: CycleStats, cycSumMw: number, cycLen: number): void {
  if (cycLen < MIN_CYCLE_MIN) return
  const meanPow = cycSumMw / cycLen
  st.count++
  st.sumPow += meanPow
  st.sumsqPow += meanPow * meanPow
  st.sumLen += cycLen
  st.sumsqLen += cycLen * cycLen
}

/** Walk one day's minute powers in order and accumulate detected cycles. */
export function scanDay(powers: number[], onThreshold: number, offThreshold: number, st: CycleStats): void {
  let inCycle = false
  let cycSum = 0
  let cycLen = 0
  let pendSum = 0
  let pendLen = 0
  let gap = 0
  for (const p of powers) {
    if (!inCycle) {
      if (p >= onThreshold) {
        inCycle = true
        cycSum = p
        cycLen = 1
        pendSum = 0
        pendLen = 0
        gap = 0
      }
      continue
    }
    if (p >= offThreshold) {
      cycSum += pendSum + p
      cycLen += pendLen + 1
      pendSum = 0
      pendLen = 0
      gap = 0
    } else {
      gap++
      if (gap > GAP_TOLERANCE_MIN) {
        recordCycle(st, cycSum, cycLen)
        inCycle = false
        cycSum = 0
        cycLen = 0
        pendSum = 0
        pendLen = 0
        gap = 0
      } else {
        pendSum += p
        pendLen++
      }
    }
  }
  if (inCycle) recordCycle(st, cycSum, cycLen)
}

/** Learn standby, program power and program length from `windowDays` of history. Returns cycle count. */
export async function trainApplianceProfile(storage: Storage, graphId: string, windowDays = PROFILE_WINDOW_DAYS): Promise<number> {
  if (!isSafeToken(graphId)) return 0
  const now = nowUnix()
  const base = today()
  const days: number[][] = []
  for (let d = 1; d <= windowDays; d++) {
    const recs = await storage.series.readMinutes(nodeStream(graphId), addDays(base, -d))
    if (recs) days.push(recs.map(r => r.mw))
  }

  // Pass 1: standby histogram and peak.
  const hist = new Array<number>(STANDBY_NBINS).fill(0)
  let peak = 0
  for (const day of days) {
    for (const p of day) {
      if (p > peak) peak = p
      let bin = p <= 0 ? 0 : Math.trunc(Math.trunc(p / 1000) / STANDBY_BIN_W)
      if (bin < 0) bin = 0
      if (bin >= STANDBY_NBINS) bin = STANDBY_NBINS - 1
      hist[bin]++
    }
  }
  let mode = 0
  for (let b = 1; b < STANDBY_NBINS; b++) if (hist[b] > hist[mode]) mode = b
  const standby = mode === 0 ? 0 : (mode * STANDBY_BIN_W + Math.trunc(STANDBY_BIN_W / 2)) * 1000

  const rel = Math.trunc(((peak - standby) * ON_REL_NUM) / ON_REL_DEN)
  const onThreshold = standby + Math.max(ON_MARGIN_MW, rel)
  const offThreshold = standby + OFF_MARGIN_MW

  // Pass 2: cycles day by day.
  const st: CycleStats = { count: 0, sumPow: 0, sumsqPow: 0, sumLen: 0, sumsqLen: 0 }
  let daysWithData = 0
  for (const day of days) {
    scanDay(day, onThreshold, offThreshold, st)
    if (day.length > 0) daysWithData++
  }

  const prof: ApplianceProfile = {
    version: 1,
    windowDays,
    trainedUnix: now,
    standbyMw: standby,
    avgProgramPowerMw: 0,
    stdProgramPowerMw: 0,
    avgProgramLenMin: 0,
    stdProgramLenMin: 0,
    programCount: st.count,
    daysWithData,
  }
  if (st.count > 0) {
    const meanPow = st.sumPow / st.count
    const varPow = st.sumsqPow / st.count - meanPow * meanPow
    const meanLen = st.sumLen / st.count
    const varLen = st.sumsqLen / st.count - meanLen * meanLen
    prof.avgProgramPowerMw = Math.round(meanPow)
    prof.stdProgramPowerMw = Math.round(Math.sqrt(Math.max(varPow, 0)))
    prof.avgProgramLenMin = Math.round(meanLen)
    prof.stdProgramLenMin = Math.round(Math.sqrt(Math.max(varLen, 0)))
  }
  await storage.models.putProfile(graphId, prof)
  return st.count
}

export async function trainAllApplianceProfiles(storage: Storage, topology: Topology, windowDays = PROFILE_WINDOW_DAYS): Promise<void> {
  for (const a of topology.appliances()) await trainApplianceProfile(storage, a.graphId, windowDays)
}

export async function applianceProfileJson(storage: Storage, graphId: string) {
  const p = isSafeToken(graphId) ? await storage.models.getProfile(graphId) : null
  if (!p) return isSafeToken(graphId) ? { graph_id: graphId, trained: false } : { trained: false }
  return {
    graph_id: graphId,
    trained: true,
    standby_w: p.standbyMw / 1000,
    avg_program_power_w: p.avgProgramPowerMw / 1000,
    std_program_power_w: p.stdProgramPowerMw / 1000,
    avg_program_len_min: p.avgProgramLenMin,
    std_program_len_min: p.stdProgramLenMin,
    program_count: p.programCount,
    days_with_data: p.daysWithData,
    trained_unix: p.trainedUnix,
    window_days: p.windowDays,
  }
}

export async function allApplianceProfilesJson(storage: Storage, topology: Topology) {
  const appliances = []
  for (const a of topology.appliances()) appliances.push(await applianceProfileJson(storage, a.graphId))
  return { appliances }
}

// ---- Scheduler -------------------------------------------------------------------------

const SCHED_HOURS = 24
export const SCHEDULER_MAX_RUNS = 16

export interface ScheduledRun {
  graph_id: string
  name: string
  schedulable: boolean
  start_hour: number
  duration_hours: number
  avg_power_w: number
  energy_wh: number
  self_consumption_wh: number
}

const f32 = Math.fround

/**
 * Slide each appliance's learned run (constant average power for
 * ceil(len/60) hours) over the day's hourly surplus, placing the largest
 * energy first and subtracting each placement. Null when the surplus forecast
 * is missing.
 */
export async function computeSchedule(storage: Storage, topology: Topology, date: string): Promise<ScheduledRun[] | null> {
  if (!isValidDate(date)) return null
  const recs = await storage.forecasts.read('surplus', date)
  if (!recs || recs.length === 0) return null
  const surplus = new Array<number>(SCHED_HOURS).fill(0)
  recs.slice(0, SCHED_HOURS).forEach((r, i) => (surplus[i] = f32(r.mw / 1000)))
  const remaining = surplus.map(s => (s > 0 ? s : 0))

  const runs: ScheduledRun[] = []
  for (const a of topology.appliances().slice(0, SCHEDULER_MAX_RUNS)) {
    if (topology.isExcludedFromScheduling(a.graphId)) continue
    const r: ScheduledRun = {
      graph_id: a.graphId,
      name: a.name,
      schedulable: false,
      start_hour: -1,
      duration_hours: 0,
      avg_power_w: 0,
      energy_wh: 0,
      self_consumption_wh: 0,
    }
    const p = await storage.models.getProfile(a.graphId)
    if (p && p.programCount > 0 && p.avgProgramPowerMw > 0) {
      const dur = Math.min(Math.max(Math.trunc((p.avgProgramLenMin + 59) / 60), 1), SCHED_HOURS)
      r.duration_hours = dur
      r.avg_power_w = f32(p.avgProgramPowerMw / 1000)
      r.energy_wh = f32(r.avg_power_w * dur)
      r.schedulable = true
    }
    runs.push(r)
  }

  // Largest energy first; stable for ties (enumeration order).
  const order = runs.filter(r => r.duration_hours > 0).sort((x, y) => y.energy_wh - x.energy_wh)
  for (const r of order) {
    let bestScore = 0
    let bestS = -1
    for (let s = 0; s + r.duration_hours <= SCHED_HOURS; s++) {
      let score = 0
      for (let i = 0; i < r.duration_hours; i++) score = f32(score + Math.min(r.avg_power_w, remaining[s + i]))
      if (score > bestScore) {
        bestScore = score
        bestS = s
      }
    }
    if (bestS >= 0) {
      r.start_hour = bestS
      r.self_consumption_wh = bestScore
      for (let i = 0; i < r.duration_hours; i++) {
        remaining[bestS + i] = f32(remaining[bestS + i] - Math.min(r.avg_power_w, remaining[bestS + i]))
      }
    }
  }

  // Chronological; unplaced runs last, keeping enumeration order.
  const key = (r: ScheduledRun) => (r.start_hour >= 0 ? r.start_hour : SCHED_HOURS)
  return runs.map((r, i) => ({ r, i })).sort((a, b) => key(a.r) - key(b.r) || a.i - b.i).map(x => x.r)
}

export async function scheduleJson(storage: Storage, topology: Topology, date: string) {
  const runs = await computeSchedule(storage, topology, date)
  return { date, surplus_available: runs !== null, runs: runs ?? [] }
}
