// A price over time as a sorted list of non-overlapping periods, merged from
// successive Commodity Price forecasts (port of price_forecast.cpp). Pure logic.

export interface PricePeriod {
  start: number // unix seconds
  end: number // exclusive; Infinity when open-ended
  price: number
}

function append(out: PricePeriod[], p: PricePeriod): void {
  if (p.end <= p.start) return
  const last = out[out.length - 1]
  if (last && last.end === p.start && last.price === p.price) {
    last.end = p.end
    return
  }
  out.push({ ...p })
}

/**
 * Combine what is held with a newly received forecast. Everything before `cut`
 * stays as it was held (a forecast says nothing new about the past) and
 * everything from `cut` on comes from `incoming`. Periods ending by `keepFrom`
 * are dropped, and the oldest go first beyond `max`.
 */
export function priceForecastMerge(held: PricePeriod[], incoming: PricePeriod[], cut: number, keepFrom: number, max: number): PricePeriod[] {
  const out: PricePeriod[] = []
  for (const h of held) {
    if (h.end <= keepFrom || h.start >= cut) continue
    append(out, { ...h, end: Math.min(h.end, cut) })
  }
  // Stable sort by start; a later period wins where they overlap.
  const sorted = incoming.map((p, i) => ({ p, i })).sort((a, b) => a.p.start - b.p.start || a.i - b.i).map(x => x.p)
  for (let i = 0; i < sorted.length; i++) {
    const p = { ...sorted[i] }
    if (i + 1 < sorted.length) p.end = Math.min(p.end, sorted[i + 1].start)
    p.start = Math.max(p.start, cut)
    append(out, p)
  }
  return out.length > max ? out.slice(out.length - max) : out
}

/** The price at time t, if a period covers it. */
export function priceForecastAt(periods: PricePeriod[], t: number): number | undefined {
  for (const p of periods) if (t >= p.start && t < p.end) return p.price
  return undefined
}
