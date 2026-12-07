// Import history from the ESP32 firmware's SD card / LittleFS into the JSON
// store.
//
//   npm run import-sd -- <dir> [<dir> ...] [--data <dataDir>] [--overwrite]
//
// Pass the SD card root and (optionally) a LittleFS dump; files are recognised
// by name, so the order does not matter. This copies data only; move the
// Matter fabric itself with `npm run import-fabric`. The graph keeps its node
// ids, so logged history and learned profiles stay attached.

import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { ApplianceProfile, ApplianceStateRecord, PowerRecord, Storage, SurplusModel, TariffDay } from '../storage/types.js'
import { GRID_STREAM, TARIFF_SLOTS, nodeStream, socStream } from '../storage/types.js'

const SURPLUS_MODEL_MAGIC = 0x53524d31 // "SRM1"
const PROFILE_MAGIC = 0x41505231 // "APR1"
const SURPLUS_MODEL_SIZE = 1116
const PROFILE_SIZE = 36
const PROFILE_V2_SIZE = 92 // up to program_entries
const PROFILE_V3_SIZE = 416
const PROGRAM_ENTRY_SIZE = 40
const PRICE_FORECAST_MAGIC = 0x31434650 // "PFC1"
const INT64_MAX = 2n ** 63n - 1n
const TARIFF_HEADER = 8
const INT64_MIN = -(2n ** 63n)

/** power_record_t[]: { uint32 unix_minute; int32 power_mw } little-endian, 8 bytes each. */
export function parsePowerRecords(buf: Buffer): PowerRecord[] {
  const out: PowerRecord[] = []
  for (let off = 0; off + 8 <= buf.length; off += 8) out.push({ t: buf.readUInt32LE(off), mw: buf.readInt32LE(off + 4) })
  return out
}

/** surplus_model_t (surplus_model.h), natural alignment, 1116 bytes. */
export function parseSurplusModel(buf: Buffer): SurplusModel | null {
  if (buf.length < SURPLUS_MODEL_SIZE || buf.readUInt32LE(0) !== SURPLUS_MODEL_MAGIC) return null
  const a: number[] = []
  for (let h = 0; h < 24; h++) a.push(buf.readFloatLE(12 + h * 4))
  const b: number[][] = []
  const n: number[][] = []
  for (let h = 0; h < 24; h++) {
    const br: number[] = []
    const nr: number[] = []
    for (let d = 0; d < 7; d++) {
      br.push(buf.readFloatLE(108 + (h * 7 + d) * 4))
      nr.push(buf.readUInt16LE(780 + (h * 7 + d) * 2))
    }
    b.push(br)
    n.push(nr)
  }
  return { version: 1, usableDays: buf.readUInt16LE(6), trainedUnix: buf.readUInt32LE(8), a, b, n }
}

/**
 * appliance_profile_t (appliance_profile.h), natural alignment: 36 bytes in
 * version 1; version 2 adds the dow_* arrays (92 bytes); version 3 the
 * per-program entries (416 bytes, 40 per program from offset 96).
 */
export function parseApplianceProfile(buf: Buffer): ApplianceProfile | null {
  if (buf.length < PROFILE_SIZE || buf.readUInt32LE(0) !== PROFILE_MAGIC) return null
  const version = buf.readUInt16LE(4)
  const base = parseProfileV1(buf)
  if (version < 2 || buf.length < PROFILE_V2_SIZE) return base
  const u16s = (off: number) => Array.from({ length: 7 }, (_, i) => buf.readUInt16LE(off + i * 2))
  const p: ApplianceProfile = {
    ...base,
    version: 2,
    dowDays: u16s(36),
    dowRuns: u16s(50),
    dowEnergyMwh: Array.from({ length: 7 }, (_, i) => buf.readUInt32LE(64 + i * 4)),
  }
  if (version < 3 || buf.length < PROFILE_V3_SIZE) return p
  const entries = Math.min(buf.readUInt8(92), 8)
  p.version = 3
  p.programs = []
  for (let i = 0; i < entries; i++) {
    const o = 96 + i * PROGRAM_ENTRY_SIZE
    p.programs.push({
      programId: buf.readUInt8(o),
      runs: buf.readUInt16LE(o + 2),
      avgPowerMw: buf.readInt32LE(o + 4),
      stdPowerMw: buf.readInt32LE(o + 8),
      avgLenMin: buf.readUInt32LE(o + 12),
      stdLenMin: buf.readUInt32LE(o + 16),
      avgEnergyMwh: buf.readUInt32LE(o + 20),
      dowRuns: u16s(o + 24),
    })
  }
  return p
}

/** appliance_state_record_t[]: { uint32 unix_minute; uint8 op_state, program_id, phase, flags }, 8 bytes each. */
export function parseApplianceStateRecords(buf: Buffer): ApplianceStateRecord[] {
  const out: ApplianceStateRecord[] = []
  for (let off = 0; off + 8 <= buf.length; off += 8) {
    out.push({
      t: buf.readUInt32LE(off),
      op: buf.readUInt8(off + 4),
      program: buf.readUInt8(off + 5),
      phase: buf.readUInt8(off + 6),
      reachable: (buf.readUInt8(off + 7) & 0x01) !== 0,
    })
  }
  return out
}

/** price-forecast: { u32 magic; u16 currency; u8 decimals; u8 unit } + { i64 start, end (INT64_MAX = open), price }[]. */
export function parsePriceForecast(buf: Buffer) {
  if (buf.length < 8 || buf.readUInt32LE(0) !== PRICE_FORECAST_MAGIC) return null
  const periods: { start: number; end: number | null; price: number }[] = []
  for (let off = 8; off + 24 <= buf.length && periods.length < 1024; off += 24) {
    const end = buf.readBigInt64LE(off + 8)
    periods.push({ start: Number(buf.readBigInt64LE(off)), end: end === INT64_MAX ? null : Number(end), price: Number(buf.readBigInt64LE(off + 16)) })
  }
  return { currency: buf.readUInt16LE(4), decimals: buf.readUInt8(6), unit: buf.readUInt8(7), periods }
}

function parseProfileV1(buf: Buffer): ApplianceProfile {
  return {
    version: 1,
    windowDays: buf.readUInt16LE(6),
    trainedUnix: buf.readUInt32LE(8),
    standbyMw: buf.readInt32LE(12),
    avgProgramPowerMw: buf.readInt32LE(16),
    stdProgramPowerMw: buf.readInt32LE(20),
    avgProgramLenMin: buf.readUInt32LE(24),
    stdProgramLenMin: buf.readUInt32LE(28),
    programCount: buf.readUInt16LE(32),
    daysWithData: buf.readUInt16LE(34),
  }
}

/** tariff-/price- day: { u32 magic; u16 currency; u8 decimals; u8 unit } + int64[96] (INT64_MIN = none). */
export function parseTariffDay(buf: Buffer): TariffDay | null {
  if (buf.length < TARIFF_HEADER + TARIFF_SLOTS * 8) return null
  const price: (number | null)[] = []
  for (let i = 0; i < TARIFF_SLOTS; i++) {
    const v = buf.readBigInt64LE(TARIFF_HEADER + i * 8)
    price.push(v === INT64_MIN ? null : Number(v))
  }
  return { version: 1, currency: buf.readUInt16LE(4), decimals: buf.readUInt8(6), unit: buf.readUInt8(7), price }
}

export type FirmwareFile =
  | { kind: 'minutes'; stream: string; date: string }
  | { kind: 'hourly'; stream: string; date: string }
  | { kind: 'forecast'; forecast: 'solar' | 'consumption' | 'surplus'; date: string }
  | { kind: 'surplus-model' }
  | { kind: 'profile'; graphId: string }
  | { kind: 'programs'; graphId: string }
  | { kind: 'state'; graphId: string; date: string }
  | { kind: 'price-forecast' }
  | { kind: 'tariff'; tariff: 'tariff' | 'price'; date: string }
  | { kind: 'cache'; cache: 'cost' | 'split'; date: string }
  | { kind: 'graph' }
  | { kind: 'devices' }

const DATE = /^\d{4}-\d{2}-\d{2}$/

/** Classify a firmware file by name; null for anything not imported. */
export function classify(name: string): FirmwareFile | null {
  if (name === 'nodes.json') return { kind: 'graph' }
  if (name === 'devices.json') return { kind: 'devices' }
  if (name === 'surplus-model') return { kind: 'surplus-model' }
  if (name === 'price-forecast') return { kind: 'price-forecast' }
  if (name.startsWith('profile-')) {
    const id = name.slice(8)
    return id ? { kind: 'profile', graphId: id } : null
  }
  if (name.startsWith('programs-')) {
    const id = name.slice(9)
    return id ? { kind: 'programs', graphId: id } : null
  }
  if (name.length < 11) return null
  const date = name.slice(-10)
  if (!DATE.test(date) || name[name.length - 11] !== '-') return null
  const head = name.slice(0, -11)

  switch (head) {
    case 'grid':
      return { kind: 'minutes', stream: GRID_STREAM, date }
    case 'grid-hourly':
      return { kind: 'hourly', stream: GRID_STREAM, date }
    case 'solar-forecast':
      return { kind: 'forecast', forecast: 'solar', date }
    case 'consumption-forecast':
      return { kind: 'forecast', forecast: 'consumption', date }
    case 'surplus':
      return { kind: 'forecast', forecast: 'surplus', date }
    case 'tariff':
    case 'price':
      return { kind: 'tariff', tariff: head, date }
    case 'cost':
    case 'split':
      return { kind: 'cache', cache: head, date }
  }
  const sub = (prefix: string) => (head.startsWith(prefix) && head.length > prefix.length ? head.slice(prefix.length) : null)
  let id: string | null
  if ((id = sub('nodeh-'))) return { kind: 'hourly', stream: nodeStream(id), date }
  if ((id = sub('node-'))) return { kind: 'minutes', stream: nodeStream(id), date }
  if ((id = sub('soc-'))) return { kind: 'minutes', stream: socStream(id), date }
  if ((id = sub('state-'))) return { kind: 'state', graphId: id, date }
  return null
}

export interface ImportReport {
  imported: Record<string, number>
  skipped: string[]
}

/** Import every recognised file in the given directories into `storage`. */
export async function importDirs(storage: Storage, dirs: string[], opts: { overwrite?: boolean } = {}): Promise<ImportReport> {
  const report: ImportReport = { imported: {}, skipped: [] }
  const bump = (k: string) => (report.imported[k] = (report.imported[k] ?? 0) + 1)

  for (const dir of dirs) {
    for (const name of await readdir(dir)) {
      const full = path.join(dir, name)
      if (!(await stat(full)).isFile()) continue
      const f = classify(name)
      if (!f) {
        report.skipped.push(name)
        continue
      }
      const buf = await readFile(full)
      switch (f.kind) {
        case 'minutes':
          if (!opts.overwrite && (await storage.series.readMinutes(f.stream, f.date))) break
          await storage.series.writeMinutes(f.stream, f.date, parsePowerRecords(buf))
          bump('minutes')
          break
        case 'hourly':
          await storage.series.writeHourly(f.stream, f.date, parsePowerRecords(buf))
          bump('hourly')
          break
        case 'forecast':
          await storage.forecasts.write(f.forecast, f.date, parsePowerRecords(buf))
          bump(`forecast-${f.forecast}`)
          break
        case 'surplus-model': {
          const m = parseSurplusModel(buf)
          if (!m) report.skipped.push(`${name} (bad header)`)
          else {
            await storage.models.putSurplusModel(m)
            bump('surplus-model')
          }
          break
        }
        case 'profile': {
          const p = parseApplianceProfile(buf)
          if (!p) report.skipped.push(`${name} (bad header)`)
          else {
            await storage.models.putProfile(f.graphId, p)
            bump('profile')
          }
          break
        }
        case 'programs': {
          let labels: unknown
          try {
            labels = JSON.parse(buf.toString('utf8'))
          } catch {
            labels = null
          }
          if (!Array.isArray(labels)) report.skipped.push(`${name} (not a JSON array)`)
          else {
            await storage.appliances.putPrograms(f.graphId, labels.map(l => (typeof l === 'string' ? l : '')))
            bump('programs')
          }
          break
        }
        case 'state': {
          // The state log is append-only, so a day already logged here is kept even with --overwrite.
          if (await storage.appliances.readState(f.graphId, f.date)) break
          await storage.appliances.appendState(f.graphId, parseApplianceStateRecords(buf))
          bump('state')
          break
        }
        case 'price-forecast': {
          const pf = parsePriceForecast(buf)
          if (!pf) report.skipped.push(`${name} (bad header)`)
          else {
            await storage.documents.put('price-forecast', pf)
            bump('price-forecast')
          }
          break
        }
        case 'tariff': {
          const d = parseTariffDay(buf)
          if (!d) report.skipped.push(`${name} (truncated)`)
          else {
            await storage.tariffs.put(f.tariff, f.date, d)
            bump(f.tariff)
          }
          break
        }
        case 'cache':
          await storage.caches.put(f.cache, f.date, JSON.parse(buf.toString('utf8')))
          bump(f.cache)
          break
        case 'graph':
          await storage.config.putGraph(JSON.parse(buf.toString('utf8')))
          bump('graph')
          break
        case 'devices':
          await storage.config.putDevices(JSON.parse(buf.toString('utf8')))
          bump('devices')
          break
      }
    }
  }
  return report
}

async function main(argv: string[]) {
  const dirs: string[] = []
  let dataDir: string | undefined
  let overwrite = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--data') dataDir = argv[++i]
    else if (a === '--overwrite') overwrite = true
    else if (a === '--littlefs') dirs.push(argv[++i])
    else if (a === '-h' || a === '--help') {
      console.log('Usage: npm run import-sd -- <sdDir> [--littlefs <dir>] [--data <dataDir>] [--overwrite]')
      return
    } else dirs.push(a)
  }
  if (!dirs.length) throw new Error('Give at least one directory to import from (see --help)')

  const { loadConfig } = await import('../config.js')
  const config = loadConfig()
  process.env.TZ = config.timezone
  const { createStorage } = await import('../storage/index.js')
  const storage = createStorage({ driver: 'json', dataDir: path.resolve(dataDir ?? config.dataDir) })
  const report = await importDirs(storage, dirs, { overwrite })
  console.log(`Imported into ${storage.describe()}:`)
  for (const [k, n] of Object.entries(report.imported).sort()) console.log(`  ${k.padEnd(22)} ${n}`)
  if (report.skipped.length) console.log(`Skipped ${report.skipped.length}: ${report.skipped.slice(0, 20).join(', ')}${report.skipped.length > 20 ? ', …' : ''}`)
  console.log('To keep the Matter devices without re-commissioning, move the fabric with "npm run import-fabric -- nvs.bin".')
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main(process.argv.slice(2)).catch(e => {
    console.error((e as Error).message)
    process.exit(1)
  })
}
