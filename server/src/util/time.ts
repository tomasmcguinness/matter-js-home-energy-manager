// Local-time date helpers. Everything in the HEMS is keyed by the *local*
// calendar day (as the firmware's localtime_r/mktime were), so the process
// timezone is set once from config at startup (process.env.TZ) and these helpers
// use the Date local-time accessors throughout.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function isValidDate(d: unknown): d is string {
  if (typeof d !== 'string' || !DATE_RE.test(d)) return false
  const [y, m, day] = d.split('-').map(Number)
  const dt = new Date(y, m - 1, day)
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === day
}

function parts(date: string): [number, number, number] {
  const [y, m, d] = date.split('-').map(Number)
  return [y, m, d]
}

function fmt(dt: Date): string {
  const y = dt.getFullYear()
  const m = String(dt.getMonth() + 1).padStart(2, '0')
  const d = String(dt.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** Current unix time in whole seconds. Overridable for tests. */
export let nowUnix = (): number => Math.floor(Date.now() / 1000)
export function setClock(fn: () => number): void {
  nowUnix = fn
}

/** Local calendar date (YYYY-MM-DD) containing unix second `ts`. */
export function localDate(ts: number = nowUnix()): string {
  return fmt(new Date(ts * 1000))
}

export function today(): string {
  return localDate(nowUnix())
}

/** `date` shifted by `n` calendar days (DST-safe: steps via local midday). */
export function addDays(date: string, n: number): string {
  const [y, m, d] = parts(date)
  return fmt(new Date(y, m - 1, d + n, 12))
}

export function tomorrow(): string {
  return addDays(today(), 1)
}

/** Unix second of local midnight starting `date`. */
export function dayStart(date: string): number {
  const [y, m, d] = parts(date)
  return Math.floor(new Date(y, m - 1, d, 0, 0, 0).getTime() / 1000)
}

/** Unix second of local `hour`:00 on `date`. */
export function hourStartOn(date: string, hour: number): number {
  const [y, m, d] = parts(date)
  return Math.floor(new Date(y, m - 1, d, hour, 0, 0).getTime() / 1000)
}

/** Day of week of `date`, 0 = Sunday (like struct tm's tm_wday). */
export function dayOfWeek(date: string): number {
  const [y, m, d] = parts(date)
  return new Date(y, m - 1, d, 12).getDay()
}

/** Local hour (0..23) of unix second `ts`. */
export function localHour(ts: number): number {
  return new Date(ts * 1000).getHours()
}

/** Local minute-of-day (0..1439) of unix second `ts`. */
export function localMinuteOfDay(ts: number): number {
  const dt = new Date(ts * 1000)
  return dt.getHours() * 60 + dt.getMinutes()
}

/** Unix second of the start of the local hour containing `ts`. */
export function localHourStart(ts: number): number {
  const dt = new Date(ts * 1000)
  dt.setMinutes(0, 0, 0)
  return Math.floor(dt.getTime() / 1000)
}

/** Unix second of the next local `hour`:00 strictly after now (DST-safe). */
export function nextLocalHour(hour: number, from: number = nowUnix()): number {
  const now = new Date(from * 1000)
  let next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 0, 0)
  if (next.getTime() / 1000 <= from) {
    next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hour, 0, 0)
  }
  return Math.floor(next.getTime() / 1000)
}

/** True once the wall clock is plausibly real (same guard as the firmware). */
export function clockIsSet(): boolean {
  return nowUnix() > 1_700_000_000
}

/** Filesystem/DB-safe graph-id token: [A-Za-z0-9_-]{1,32}. */
export function isSafeToken(tok: unknown): tok is string {
  return typeof tok === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(tok)
}
