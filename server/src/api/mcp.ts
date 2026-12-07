// MCP server at /mcp (port of mcp_server.c): read-only tools over the HEMS
// data plus two maintenance actions. Stateless Streamable HTTP — every POST
// gets a fresh server/transport pair, like the firmware's single-shot handler.

import type { FastifyInstance } from 'fastify'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import type { Hems } from '../hems.js'
import { hourlyForecastJson, surplusForecastJson, surplusModelJson } from '../domain/forecasting.js'
import { allApplianceProfilesJson, applianceProfileJson, scheduleJson } from '../domain/appliances.js'
import { addDays, isValidDate, today } from '../util/time.js'
import { sendError } from './http.js'

const MAX_FILES = 200

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
const ok = (v: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(v) }] })
const fail = (msg: string): ToolResult => ({ content: [{ type: 'text', text: msg }], isError: true })

const dateArg = z.string().optional().describe('Local date, YYYY-MM-DD.')

function pickDate(d: string | undefined, fallback: string): string | undefined {
  if (d === undefined || d === '') return fallback
  return isValidDate(d) ? d : undefined
}

export function buildMcpServer(hems: Hems): McpServer {
  const { storage, topology } = hems
  const server = new McpServer({ name: 'home-energy-manager', version: '1.0.0' })
  const ro = { readOnlyHint: true }

  server.registerTool(
    'get_topology',
    {
      description:
        "The home's electrical topology: every node (grid meter, consumer unit, inverter, battery, PV strings, " +
        'appliances) with its id, label, type and latest live readings, plus the edges between them. Call this ' +
        'first to learn the node ids the other tools take. Live values are raw Matter attributes (cluster 144 ' +
        'attribute 8 is active power in mW; cluster 47 attribute 12 is battery charge in half-percent).',
      annotations: ro,
    },
    async () => ok(topology.toJson(true)),
  )

  server.registerTool(
    'get_power_series',
    {
      description:
        'Logged power in watts for one node over one local day, as an array starting at midnight. Hourly ' +
        'averages by default; minute resolution returns up to 1440 values, so ask for it only when needed. ' +
        'The result states the sign convention.',
      inputSchema: {
        node_id: z.string().describe('Node id from get_topology, e.g. grid_meter or solar_inverter.'),
        date: dateArg,
        resolution: z.enum(['hourly', 'minute']).optional(),
      },
      annotations: ro,
    },
    async ({ node_id, date, resolution }) => {
      const d = pickDate(date, today())
      if (!d) return fail('date must be YYYY-MM-DD')
      const r = await hems.powerLogger.seriesJson(node_id, d, resolution !== 'minute')
      return r ? ok(r) : fail('Unknown node_id or bad date')
    },
  )

  server.registerTool(
    'get_daily_energy',
    {
      description:
        'Energy per node per day (kWh, raw sign: + = into the node), with cost and each load\'s solar/grid ' +
        'split where available. Today is included, is partial and can be up to 5 minutes old. ' +
        'building=true means the history is still being generated: retry shortly.',
      inputSchema: { days: z.number().int().min(1).max(60).optional().describe('Days back from today, default 7.') },
      annotations: ro,
    },
    async ({ days }) => ok(await hems.energy.dailyEnergyJson(days ?? 7)),
  )

  server.registerTool(
    'get_battery_source',
    {
      description:
        'Where the usable energy now held in the battery came from, as solar and grid percentages. ' +
        'known=false when the battery is at its reserve or the origin is not tracked.',
      annotations: ro,
    },
    async () => ok(await hems.energy.batterySourceJson()),
  )

  server.registerTool(
    'get_forecast',
    {
      description:
        'A stored hourly forecast: solar generation (defaults to today), household consumption or surplus ' +
        '(both default to tomorrow), or the coefficients of the trained surplus model.',
      inputSchema: { kind: z.enum(['solar', 'consumption', 'surplus', 'surplus_model']), date: dateArg },
      annotations: ro,
    },
    async ({ kind, date }) => {
      if (kind === 'surplus_model') return ok(await surplusModelJson(storage))
      const d = pickDate(date, kind === 'solar' ? today() : addDays(today(), 1))
      if (!d) return fail('date must be YYYY-MM-DD')
      if (kind === 'surplus') return ok(await surplusForecastJson(storage, d))
      return ok(await hourlyForecastJson(storage, kind, d))
    },
  )

  server.registerTool(
    'get_schedule',
    {
      description:
        "The suggested run window for each appliance on a day, from sliding its learned cycle across that " +
        "day's surplus forecast. For an appliance linked to a Matter appliance device, program says which " +
        "program's profile was used and program_source why (selected on the machine, most run on that " +
        'weekday, or all cycles). Defaults to tomorrow.',
      inputSchema: { date: dateArg },
      annotations: ro,
    },
    async ({ date }) => {
      const d = pickDate(date, addDays(today(), 1))
      return d ? ok(await scheduleJson(storage, topology, d, hems.appliances)) : fail('date must be YYYY-MM-DD')
    },
  )

  server.registerTool(
    'get_appliance_profiles',
    {
      description:
        'Learned usage profiles (standby power, program power and length, and the average runs and energy ' +
        'per weekday, Monday first) for one appliance, or all of them when node_id is omitted. Appliances ' +
        "linked to a Matter appliance device also carry per-program stats and the device's live state " +
        '(operational state, program, phase, countdown). excluded_from_learning=true means the appliance is no ' +
        'longer trained or scheduled, so any figures are from before it was excluded.',
      inputSchema: { node_id: z.string().optional() },
      annotations: ro,
    },
    async ({ node_id }) =>
      ok(
        node_id
          ? await applianceProfileJson(storage, node_id, { topology, live: hems.appliances })
          : await allApplianceProfilesJson(storage, topology, hems.appliances),
      ),
  )

  server.registerTool(
    'get_tariff',
    {
      description: 'The resolved electricity price slots for a day. Defaults to today.',
      inputSchema: { date: dateArg },
      annotations: ro,
    },
    async ({ date }) => {
      const d = pickDate(date, today())
      return d ? ok(await hems.tariff.dayJson(d)) : fail('date must be YYYY-MM-DD')
    },
  )

  server.registerTool(
    'explain_battery_mix',
    {
      description:
        'Hour-by-hour trace of the ledger behind get_battery_source for one day: the ledger it started from, ' +
        'then held energy and solar/grid percentages at the end of each hour. Use it to see when the mix ' +
        'changed and why. Defaults to today.',
      inputSchema: { date: dateArg },
      annotations: ro,
    },
    async ({ date }) => {
      const d = pickDate(date, today())
      const r = d ? await hems.energy.batteryMixTraceJson(d) : null
      return r ? ok(r) : fail('date must be YYYY-MM-DD and not in the future')
    },
  )

  server.registerTool(
    'get_stream_health',
    {
      description:
        "Data-quality check for every logged node: how long since its last Matter report, and how complete " +
        "today's minute file is. A large report age means the logged values are a frozen reading.",
      annotations: ro,
    },
    async () => ok(await hems.powerLogger.streamHealthJson()),
  )

  server.registerTool(
    'list_data_files',
    {
      description:
        'Stored data files with their sizes, filtered by path prefix (e.g. series/grid, series/node-, ' +
        'appliance/state-, cache/split, forecast/solar) and/or by the date they are for. Returns at most 200.',
      inputSchema: { prefix: z.string().optional(), date: dateArg },
      annotations: ro,
    },
    async ({ prefix, date }) => {
      const files = await storage.list({ prefix, date })
      return ok({ files: files.slice(0, MAX_FILES), matched: files.length, truncated: files.length > MAX_FILES })
    },
  )

  server.registerTool(
    'recompute_days',
    {
      description:
        'Discard the cached cost and solar/grid split for every day from from_date up to yesterday and rebuild ' +
        'them from the logged minute data. Use after a fix to the split or tariff. Raw data is not touched. ' +
        'get_daily_energy catches up in the background shortly afterwards.',
      inputSchema: { from_date: z.string().describe('First day to rebuild, YYYY-MM-DD, at most 90 days back.') },
      annotations: { readOnlyHint: false },
    },
    async ({ from_date }) => {
      if (!isValidDate(from_date)) return fail('from_date is required, as YYYY-MM-DD')
      const days = await hems.jobs.serial(() => hems.energy.recomputeFrom(from_date))
      if (days < 0) return fail('from_date must be within the last 90 days')
      return ok({ days_rebuilt: days })
    },
  )

  server.registerTool(
    'refresh_forecast',
    {
      description:
        "Fetch tomorrow's solar forecast from the provider now, refit the surplus model and rebuild tomorrow's " +
        'consumption and surplus forecasts, overwriting the stored ones. Takes several seconds.',
      annotations: { readOnlyHint: false },
    },
    async () => {
      try {
        const solar = await hems.jobs.serial(() => hems.jobs.refreshTomorrow())
        const date = solar.date
        return ok({
          date,
          surplus_model_usable_days: (await storage.models.getSurplusModel())?.usableDays ?? 0,
          consumption_forecast_built: !!(await storage.forecasts.read('consumption', date)),
          surplus_forecast_built: !!(await storage.forecasts.read('surplus', date)),
          solar_forecast: solar,
        })
      } catch (e) {
        return fail(`The solar forecast could not be fetched: ${(e as Error).message}`)
      }
    },
  )

  return server
}

/** A browser sends Origin; only pages served from this host may drive the tools (DNS rebinding). */
export function originAllowed(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true
  if (!host) return false
  const i = origin.indexOf('://')
  return i >= 0 && origin.slice(i + 3).toLowerCase() === host.toLowerCase()
}

export function registerMcp(app: FastifyInstance, hems: Hems): void {
  app.post('/mcp', async (req, reply) => {
    if (!originAllowed(req.headers.origin, req.headers.host)) return sendError(reply, 403, 'Origin not allowed')
    const server = buildMcpServer(hems)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    reply.hijack()
    reply.raw.on('close', () => {
      void transport.close()
      void server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(req.raw, reply.raw, req.body)
  })
  // Stateless server: no SSE stream or session to end.
  const notAllowed = (_req: unknown, reply: import('fastify').FastifyReply) => sendError(reply, 405, 'Method not allowed')
  app.get('/mcp', notAllowed)
  app.delete('/mcp', notAllowed)
}
