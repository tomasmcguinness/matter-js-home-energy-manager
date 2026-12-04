import { describe, expect, it } from 'vitest'
import { GRID_STREAM, type PowerRecord } from '../src/storage/index.js'
import {
  computeConsumptionForecast,
  computeSurplusForecast,
  surplusModelJson,
  trainSurplusModel,
} from '../src/domain/forecasting.js'
import { addDays, hourStartOn } from '../src/util/time.js'
import { freezeAt, tmpStorage } from './helpers.js'

const hourly = (date: string, f: (h: number) => number): PowerRecord[] =>
  Array.from({ length: 24 }, (_, h) => ({ t: hourStartOn(date, h), mw: Math.trunc(f(h)) }))

describe('consumption forecast', () => {
  it('averages the same weekday over the last 4 weeks', async () => {
    const { storage } = await tmpStorage()
    const target = '2026-06-30'
    await storage.series.writeHourly(GRID_STREAM, addDays(target, -7), hourly(target, () => 1000))
    await storage.series.writeHourly(GRID_STREAM, addDays(target, -14), hourly(target, () => 3000))
    await storage.series.writeHourly(GRID_STREAM, addDays(target, -1), hourly(target, () => 99999)) // not same weekday
    const r = await computeConsumptionForecast(storage, target)
    expect(r).toEqual({ ok: true, method: 'same-weekday', daysUsed: 2 })
    const f = await storage.forecasts.read('consumption', target)
    expect(f).toHaveLength(24)
    expect(f!.every(x => x.mw === 2000)).toBe(true)
    expect(f![5].t).toBe(hourStartOn(target, 5))
  })

  it('falls back to recent days, and reports not_found with no history', async () => {
    const { storage } = await tmpStorage()
    const target = '2026-06-30'
    expect(await computeConsumptionForecast(storage, target)).toEqual({ ok: false, reason: 'not_found' })
    await storage.series.writeHourly(GRID_STREAM, addDays(target, -2), hourly(target, () => 500))
    const r = await computeConsumptionForecast(storage, target)
    expect(r.ok && r.method).toBe('recent-days fallback')
  })
})

describe('surplus regression', () => {
  it('recovers a linear forecast->surplus relationship and predicts with it', async () => {
    const { storage } = await tmpStorage()
    const target = '2026-06-30'
    freezeAt(target, 3)
    // 20 training days; noon solar forecast varies day to day, surplus = 0.8 x forecast - 400 W.
    for (let d = 1; d <= 20; d++) {
      const date = addDays(target, -d)
      const peak = 1_000_000 + d * 150_000
      const solar = (h: number) => (h >= 9 && h <= 15 ? peak * Math.sin((Math.PI * (h - 8)) / 8) : 0)
      await storage.forecasts.write('solar', date, hourly(date, solar))
      // grid = -(surplus) = 400 W - 0.8 x solar
      await storage.series.writeHourly(GRID_STREAM, date, hourly(date, h => 400_000 - 0.8 * solar(h)))
    }
    const usable = await trainSurplusModel(storage, 56)
    expect(usable).toBe(20)
    const model = (await surplusModelJson(storage)) as { trained: boolean }
    expect(model.trained).toBe(true)

    await storage.forecasts.write('solar', target, hourly(target, h => (h === 12 ? 3_000_000 : 0)))
    const r = await computeSurplusForecast(storage, target)
    expect(r.ok && r.method).toBe('regression')
    const s = await storage.forecasts.read('surplus', target)
    expect(s![12].mw / 1000).toBeCloseTo(0.8 * 3000 - 400, 0)
    expect(s![2].mw / 1000).toBeCloseTo(-400, 0)
  })

  it('uses solar minus consumption before the model has enough days', async () => {
    const { storage } = await tmpStorage()
    const target = '2026-06-30'
    freezeAt(target, 3)
    await storage.forecasts.write('solar', target, hourly(target, h => (h === 12 ? 2_000_000 : 0)))
    await storage.forecasts.write('consumption', target, hourly(target, () => 500_000))
    const r = await computeSurplusForecast(storage, target)
    expect(r.ok && r.method).toBe('fallback (solar - consumption)')
    const s = await storage.forecasts.read('surplus', target)
    expect(s![12].mw).toBe(1_500_000)
    expect(s![0].mw).toBe(-500_000)
  })
})
