import type { FastifyRequest } from 'fastify'
import { addDays, isValidDate, today } from '../util/time.js'

export type Query = Record<string, string | undefined>

export const q = (req: FastifyRequest): Query => (req.query ?? {}) as Query
export const body = <T = Record<string, unknown>>(req: FastifyRequest): T => (req.body ?? {}) as T

/** ?date= or today. */
export function dateOrToday(req: FastifyRequest): string {
  const d = q(req).date
  return d ? d : today()
}

/** ?date= or tomorrow. */
export function dateOrTomorrow(req: FastifyRequest): string {
  const d = q(req).date
  return d ? d : addDays(today(), 1)
}

export function validDateOr400(d: string): string | undefined {
  return isValidDate(d) ? d : undefined
}

/** Parse a numeric path segment (Matter node id). */
export function parseNodeId(s: string | undefined): number | undefined {
  if (!s || !/^\d+$/.test(s)) return undefined
  const n = Number(s)
  return Number.isSafeInteger(n) ? n : undefined
}
