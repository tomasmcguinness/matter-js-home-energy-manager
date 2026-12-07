// JSON-file implementation of the Storage interfaces.
//
// Layout under <dataDir>:
//   series/<stream>/<YYYY-MM-DD>.ndjson     minute data, one {"t","w"} per line (append-only)
//   hourly/<stream>/<YYYY-MM-DD>.json        hourly rollups, [{"t","w"}]
//   forecast/<kind>/<YYYY-MM-DD>.json        solar | consumption | surplus, [{"t","w"}]
//   models/surplus-model.json                surplus regression
//   models/profile-<graphId>.json            appliance profiles
//   tariff/<tariff|price>/<YYYY-MM-DD>.json  96-slot price days
//   cache/<cost|split>/<YYYY-MM-DD>.json     derived per-day caches
//   config/nodes.json, config/devices.json   topology graph + device registry
//   appliance/state-<graphId>/<YYYY-MM-DD>.ndjson  linked appliance device state per minute
//   appliance/programs-<graphId>.json        an appliance's program catalogue
//   logs/<log>/<YYYY-MM-DD>.ndjson           event logs (subscription diagnostics)
//   state/<name>.json                        small documents (price forecast, OpenADR)
//
// <stream> is the StreamId with ':' replaced by '-' ("node:dishwasher" ->
// "node-dishwasher"), so folders read like the firmware's file prefixes.
// "t" is unix seconds; "w" is watts (mW / 1000, exact to the milliwatt).
//
// Writes of whole files are atomic (temp file + rename); minute data is only
// ever appended, which keeps SD-card / flash wear low on small hosts.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { isSafeToken, isValidDate, localDate } from '../../util/time.js'
import type {
  ApplianceProfile,
  ApplianceStateRecord,
  ApplianceStateStore,
  DocumentStore,
  EventLogStore,
  CacheKind,
  CacheStore,
  ConfigStore,
  DeviceRegistryData,
  ForecastKind,
  ForecastStore,
  Graph,
  ModelStore,
  PowerRecord,
  SeriesStore,
  Storage,
  StoredItem,
  StreamId,
  SurplusModel,
  TariffDay,
  TariffKind,
  TariffStore,
} from '../types.js'

interface WireRecord {
  t: number
  w: number
}

const toWire = (r: PowerRecord): WireRecord => ({ t: r.t, w: r.mw / 1000 })
const fromWire = (r: WireRecord): PowerRecord => ({ t: r.t, mw: Math.round(r.w * 1000) })

function streamDir(stream: StreamId): string {
  const [kind, id] = stream.split(':')
  if (id === undefined) {
    if (!isSafeToken(kind)) throw new Error(`Unsafe stream id: ${stream}`)
    return kind
  }
  if (!isSafeToken(kind) || !isSafeToken(id)) throw new Error(`Unsafe stream id: ${stream}`)
  return `${kind}-${id}`
}

function dirToStream(dir: string): StreamId {
  const i = dir.indexOf('-')
  return i < 0 ? dir : `${dir.slice(0, i)}:${dir.slice(i + 1)}`
}

function checkDate(date: string): void {
  if (!isValidDate(date)) throw new Error(`Invalid date: ${date}`)
}

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}

async function readJson<T>(file: string): Promise<T | null> {
  const text = await readText(file)
  if (text === null) return null
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

async function writeAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await fs.writeFile(tmp, text)
  await fs.rename(tmp, file)
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await writeAtomic(file, JSON.stringify(value))
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

async function walk(dir: string, base: string, out: StoredItem[]): Promise<void> {
  let entries: import('node:fs').Dirent[]
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) await walk(full, base, out)
    else if (e.isFile() && !e.name.endsWith('.tmp')) {
      const st = await fs.stat(full)
      out.push({ name: path.relative(base, full).split(path.sep).join('/'), size: st.size })
    }
  }
}

class JsonSeriesStore implements SeriesStore {
  constructor(private root: string) {}

  private minuteFile(stream: StreamId, date: string): string {
    checkDate(date)
    return path.join(this.root, 'series', streamDir(stream), `${date}.ndjson`)
  }

  private hourlyFile(stream: StreamId, date: string): string {
    checkDate(date)
    return path.join(this.root, 'hourly', streamDir(stream), `${date}.json`)
  }

  async appendMinutes(stream: StreamId, records: PowerRecord[]): Promise<void> {
    const byDate = new Map<string, string[]>()
    for (const r of records) {
      const d = localDate(r.t)
      const lines = byDate.get(d) ?? []
      lines.push(JSON.stringify(toWire(r)))
      byDate.set(d, lines)
    }
    for (const [date, lines] of byDate) {
      const file = this.minuteFile(stream, date)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.appendFile(file, lines.join('\n') + '\n')
    }
  }

  async writeMinutes(stream: StreamId, date: string, records: PowerRecord[]): Promise<void> {
    const body = records.map(r => JSON.stringify(toWire(r))).join('\n')
    await writeAtomic(this.minuteFile(stream, date), body ? body + '\n' : '')
  }

  async readMinutes(stream: StreamId, date: string): Promise<PowerRecord[] | null> {
    const text = await readText(this.minuteFile(stream, date))
    if (text === null) return null
    const out: PowerRecord[] = []
    for (const line of text.split('\n')) {
      if (!line) continue
      try {
        out.push(fromWire(JSON.parse(line) as WireRecord))
      } catch {
        // A torn final line (power cut mid-append) is skipped, like a short fread.
      }
    }
    return out
  }

  async writeHourly(stream: StreamId, date: string, records: PowerRecord[]): Promise<void> {
    await writeJson(this.hourlyFile(stream, date), records.map(toWire))
  }

  async readHourly(stream: StreamId, date: string): Promise<PowerRecord[] | null> {
    const recs = await readJson<WireRecord[]>(this.hourlyFile(stream, date))
    return recs ? recs.map(fromWire) : null
  }

  async listStreams(date: string, prefix?: string): Promise<StreamId[]> {
    checkDate(date)
    const base = path.join(this.root, 'series')
    let dirs: string[]
    try {
      dirs = await fs.readdir(base)
    } catch {
      return []
    }
    const out: StreamId[] = []
    for (const d of dirs) {
      const stream = dirToStream(d)
      if (prefix && !stream.startsWith(prefix)) continue
      if (await exists(path.join(base, d, `${date}.ndjson`))) out.push(stream)
    }
    return out
  }
}

class JsonForecastStore implements ForecastStore {
  constructor(private root: string) {}
  private file(kind: ForecastKind, date: string): string {
    checkDate(date)
    return path.join(this.root, 'forecast', kind, `${date}.json`)
  }
  async write(kind: ForecastKind, date: string, records: PowerRecord[]): Promise<void> {
    await writeJson(this.file(kind, date), records.map(toWire))
  }
  async read(kind: ForecastKind, date: string): Promise<PowerRecord[] | null> {
    const recs = await readJson<WireRecord[]>(this.file(kind, date))
    return recs ? recs.map(fromWire) : null
  }
}

class JsonModelStore implements ModelStore {
  constructor(private root: string) {}
  async getSurplusModel(): Promise<SurplusModel | null> {
    const m = await readJson<SurplusModel>(path.join(this.root, 'models', 'surplus-model.json'))
    return m && m.version === 1 ? m : null
  }
  async putSurplusModel(model: SurplusModel): Promise<void> {
    await writeJson(path.join(this.root, 'models', 'surplus-model.json'), model)
  }
  private profileFile(graphId: string): string {
    if (!isSafeToken(graphId)) throw new Error(`Unsafe graph id: ${graphId}`)
    return path.join(this.root, 'models', `profile-${graphId}.json`)
  }
  async getProfile(graphId: string): Promise<ApplianceProfile | null> {
    if (!isSafeToken(graphId)) return null
    const p = await readJson<ApplianceProfile>(this.profileFile(graphId))
    return p && (p.version === 1 || p.version === 2 || p.version === 3) ? p : null
  }
  async putProfile(graphId: string, profile: ApplianceProfile): Promise<void> {
    await writeJson(this.profileFile(graphId), profile)
  }
}

class JsonTariffStore implements TariffStore {
  constructor(private root: string) {}
  private file(kind: TariffKind, date: string): string {
    checkDate(date)
    return path.join(this.root, 'tariff', kind, `${date}.json`)
  }
  async get(kind: TariffKind, date: string): Promise<TariffDay | null> {
    if (!isValidDate(date)) return null
    const d = await readJson<TariffDay>(this.file(kind, date))
    return d && Array.isArray(d.price) ? d : null
  }
  async put(kind: TariffKind, date: string, day: TariffDay): Promise<void> {
    await writeJson(this.file(kind, date), day)
  }
}

class JsonCacheStore implements CacheStore {
  constructor(private root: string) {}
  private file(kind: CacheKind, date: string): string {
    checkDate(date)
    return path.join(this.root, 'cache', kind, `${date}.json`)
  }
  async get<T>(kind: CacheKind, date: string): Promise<T | null> {
    return readJson<T>(this.file(kind, date))
  }
  async put(kind: CacheKind, date: string, value: unknown): Promise<void> {
    await writeJson(this.file(kind, date), value)
  }
  async delete(kind: CacheKind, date: string): Promise<void> {
    await fs.rm(this.file(kind, date), { force: true })
  }
}

class JsonConfigStore implements ConfigStore {
  constructor(private root: string) {}
  async getGraph(): Promise<Graph | null> {
    return readJson<Graph>(path.join(this.root, 'config', 'nodes.json'))
  }
  async putGraph(graph: Graph): Promise<void> {
    await writeAtomic(path.join(this.root, 'config', 'nodes.json'), JSON.stringify(graph, null, 2))
  }
  async getDevices(): Promise<DeviceRegistryData | null> {
    return readJson<DeviceRegistryData>(path.join(this.root, 'config', 'devices.json'))
  }
  async putDevices(data: DeviceRegistryData): Promise<void> {
    await writeAtomic(path.join(this.root, 'config', 'devices.json'), JSON.stringify(data, null, 2))
  }
}

async function readNdjson<T>(file: string): Promise<T[] | null> {
  const text = await readText(file)
  if (text === null) return null
  const out: T[] = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      out.push(JSON.parse(line) as T)
    } catch {
      // A torn final line (power cut mid-append) is skipped.
    }
  }
  return out
}

async function appendNdjson(file: string, records: unknown[]): Promise<void> {
  if (!records.length) return
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.appendFile(file, records.map(r => JSON.stringify(r)).join('\n') + '\n')
}

function safeId(id: string): string {
  if (!isSafeToken(id)) throw new Error(`Unsafe id: ${id}`)
  return id
}

class JsonApplianceStateStore implements ApplianceStateStore {
  constructor(private root: string) {}
  private stateFile(graphId: string, date: string): string {
    checkDate(date)
    return path.join(this.root, 'appliance', `state-${safeId(graphId)}`, `${date}.ndjson`)
  }
  private programsFile(graphId: string): string {
    return path.join(this.root, 'appliance', `programs-${safeId(graphId)}.json`)
  }
  async appendState(graphId: string, records: ApplianceStateRecord[]): Promise<void> {
    const byDate = new Map<string, ApplianceStateRecord[]>()
    for (const r of records) {
      const d = localDate(r.t)
      byDate.set(d, [...(byDate.get(d) ?? []), r])
    }
    for (const [date, recs] of byDate) await appendNdjson(this.stateFile(graphId, date), recs)
  }
  async readState(graphId: string, date: string): Promise<ApplianceStateRecord[] | null> {
    if (!isSafeToken(graphId) || !isValidDate(date)) return null
    return readNdjson<ApplianceStateRecord>(this.stateFile(graphId, date))
  }
  async getPrograms(graphId: string): Promise<string[]> {
    if (!isSafeToken(graphId)) return []
    const labels = await readJson<unknown[]>(this.programsFile(graphId))
    return Array.isArray(labels) ? labels.map(l => (typeof l === 'string' ? l : '')) : []
  }
  async putPrograms(graphId: string, labels: string[]): Promise<void> {
    await writeJson(this.programsFile(graphId), labels)
  }
}

class JsonEventLogStore implements EventLogStore {
  constructor(private root: string) {}
  private file(log: string, date: string): string {
    checkDate(date)
    return path.join(this.root, 'logs', safeId(log), `${date}.ndjson`)
  }
  async append(log: string, date: string, records: unknown[]): Promise<void> {
    await appendNdjson(this.file(log, date), records)
  }
  async read<T>(log: string, date: string): Promise<T[] | null> {
    if (!isSafeToken(log) || !isValidDate(date)) return null
    return readNdjson<T>(this.file(log, date))
  }
}

class JsonDocumentStore implements DocumentStore {
  constructor(private root: string) {}
  private file(name: string): string {
    return path.join(this.root, 'state', `${safeId(name)}.json`)
  }
  async get<T>(name: string): Promise<T | null> {
    if (!isSafeToken(name)) return null
    return readJson<T>(this.file(name))
  }
  async put(name: string, value: unknown): Promise<void> {
    await writeJson(this.file(name), value)
  }
}

/** Top-level folders this store owns (the Matter fabric store lives beside them). */
const OWNED_DIRS = ['series', 'hourly', 'forecast', 'models', 'tariff', 'cache', 'config', 'appliance', 'logs', 'state']

export class JsonFileStorage implements Storage {
  readonly series: SeriesStore
  readonly forecasts: ForecastStore
  readonly models: ModelStore
  readonly tariffs: TariffStore
  readonly caches: CacheStore
  readonly config: ConfigStore
  readonly appliances: ApplianceStateStore
  readonly events: EventLogStore
  readonly documents: DocumentStore

  constructor(readonly root: string) {
    this.series = new JsonSeriesStore(root)
    this.forecasts = new JsonForecastStore(root)
    this.models = new JsonModelStore(root)
    this.tariffs = new JsonTariffStore(root)
    this.caches = new JsonCacheStore(root)
    this.config = new JsonConfigStore(root)
    this.appliances = new JsonApplianceStateStore(root)
    this.events = new JsonEventLogStore(root)
    this.documents = new JsonDocumentStore(root)
  }

  describe(): string {
    return `JSON files in ${this.root}`
  }

  async list(filter: { prefix?: string; date?: string; limit?: number } = {}): Promise<StoredItem[]> {
    const out: StoredItem[] = []
    for (const d of OWNED_DIRS) await walk(path.join(this.root, d), this.root, out)
    const limit = filter.limit ?? Infinity
    return out
      .filter(i => !filter.prefix || i.name.startsWith(filter.prefix))
      .filter(i => !filter.date || i.name.includes(filter.date))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, limit)
  }

  async readItem(name: string): Promise<string | null> {
    const full = path.resolve(this.root, name)
    if (!full.startsWith(path.resolve(this.root) + path.sep)) return null
    const top = path.relative(this.root, full).split(path.sep)[0]
    if (!OWNED_DIRS.includes(top)) return null
    return readText(full)
  }

  async wipe(): Promise<void> {
    for (const d of OWNED_DIRS) await fs.rm(path.join(this.root, d), { recursive: true, force: true })
  }
}
