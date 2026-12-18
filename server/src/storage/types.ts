// Storage interfaces: the single seam between the HEMS domain logic and
// persistence. Domain code only ever talks to these interfaces, never to the
// filesystem, so the JSON-file implementation (storage/json) can be swapped for
// a database (SQLite, Postgres, InfluxDB, ...) by writing another implementation
// of `Storage` and returning it from `createStorage()` in storage/index.ts.
//
// All methods are async so a networked backend fits without changing callers.

/** One sample: unix seconds + power in milliwatts (raw Matter sign: + = into the node). */
export interface PowerRecord {
  t: number
  mw: number
}

/**
 * Time-series stream identifiers. Minute and hourly data are kept per local day.
 *   "grid"         – the grid connection meter (+ = import)
 *   "node:<id>"    – any other metered topology node, keyed by stable graph id
 *   "soc:<id>"     – battery state of charge; `mw` holds half-percent (0..200)
 */
export type StreamId = string

export const GRID_STREAM: StreamId = 'grid'
export const nodeStream = (graphId: string): StreamId => `node:${graphId}`
export const socStream = (graphId: string): StreamId => `soc:${graphId}`

export interface SeriesStore {
  /** Append minute records (any dates; each lands in its own local day). */
  appendMinutes(stream: StreamId, records: PowerRecord[]): Promise<void>
  /** Replace a whole day of minute records (sample data generator, importer). */
  writeMinutes(stream: StreamId, date: string, records: PowerRecord[]): Promise<void>
  /** Minute records for a day in append order, or null if the day has no data. */
  readMinutes(stream: StreamId, date: string): Promise<PowerRecord[] | null>
  writeHourly(stream: StreamId, date: string, records: PowerRecord[]): Promise<void>
  readHourly(stream: StreamId, date: string): Promise<PowerRecord[] | null>
  /** Streams with minute data on `date`, optionally filtered by prefix (e.g. "node:"). */
  listStreams(date: string, prefix?: string): Promise<StreamId[]>
}

export type ForecastKind = 'solar' | 'consumption' | 'surplus'

export interface ForecastStore {
  /** Hourly forecast (one record per hour start) for a local day. */
  write(kind: ForecastKind, date: string, records: PowerRecord[]): Promise<void>
  read(kind: ForecastKind, date: string): Promise<PowerRecord[] | null>
}

/** Per-hour slope + per-(hour, day-of-week) intercept surplus regression. */
export interface SurplusModel {
  version: 1
  usableDays: number
  trainedUnix: number
  /** a[h]: per-hour slope (surplus mW per forecast mW). */
  a: number[]
  /** b[h][dow]: intercept in mW. */
  b: number[][]
  /** n[h][dow]: samples behind each intercept. */
  n: number[][]
}

/** Stats for one program of an appliance linked to a Matter appliance device. */
export interface ApplianceProgramProfile {
  /** The appliance's program catalogue id (see ApplianceStateStore). */
  programId: number
  runs: number
  avgPowerMw: number
  stdPowerMw: number
  avgLenMin: number
  stdLenMin: number
  avgEnergyMwh: number
  /** Cycles on each weekday, by tm_wday (0 = Sunday). */
  dowRuns: number[]
}

/**
 * Learned per-appliance usage profile (all power in mW). Version 1 has no
 * weekday or program stats; version 2 adds the dow_* arrays; version 3 the
 * per-program stats (most runs first). Older versions load with those empty.
 */
export interface ApplianceProfile {
  version: 1 | 2 | 3
  windowDays: number
  trainedUnix: number
  standbyMw: number
  avgProgramPowerMw: number
  stdProgramPowerMw: number
  avgProgramLenMin: number
  stdProgramLenMin: number
  programCount: number
  daysWithData: number
  /** Days of each weekday (tm_wday) that had any minute records. */
  dowDays?: number[]
  /** Cycles detected on each weekday. */
  dowRuns?: number[]
  /** Energy drawn by those cycles, mWh. */
  dowEnergyMwh?: number[]
  programs?: ApplianceProgramProfile[]
}

export interface ModelStore {
  getSurplusModel(): Promise<SurplusModel | null>
  putSurplusModel(model: SurplusModel): Promise<void>
  getProfile(graphId: string): Promise<ApplianceProfile | null>
  putProfile(graphId: string, profile: ApplianceProfile): Promise<void>
}

export const TARIFF_SLOTS = 96
export const TARIFF_SLOT_MINUTES = 15

/**
 * A day of 96 x 15-minute prices. Prices are Matter `money`: currency units x 10^decimals.
 * `null` marks a slot with no resolvable price.
 */
export interface TariffDay {
  version: 1
  currency: number // ISO 4217 numeric, 0 if unknown
  decimals: number
  unit: number // 0 = kWh, 1 = kVAh
  price: (number | null)[]
}

/** "tariff" = resolved Commodity Tariff schedule; "price" = recorded Commodity Price. */
export type TariffKind = 'tariff' | 'price'

export interface TariffStore {
  get(kind: TariffKind, date: string): Promise<TariffDay | null>
  put(kind: TariffKind, date: string, day: TariffDay): Promise<void>
}

/** Derived per-day caches (rebuildable from raw data). */
export type CacheKind = 'cost' | 'split'

export interface CacheStore {
  get<T = unknown>(kind: CacheKind, date: string): Promise<T | null>
  put(kind: CacheKind, date: string, value: unknown): Promise<void>
  delete(kind: CacheKind, date: string): Promise<void>
}

export interface GraphNode {
  id: string
  x: number
  y: number
  settings: Record<string, unknown>
}

export interface GraphEdge {
  id: string
  source: string
  target: string
  sourceHandle?: string
  targetHandle?: string
}

export interface Graph {
  nodes: GraphNode[]
  edges: GraphEdge[]
}

/** One entry of the Descriptor TagList (Matter SemanticTagStruct). */
export interface SemanticTag {
  /** Vendor id of a manufacturer-specific namespace; absent for a standard one. */
  mfgCode?: number
  namespaceId: number
  tag: number
  label?: string
}

export interface DeviceEndpoint {
  endpointId: number
  parentEndpointId?: number
  label: string
  included: boolean
  hasDem: boolean
  deviceTypes: number[]
  parts: number[]
  /** Descriptor TagList; absent when the endpoint has none (or predates tag reading). */
  tags?: SemanticTag[]
}

export interface DeviceRecord {
  nodeId: number
  vendorName: string
  productName: string
  name: string
  endpoints: DeviceEndpoint[]
}

export interface DeviceRegistryData {
  nextNodeId: number
  devices: DeviceRecord[]
}

export interface ConfigStore {
  getGraph(): Promise<Graph | null>
  putGraph(graph: Graph): Promise<void>
  getDevices(): Promise<DeviceRegistryData | null>
  putDevices(data: DeviceRegistryData): Promise<void>
}

/**
 * One minute of a linked appliance device's state. Enum values are Matter's;
 * APPLIANCE_UNKNOWN marks one not known.
 */
export interface ApplianceStateRecord {
  t: number // unix seconds of the minute
  op: number // OperationalStateEnum
  program: number // catalogue id
  phase: number // index into the device's PhaseList
  reachable: boolean
}

export const APPLIANCE_UNKNOWN = 0xff

/**
 * State history of the Matter appliance devices linked to appliance nodes, and
 * each appliance's program catalogue: the labels its programs have been seen
 * under, whose index is the program id (stable for the life of the graph node).
 */
export interface ApplianceStateStore {
  appendState(graphId: string, records: ApplianceStateRecord[]): Promise<void>
  /** A day of state records in append order, or null if the day has none. */
  readState(graphId: string, date: string): Promise<ApplianceStateRecord[] | null>
  getPrograms(graphId: string): Promise<string[]>
  putPrograms(graphId: string, labels: string[]): Promise<void>
}

/** Append-only per-day event logs (subscription diagnostics). */
export interface EventLogStore {
  append(log: string, date: string, records: unknown[]): Promise<void>
  read<T = unknown>(log: string, date: string): Promise<T[] | null>
}

/** Small named JSON documents: settings and state that outlive a restart. */
export interface DocumentStore {
  get<T = unknown>(name: string): Promise<T | null>
  put(name: string, value: unknown): Promise<void>
}

/** Diagnostic listing of persisted items (files, rows, ...). */
export interface StoredItem {
  name: string
  size: number
}

export interface Storage {
  series: SeriesStore
  forecasts: ForecastStore
  models: ModelStore
  tariffs: TariffStore
  caches: CacheStore
  config: ConfigStore
  appliances: ApplianceStateStore
  events: EventLogStore
  documents: DocumentStore
  /** Human-readable description of where data lives (for logs and diagnostics). */
  describe(): string
  /** Enumerate stored items for debugging (optionally filtered). */
  list(filter?: { prefix?: string; date?: string; limit?: number }): Promise<StoredItem[]>
  /** Raw content of one stored item, by the name `list` returned. */
  readItem(name: string): Promise<string | null>
  /** Delete everything (factory reset). */
  wipe(): Promise<void>
}
