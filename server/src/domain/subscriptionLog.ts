// When each Matter node was and was not subscribed, and every HEM restart, so an
// outage in the power history can be traced to its cause (port of
// subscription_log.cpp).
//
// record() does no I/O: events are queued in memory and written to the "subs"
// event log once a minute, together with an ALIVE record. A new day opens with
// DAY_START and one UP_AT_START per node subscribed at that moment, so a day with
// no events still says what state it was in. The last ALIVE before a BOOT is when
// the HEM went down.
//
// matter.js runs the subscriptions itself, so the controller reports
// ESTABLISHED / TERMINATED from each peer's connection state; failed attempts
// that never connected are not visible to it.

import os from 'node:os'
import type { Storage } from '../storage/types.js'
import { clockIsSet, localDate, nowUnix } from '../util/time.js'
import { log } from '../util/log.js'

export enum SubEvent {
  BOOT = 1,
  DAY_START = 2,
  UP_AT_START = 3,
  ESTABLISHED = 4,
  TERMINATED = 5,
  ATTEMPT_FAILED = 6,
  REMOVED = 7,
  ALIVE = 8,
  ATTEMPT_LOST = 9,
}

const NAMES: Record<number, string> = {
  [SubEvent.BOOT]: 'boot',
  [SubEvent.DAY_START]: 'dayStart',
  [SubEvent.UP_AT_START]: 'upAtStart',
  [SubEvent.ESTABLISHED]: 'established',
  [SubEvent.TERMINATED]: 'terminated',
  [SubEvent.ATTEMPT_FAILED]: 'failed',
  [SubEvent.REMOVED]: 'removed',
  [SubEvent.ATTEMPT_LOST]: 'lost',
}

interface SubRecord {
  nodeId: number
  ts: number
  event: SubEvent
  /** Error code for ATTEMPT_FAILED; reset reason for BOOT. */
  error?: number | string
  text?: string
}

const LOG = 'subs'
const RING_CAPACITY = 256
const FLUSH_MS = 60_000

export class SubscriptionLog {
  #pending: SubRecord[] = []
  #timer: NodeJS.Timeout | undefined
  #day: string | undefined
  #flushing: Promise<void> = Promise.resolve()
  readonly #startedAt = Date.now()

  constructor(
    private storage: Storage,
    /** Nodes subscribed right now (for a new day's UP_AT_START records). */
    private subscribedNodes: () => number[] = () => [],
  ) {}

  setSubscribedNodes(fn: () => number[]): void {
    this.subscribedNodes = fn
  }

  /** Record BOOT and start writing. */
  start(): void {
    this.record(0, SubEvent.BOOT, 'restart')
    this.#timer = setInterval(() => void this.flush(), FLUSH_MS)
    this.#timer.unref()
  }

  async stop(): Promise<void> {
    clearInterval(this.#timer)
    await this.flush(false)
  }

  /** Queue an event. Does no I/O. */
  record(nodeId: number, event: SubEvent, error?: number | string, text?: string): void {
    if (this.#pending.length >= RING_CAPACITY) this.#pending.shift() // oldest lost, as the firmware's ring
    this.#pending.push({ nodeId, ts: nowUnix(), event, ...(error !== undefined ? { error } : {}), ...(text ? { text } : {}) })
  }

  /** Write the queued events (and an ALIVE record) to the day logs. */
  flush(alive = true): Promise<void> {
    this.#flushing = this.#flushing.then(() => this.#write(alive)).catch(e => log.warn('sublog', `Write failed: ${(e as Error).message}`))
    return this.#flushing
  }

  async #write(alive: boolean): Promise<void> {
    if (!clockIsSet()) return // keep queuing until wall time is known
    const now = nowUnix()
    const today = localDate(now)
    const batch = this.#pending.splice(0)
    if (this.#day !== today) {
      // The first write of a day (or since boot) opens the file with the state at that moment.
      const existing = await this.storage.events.read(LOG, today)
      if (!existing || existing.length === 0) {
        const opening: SubRecord[] = [{ nodeId: 0, ts: now, event: SubEvent.DAY_START }]
        for (const n of this.subscribedNodes()) opening.push({ nodeId: n, ts: now, event: SubEvent.UP_AT_START })
        // Events from before midnight still belong to yesterday.
        const before = batch.filter(r => localDate(r.ts) !== today)
        const after = batch.filter(r => localDate(r.ts) === today)
        batch.splice(0, batch.length, ...before, ...opening, ...after)
      }
      this.#day = today
    }
    if (alive) batch.push({ nodeId: 0, ts: now, event: SubEvent.ALIVE })

    const byDay = new Map<string, SubRecord[]>()
    for (const r of batch) {
      const d = localDate(r.ts)
      byDay.set(d, [...(byDay.get(d) ?? []), r])
    }
    for (const [d, recs] of byDay) await this.storage.events.append(LOG, d, recs)
  }

  /** GET /api/diagnostics: the HEM's process state and a day's events, those not yet written included. */
  async diagnosticsJson(date?: string) {
    const mem = process.memoryUsage()
    const device = {
      resetReason: 'restart',
      uptimeS: Math.floor((Date.now() - this.#startedAt) / 1000),
      freeHeap: os.freemem(),
      totalMemory: os.totalmem(),
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
    }
    if (!date) {
      if (!clockIsSet()) return { device, events: [], lastAlive: null }
      date = localDate(nowUnix())
    }

    const records = [...((await this.storage.events.read<SubRecord>(LOG, date)) ?? [])]
    for (const r of this.#pending) if (localDate(r.ts) === date) records.push(r)

    // ALIVE records are not sent: each BOOT carries the last one before it.
    let lastAlive: number | null = null
    const events: Record<string, unknown>[] = []
    for (const r of records) {
      if (r.event === SubEvent.ALIVE) {
        lastAlive = r.ts
        continue
      }
      const name = NAMES[r.event]
      if (!name) continue
      const e: Record<string, unknown> = { ts: r.ts, event: name }
      if (r.event === SubEvent.BOOT) {
        e.lastAlive = lastAlive
        e.resetReason = r.error ?? 'unknown'
      } else if (r.event !== SubEvent.DAY_START) {
        e.nodeId = r.nodeId
      }
      if (r.event === SubEvent.ATTEMPT_FAILED && r.error !== undefined) {
        e.code = r.error
        e.error = r.text ?? ''
      }
      events.push(e)
    }
    return { device, date, now: nowUnix(), events, lastAlive }
  }
}
