import { describe, expect, it } from 'vitest'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { GRID_STREAM, nodeStream } from '../src/storage/index.js'
import { classify, importDirs } from '../src/tools/importSd.js'
import { at, tmpDir, tmpStorage } from './helpers.js'

const DATE = '2026-06-10'

function powerFile(recs: [number, number][]): Buffer {
  const b = Buffer.alloc(recs.length * 8)
  recs.forEach(([t, mw], i) => {
    b.writeUInt32LE(t, i * 8)
    b.writeInt32LE(mw, i * 8 + 4)
  })
  return b
}

function surplusModelFile(): Buffer {
  const b = Buffer.alloc(1116)
  b.writeUInt32LE(0x53524d31, 0)
  b.writeUInt16LE(1, 4)
  b.writeUInt16LE(21, 6)
  b.writeUInt32LE(1_780_000_000, 8)
  for (let h = 0; h < 24; h++) b.writeFloatLE(h / 10, 12 + h * 4)
  b.writeFloatLE(-400_000, 108 + (12 * 7 + 3) * 4)
  b.writeUInt16LE(7, 780 + (12 * 7 + 3) * 2)
  return b
}

function profileFile(): Buffer {
  const b = Buffer.alloc(36)
  b.writeUInt32LE(0x41505231, 0)
  b.writeUInt16LE(1, 4)
  b.writeUInt16LE(30, 6)
  b.writeUInt32LE(1_780_000_000, 8)
  b.writeInt32LE(2500, 12)
  b.writeInt32LE(1_800_000, 16)
  b.writeInt32LE(120_000, 20)
  b.writeUInt32LE(95, 24)
  b.writeUInt32LE(10, 28)
  b.writeUInt16LE(12, 32)
  b.writeUInt16LE(28, 34)
  return b
}

function tariffFile(): Buffer {
  const b = Buffer.alloc(8 + 96 * 8)
  b.writeUInt32LE(0x54524631, 0)
  b.writeUInt16LE(826, 4)
  b.writeUInt8(4, 6)
  b.writeUInt8(0, 7)
  for (let i = 0; i < 96; i++) b.writeBigInt64LE(i === 5 ? -(2n ** 63n) : BigInt(2000 + i), 8 + i * 8)
  return b
}

describe('classify', () => {
  it('maps firmware file names to stores', () => {
    expect(classify(`grid-${DATE}`)).toEqual({ kind: 'minutes', stream: 'grid', date: DATE })
    expect(classify(`grid-hourly-${DATE}`)).toEqual({ kind: 'hourly', stream: 'grid', date: DATE })
    expect(classify(`node-pv_string_3-${DATE}`)).toEqual({ kind: 'minutes', stream: 'node:pv_string_3', date: DATE })
    expect(classify(`nodeh-my-node-${DATE}`)).toEqual({ kind: 'hourly', stream: 'node:my-node', date: DATE })
    expect(classify(`soc-battery_2-${DATE}`)).toEqual({ kind: 'minutes', stream: 'soc:battery_2', date: DATE })
    expect(classify(`surplus-${DATE}`)).toEqual({ kind: 'forecast', forecast: 'surplus', date: DATE })
    expect(classify('surplus-model')).toEqual({ kind: 'surplus-model' })
    expect(classify('profile-dishwasher')).toEqual({ kind: 'profile', graphId: 'dishwasher' })
    expect(classify(`split-${DATE}`)).toEqual({ kind: 'cache', cache: 'split', date: DATE })
    expect(classify('index.html')).toBeNull()
  })
})

describe('importDirs', () => {
  it('converts binary SD files into the JSON store', async () => {
    const sd = await tmpDir()
    const lfs = path.join(sd, 'littlefs')
    await mkdir(lfs)
    await writeFile(path.join(sd, `grid-${DATE}`), powerFile([[at(DATE, 0, 0), 1234], [at(DATE, 0, 1), -5678]]))
    await writeFile(path.join(sd, `node-kettle-${DATE}`), powerFile([[at(DATE, 7, 0), 2_000_000]]))
    await writeFile(path.join(sd, `solar-forecast-${DATE}`), powerFile([[at(DATE, 12, 0), 3_000_000]]))
    await writeFile(path.join(sd, 'surplus-model'), surplusModelFile())
    await writeFile(path.join(sd, 'profile-kettle'), profileFile())
    await writeFile(path.join(sd, `tariff-${DATE}`), tariffFile())
    await writeFile(path.join(sd, `cost-${DATE}`), JSON.stringify({ currency: 826, decimals: 4, cost: { kettle: 10 } }))
    await writeFile(path.join(lfs, 'nodes.json'), JSON.stringify({ nodes: [{ id: 'consumer_unit', x: 1, y: 2, settings: {} }], edges: [] }))
    await writeFile(path.join(sd, 'junk.txt'), 'x')

    const { storage } = await tmpStorage()
    const report = await importDirs(storage, [sd, lfs])

    expect(report.imported).toMatchObject({ minutes: 2, 'forecast-solar': 1, 'surplus-model': 1, profile: 1, tariff: 1, cost: 1, graph: 1 })
    expect(report.skipped).toContain('junk.txt')
    expect(await storage.series.readMinutes(GRID_STREAM, DATE)).toEqual([
      { t: at(DATE, 0, 0), mw: 1234 },
      { t: at(DATE, 0, 1), mw: -5678 },
    ])
    expect(await storage.series.readMinutes(nodeStream('kettle'), DATE)).toEqual([{ t: at(DATE, 7, 0), mw: 2_000_000 }])
    const m = await storage.models.getSurplusModel()
    expect(m!.usableDays).toBe(21)
    expect(m!.a[5]).toBeCloseTo(0.5)
    expect(m!.b[12][3]).toBe(-400_000)
    expect(m!.n[12][3]).toBe(7)
    const p = await storage.models.getProfile('kettle')
    expect(p).toMatchObject({ standbyMw: 2500, avgProgramPowerMw: 1_800_000, avgProgramLenMin: 95, programCount: 12, daysWithData: 28 })
    const t = await storage.tariffs.get('tariff', DATE)
    expect(t).toMatchObject({ currency: 826, decimals: 4, unit: 0 })
    expect(t!.price[0]).toBe(2000)
    expect(t!.price[5]).toBeNull()
    expect(await storage.caches.get('cost', DATE)).toEqual({ currency: 826, decimals: 4, cost: { kettle: 10 } })
    expect((await storage.config.getGraph())!.nodes[0].id).toBe('consumer_unit')
  })
})
