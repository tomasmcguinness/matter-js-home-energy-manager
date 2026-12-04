import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { GRID_STREAM, nodeStream } from '../src/storage/index.js'
import { at, tmpStorage } from './helpers.js'

describe('JsonFileStorage', () => {
  it('appends minute records as NDJSON per stream and day', async () => {
    const { storage, dir } = await tmpStorage()
    const d = '2026-06-10'
    await storage.series.appendMinutes(GRID_STREAM, [{ t: at(d, 0, 0), mw: 1000 }])
    await storage.series.appendMinutes(GRID_STREAM, [{ t: at(d, 0, 1), mw: -2500 }])
    expect(await storage.series.readMinutes(GRID_STREAM, d)).toEqual([
      { t: at(d, 0, 0), mw: 1000 },
      { t: at(d, 0, 1), mw: -2500 },
    ])
    const text = await readFile(path.join(dir, 'series', 'grid', `${d}.ndjson`), 'utf8')
    expect(text.trim().split('\n')).toHaveLength(2)
    expect(JSON.parse(text.split('\n')[1])).toEqual({ t: at(d, 0, 1), w: -2.5 })
  })

  it('returns null for missing data and lists streams by prefix', async () => {
    const { storage } = await tmpStorage()
    const d = '2026-06-10'
    expect(await storage.series.readMinutes(GRID_STREAM, d)).toBeNull()
    await storage.series.writeMinutes(nodeStream('dishwasher'), d, [{ t: at(d), mw: 5 }])
    await storage.series.writeMinutes(GRID_STREAM, d, [{ t: at(d), mw: 5 }])
    expect(await storage.series.listStreams(d, 'node:')).toEqual(['node:dishwasher'])
  })

  it('round-trips forecasts, models, tariffs, caches and config', async () => {
    const { storage } = await tmpStorage()
    const d = '2026-06-10'
    await storage.forecasts.write('solar', d, [{ t: at(d, 12), mw: 3_000_000 }])
    expect(await storage.forecasts.read('solar', d)).toEqual([{ t: at(d, 12), mw: 3_000_000 }])
    const price = new Array(96).fill(null)
    price[3] = 2550
    await storage.tariffs.put('tariff', d, { version: 1, currency: 826, decimals: 4, unit: 0, price })
    expect((await storage.tariffs.get('tariff', d))?.price[3]).toBe(2550)
    await storage.caches.put('cost', d, { a: 1 })
    expect(await storage.caches.get('cost', d)).toEqual({ a: 1 })
    await storage.caches.delete('cost', d)
    expect(await storage.caches.get('cost', d)).toBeNull()
    await storage.config.putGraph({ nodes: [], edges: [] })
    expect(await storage.config.getGraph()).toEqual({ nodes: [], edges: [] })
  })

  it('wipe removes everything it owns', async () => {
    const { storage } = await tmpStorage()
    const d = '2026-06-10'
    await storage.series.writeMinutes(GRID_STREAM, d, [{ t: at(d), mw: 5 }])
    expect((await storage.list()).length).toBeGreaterThan(0)
    await storage.wipe()
    expect(await storage.list()).toEqual([])
  })
})
