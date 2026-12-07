// Appliance profile learning and the surplus scheduler — ports of
// appliance_profile.c and scheduler.c.
//
// A profile learns standby, program power and length from an appliance's
// metered minutes, split by weekday. An appliance linked to a Matter appliance
// device (see applianceState.ts) also has its cycles bounded by the device's
// Operational State on days its state was logged, and tagged with the program
// it ran, so the scheduler can size a run from one program's profile.

import type { ApplianceProfile, ApplianceProgramProfile, ApplianceStateRecord, Storage } from '../storage/types.js'
import { APPLIANCE_UNKNOWN, nodeStream } from '../storage/types.js'
import { addDays, dayOfWeek, isSafeToken, isValidDate, localMinuteOfDay, nowUnix, today } from '../util/time.js'
import type { Topology } from './topology.js'
import type { ApplianceLive } from './applianceState.js'
import { log } from '../util/log.js'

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
export const APPLIANCE_PROFILE_VERSION = 3
/** Per-program entries kept (most runs first). */
export const APPLIANCE_PROFILE_PROGRAMS = 8
const APPLIANCE_PROGRAM_MAX = 16
const MINUTES_PER_DAY = 1440

// Matter OperationalStateEnum values a cycle runs under.
const OP_RUNNING = 0x01
const OP_PAUSED = 0x02

/** The linked-device view the profiles and the scheduler read (ApplianceStateService). */
export interface ApplianceLiveSource {
  get(graphId: string): ApplianceLive | undefined
  programName(graphId: string, programId: number): Promise<string | undefined>
}

interface CycleStats {
  count: number
  sumPow: number
  sumsqPow: number
  sumLen: number
  sumsqLen: number
  sumEnergyMwh: number
  dowRuns: number[]
  dowEnergyMwh: number[]
}

const newStats = (): CycleStats => ({
  count: 0,
  sumPow: 0,
  sumsqPow: 0,
  sumLen: 0,
  sumsqLen: 0,
  sumEnergyMwh: 0,
  dowRuns: new Array<number>(7).fill(0),
  dowEnergyMwh: new Array<number>(7).fill(0),
})

/** Everything one training run accumulates: all cycles, and the cycles of each catalogue program. */
export interface TrainStats {
  all: CycleStats
  programs: CycleStats[]
}

export const newTrainStats = (): TrainStats => ({
  all: newStats(),
  programs: Array.from({ length: APPLIANCE_PROGRAM_MAX }, newStats),
})

function addCycle(st: CycleStats, wday: number, cycSumMw: number, cycLen: number): void {
  const meanPow = cycSumMw / cycLen
  const energy = cycSumMw / 60 // mW-minutes -> mWh
  st.count++
  st.sumPow += meanPow
  st.sumsqPow += meanPow * meanPow
  st.sumLen += cycLen
  st.sumsqLen += cycLen * cycLen
  st.sumEnergyMwh += energy
  st.dowRuns[wday]++
  st.dowEnergyMwh[wday] += energy
}

function recordCycle(t: TrainStats, wday: number, cycSumMw: number, cycLen: number, programId: number): void {
  if (cycLen < MIN_CYCLE_MIN) return
  addCycle(t.all, wday, cycSumMw, cycLen)
  if (programId < APPLIANCE_PROGRAM_MAX) addCycle(t.programs[programId], wday, cycSumMw, cycLen)
}

function finishStats(st: CycleStats) {
  const meanPow = st.sumPow / st.count
  const varPow = st.sumsqPow / st.count - meanPow * meanPow
  const meanLen = st.sumLen / st.count
  const varLen = st.sumsqLen / st.count - meanLen * meanLen
  return {
    avgPow: Math.round(meanPow),
    stdPow: Math.round(Math.sqrt(Math.max(varPow, 0))),
    avgLen: Math.round(meanLen),
    stdLen: Math.round(Math.sqrt(Math.max(varLen, 0))),
  }
}

/** A day's state log by local minute of day (op / program), or null if the device was never reachable that day. */
export interface DayState {
  op: Uint8Array
  prog: Uint8Array
}

export function loadStateDay(records: ApplianceStateRecord[] | null): DayState | null {
  if (!records) return null
  const st: DayState = { op: new Uint8Array(MINUTES_PER_DAY).fill(APPLIANCE_UNKNOWN), prog: new Uint8Array(MINUTES_PER_DAY).fill(APPLIANCE_UNKNOWN) }
  let usable = false
  for (const r of records) {
    if (!r.reachable || r.op === APPLIANCE_UNKNOWN) continue
    const m = localMinuteOfDay(r.t)
    st.op[m] = r.op
    st.prog[m] = r.program
    usable = true
  }
  return usable ? st : null
}

/**
 * State logged for a power minute. The power and state records of a minute come
 * from the same flush but their timestamps can straddle a minute boundary, so a
 * minute with no state borrows a neighbour's.
 */
function stateIndex(st: DayState, t: number): number {
  const m = localMinuteOfDay(t)
  if (st.op[m] !== APPLIANCE_UNKNOWN) return m
  if (m > 0 && st.op[m - 1] !== APPLIANCE_UNKNOWN) return m - 1
  if (m + 1 < MINUTES_PER_DAY && st.op[m + 1] !== APPLIANCE_UNKNOWN) return m + 1
  return -1
}

/** The program a cycle ran: the one logged for most of its minutes. */
function winningProgram(votes: number[]): number {
  let best = APPLIANCE_UNKNOWN
  let bestVotes = 0
  for (let i = 0; i < APPLIANCE_PROGRAM_MAX; i++) {
    if (votes[i] > bestVotes) {
      bestVotes = votes[i]
      best = i
    }
  }
  return best
}

/**
 * Walk one day's minute records in order and accumulate detected cycles under
 * weekday `wday`. With `state`, a cycle is the stretch the device reports
 * Running or Paused: it ends as soon as the device reports anything else, and
 * minutes with no state are tolerated like low-power minutes; each cycle is
 * tagged with its program. Without it, cycles are found from the power
 * thresholds and carry no program.
 */
export function scanDay(
  records: { t: number; mw: number }[],
  onThreshold: number,
  offThreshold: number,
  t: TrainStats,
  wday = 0,
  state: DayState | null = null,
): void {
  let inCycle = false
  let cycSum = 0
  let cycLen = 0
  let pendSum = 0
  let pendLen = 0
  let gap = 0
  let votes = new Array<number>(APPLIANCE_PROGRAM_MAX).fill(0)

  const endCycle = () => {
    recordCycle(t, wday, cycSum, cycLen, state ? winningProgram(votes) : APPLIANCE_UNKNOWN)
    inCycle = false
    cycSum = cycLen = pendSum = pendLen = gap = 0
    votes = new Array<number>(APPLIANCE_PROGRAM_MAX).fill(0)
  }

  for (const rec of records) {
    const p = rec.mw
    let running: boolean
    let unknown = false
    let program = APPLIANCE_UNKNOWN
    if (state) {
      const m = stateIndex(state, rec.t)
      unknown = m < 0
      running = !unknown && (state.op[m] === OP_RUNNING || state.op[m] === OP_PAUSED)
      if (running) program = state.prog[m]
    } else {
      running = p >= (inCycle ? offThreshold : onThreshold)
    }

    if (!inCycle) {
      if (running) {
        inCycle = true
        cycSum = p
        cycLen = 1
        pendSum = pendLen = gap = 0
        if (program < APPLIANCE_PROGRAM_MAX) votes[program]++
      }
      continue
    }
    if (running) {
      // Still running — fold any tolerated gap minutes back in.
      cycSum += pendSum + p
      cycLen += pendLen + 1
      pendSum = pendLen = gap = 0
      if (program < APPLIANCE_PROGRAM_MAX) votes[program]++
    } else if (state && !unknown) {
      endCycle() // the device says it has stopped
    } else {
      gap++
      if (gap > GAP_TOLERANCE_MIN) endCycle() // trailing gap discarded
      else {
        pendSum += p
        pendLen++
      }
    }
  }
  if (inCycle) endCycle()
}

/** Learn standby, program power and length, by weekday and by program, from `windowDays` of history. Returns cycle count. */
export async function trainApplianceProfile(storage: Storage, graphId: string, windowDays = PROFILE_WINDOW_DAYS): Promise<number> {
  if (!isSafeToken(graphId)) return 0
  const now = nowUnix()
  const base = today()
  const days: { date: string; wday: number; recs: { t: number; mw: number }[] }[] = []
  for (let d = 1; d <= windowDays; d++) {
    const date = addDays(base, -d)
    const recs = await storage.series.readMinutes(nodeStream(graphId), date)
    if (recs) days.push({ date, wday: dayOfWeek(date), recs })
  }

  // Pass 1: standby histogram and peak.
  const hist = new Array<number>(STANDBY_NBINS).fill(0)
  let peak = 0
  for (const day of days) {
    for (const { mw: p } of day.recs) {
      if (p > peak) peak = p
      let bin = p <= 0 ? 0 : Math.trunc(Math.trunc(p / 1000) / STANDBY_BIN_W)
      if (bin < 0) bin = 0
      if (bin >= STANDBY_NBINS) bin = STANDBY_NBINS - 1
      hist[bin]++
    }
  }
  // The top bin holds everything above STANDBY_MAX_W, so it is not a band and
  // cannot be standby: an appliance that mostly runs above it (a heat pump in
  // winter) would otherwise idle at 2 kW.
  let mode = 0
  for (let b = 1; b < STANDBY_NBINS - 1; b++) if (hist[b] > hist[mode]) mode = b
  const standby = mode === 0 ? 0 : (mode * STANDBY_BIN_W + Math.trunc(STANDBY_BIN_W / 2)) * 1000

  const rel = Math.trunc(((peak - standby) * ON_REL_NUM) / ON_REL_DEN)
  const onThreshold = standby + Math.max(ON_MARGIN_MW, rel)
  const offThreshold = standby + OFF_MARGIN_MW

  // Pass 2: cycles day by day, bounded by the linked device's state on days it was logged.
  const t = newTrainStats()
  let daysWithData = 0
  let daysWithState = 0
  const dowDays = new Array<number>(7).fill(0)
  for (const day of days) {
    const state = loadStateDay(await storage.appliances.readState(graphId, day.date))
    scanDay(day.recs, onThreshold, offThreshold, t, day.wday, state)
    if (day.recs.length > 0) {
      daysWithData++
      dowDays[day.wday]++
      if (state) daysWithState++
    }
  }

  const st = t.all
  const prof: ApplianceProfile = {
    version: APPLIANCE_PROFILE_VERSION,
    windowDays,
    trainedUnix: now,
    standbyMw: standby,
    avgProgramPowerMw: 0,
    stdProgramPowerMw: 0,
    avgProgramLenMin: 0,
    stdProgramLenMin: 0,
    programCount: st.count,
    daysWithData,
    dowDays,
    dowRuns: [...st.dowRuns],
    dowEnergyMwh: st.dowEnergyMwh.map(e => Math.round(e)),
    programs: [],
  }
  if (st.count > 0) {
    const f = finishStats(st)
    prof.avgProgramPowerMw = f.avgPow
    prof.stdProgramPowerMw = f.stdPow
    prof.avgProgramLenMin = f.avgLen
    prof.stdProgramLenMin = f.stdLen
  }

  // Keep the programs with the most runs (ties: lowest id).
  const taken = new Array<boolean>(APPLIANCE_PROGRAM_MAX).fill(false)
  while (prof.programs!.length < APPLIANCE_PROFILE_PROGRAMS) {
    let best = -1
    for (let i = 0; i < APPLIANCE_PROGRAM_MAX; i++) {
      if (!taken[i] && t.programs[i].count > 0 && (best < 0 || t.programs[i].count > t.programs[best].count)) best = i
    }
    if (best < 0) break
    taken[best] = true
    const ps = t.programs[best]
    const f = finishStats(ps)
    const pp: ApplianceProgramProfile = {
      programId: best,
      runs: ps.count,
      avgPowerMw: f.avgPow,
      stdPowerMw: f.stdPow,
      avgLenMin: f.avgLen,
      stdLenMin: f.stdLen,
      avgEnergyMwh: Math.round(ps.sumEnergyMwh / ps.count),
      dowRuns: [...ps.dowRuns],
    }
    prof.programs!.push(pp)
  }

  await storage.models.putProfile(graphId, prof)
  log.info(
    'appliance',
    `Profiled ${graphId}: standby ${Math.trunc(standby / 1000)} W, ${st.count} program(s), ${daysWithData} day(s) with data, ` +
      `${daysWithState} with device state, ${prof.programs!.length} distinct program(s)`,
  )
  return st.count
}

/** Train every appliance not excluded from learning (an existing profile of an excluded one is left alone). */
export async function trainAllApplianceProfiles(storage: Storage, topology: Topology, windowDays = PROFILE_WINDOW_DAYS): Promise<void> {
  for (const a of topology.appliances()) {
    if (topology.isExcludedFromLearning(a.graphId)) {
      log.info('appliance', `Skipping ${a.graphId}: excluded from learning`)
      continue
    }
    await trainApplianceProfile(storage, a.graphId, windowDays)
  }
}

/** Name of a catalogue program: from the live link, else the stored catalogue, else "Program N". */
async function programName(storage: Storage, graphId: string, programId: number, live?: ApplianceLiveSource): Promise<string> {
  const name = live ? await live.programName(graphId, programId) : (await storage.appliances.getPrograms(graphId))[programId]
  return name || `Program ${programId}`
}

/** Monday-first index -> tm_wday. */
const wdayOf = (i: number) => (i + 1) % 7

function deviceJson(d: ApplianceLive) {
  return {
    node_id: d.nodeId,
    endpoint_id: d.endpointId,
    device_type: d.deviceType,
    reachable: d.reachable,
    operational_state: d.opState !== APPLIANCE_UNKNOWN ? d.opState : null,
    program_id: d.programId !== APPLIANCE_UNKNOWN ? d.programId : null,
    program: d.program,
    phase: d.phaseName,
    countdown_s: d.countdownS >= 0 ? d.countdownS : null,
  }
}

export async function applianceProfileJson(
  storage: Storage,
  graphId: string,
  opts: { topology?: Topology; live?: ApplianceLiveSource } = {},
) {
  if (!isSafeToken(graphId)) return { trained: false }
  const o: Record<string, unknown> = { graph_id: graphId }
  const device = opts.live?.get(graphId)
  if (device) o.device = deviceJson(device)
  if (opts.topology?.isExcludedFromLearning(graphId)) o.excluded_from_learning = true

  const p = await storage.models.getProfile(graphId)
  if (!p) {
    o.trained = false
    return o
  }
  o.trained = true
  o.standby_w = p.standbyMw / 1000
  o.avg_program_power_w = p.avgProgramPowerMw / 1000
  o.std_program_power_w = p.stdProgramPowerMw / 1000
  o.avg_program_len_min = p.avgProgramLenMin
  o.std_program_len_min = p.stdProgramLenMin
  o.program_count = p.programCount
  o.days_with_data = p.daysWithData
  o.trained_unix = p.trainedUnix
  o.window_days = p.windowDays
  // Monday first; the profile stores the weekdays by tm_wday (0 = Sunday).
  o.weekdays = Array.from({ length: 7 }, (_, i) => {
    const w = wdayOf(i)
    const days = p.dowDays?.[w] ?? 0
    return {
      days,
      runs_per_day: days ? (p.dowRuns?.[w] ?? 0) / days : 0,
      energy_wh_per_day: days ? (p.dowEnergyMwh?.[w] ?? 0) / 1000 / days : 0,
    }
  })
  const programs = []
  for (const pp of (p.programs ?? []).slice(0, APPLIANCE_PROFILE_PROGRAMS)) {
    programs.push({
      id: pp.programId,
      name: await programName(storage, graphId, pp.programId, opts.live),
      runs: pp.runs,
      avg_program_power_w: pp.avgPowerMw / 1000,
      std_program_power_w: pp.stdPowerMw / 1000,
      avg_program_len_min: pp.avgLenMin,
      std_program_len_min: pp.stdLenMin,
      energy_wh: pp.avgEnergyMwh / 1000,
      weekday_runs: Array.from({ length: 7 }, (_, k) => pp.dowRuns[wdayOf(k)] ?? 0),
    })
  }
  o.programs = programs
  return o
}

export async function allApplianceProfilesJson(storage: Storage, topology: Topology, live?: ApplianceLiveSource) {
  const appliances = []
  for (const a of topology.appliances()) appliances.push(await applianceProfileJson(storage, a.graphId, { topology, live }))
  return { appliances }
}

// ---- Scheduler -------------------------------------------------------------------------

const SCHED_HOURS = 24
export const SCHEDULER_MAX_RUNS = 16
/** A program needs this many learned runs before it sizes a run. */
export const MIN_PROGRAM_RUNS = 3

export type ProgramSource = 'selected' | 'weekday' | 'all'

export interface ScheduledRun {
  graph_id: string
  name: string
  schedulable: boolean
  start_hour: number
  duration_hours: number
  avg_power_w: number
  energy_wh: number
  self_consumption_wh: number
  /** Program whose profile sized the run; "" for all cycles. */
  program: string
  program_source: ProgramSource
}

const f32 = Math.fround

/**
 * The program profile to size an appliance's run with, or undefined for the
 * profile across all cycles: what is selected on the machine if `isToday` and it
 * is waiting to be started, otherwise whatever usually runs on this weekday.
 */
export function pickProgram(
  prof: ApplianceProfile,
  wday: number,
  isToday: boolean,
  live: ApplianceLive | undefined,
): { program?: ApplianceProgramProfile; source: ProgramSource } {
  const programs = prof.programs ?? []
  if (!programs.length) return { source: 'all' }

  if (
    isToday &&
    live &&
    live.reachable &&
    live.opState !== OP_RUNNING &&
    live.opState !== OP_PAUSED &&
    live.programId !== APPLIANCE_UNKNOWN
  ) {
    const pp = programs.find(x => x.programId === live.programId)
    if (pp && pp.runs >= MIN_PROGRAM_RUNS && pp.avgPowerMw > 0) return { program: pp, source: 'selected' }
  }

  let best: ApplianceProgramProfile | undefined
  if (wday >= 0) {
    for (const pp of programs) {
      if (pp.runs < MIN_PROGRAM_RUNS || pp.avgPowerMw <= 0 || !pp.dowRuns[wday]) continue
      if (!best || pp.dowRuns[wday] > best.dowRuns[wday]) best = pp
    }
  }
  return best ? { program: best, source: 'weekday' } : { source: 'all' }
}

/**
 * Slide each appliance's learned run (constant average power for
 * ceil(len/60) hours) over the day's hourly surplus, placing the largest
 * energy first and subtracting each placement. Null when the surplus forecast
 * is missing.
 */
export async function computeSchedule(
  storage: Storage,
  topology: Topology,
  date: string,
  live?: ApplianceLiveSource,
): Promise<ScheduledRun[] | null> {
  if (!isValidDate(date)) return null
  const recs = await storage.forecasts.read('surplus', date)
  if (!recs || recs.length === 0) return null
  const surplus = new Array<number>(SCHED_HOURS).fill(0)
  recs.slice(0, SCHED_HOURS).forEach((r, i) => (surplus[i] = f32(r.mw / 1000)))
  const remaining = surplus.map(s => (s > 0 ? s : 0))

  const isToday = date === today()
  const wday = dayOfWeek(date)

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
      program: '',
      program_source: 'all',
    }
    const p = await storage.models.getProfile(a.graphId)
    if (p && p.programCount > 0 && p.avgProgramPowerMw > 0) {
      let lenMin = p.avgProgramLenMin
      let powerMw = p.avgProgramPowerMw
      const pick = pickProgram(p, wday, isToday, live?.get(a.graphId))
      r.program_source = pick.source
      if (pick.program) {
        lenMin = pick.program.avgLenMin
        powerMw = pick.program.avgPowerMw
        r.program = await programName(storage, a.graphId, pick.program.programId, live)
      }
      const dur = Math.min(Math.max(Math.trunc((lenMin + 59) / 60), 1), SCHED_HOURS)
      r.duration_hours = dur
      r.avg_power_w = f32(powerMw / 1000)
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

export async function scheduleJson(storage: Storage, topology: Topology, date: string, live?: ApplianceLiveSource) {
  const runs = await computeSchedule(storage, topology, date, live)
  return { date, surplus_available: runs !== null, runs: runs ?? [] }
}
