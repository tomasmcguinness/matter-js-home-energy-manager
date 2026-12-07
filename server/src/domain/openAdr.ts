// OpenADR 3.1 VEN (port of openadr_ven.c / openadr_slots.c). Registers with a
// VTN and posts the household demand forecast (and the last hour's actual)
// every hour, following the firmware repo's docs/openadr-ven-flow.md.
//
// One async state machine does all VTN traffic. The public methods only touch
// the stored config and in-memory state and hand work to it, so they are safe
// to call from HTTP handlers.

import os from 'node:os'
import mqtt, { type MqttClient } from 'mqtt'
import type { Storage } from '../storage/types.js'
import { GRID_STREAM } from '../storage/types.js'
import { addDays, clockIsSet, dayStart, localDate, localHour, nowUnix } from '../util/time.js'
import { log } from '../util/log.js'

const CONFIG_DOC = 'openadr-config'
const IDS_DOC = 'openadr-ids'

const MAX_STEP_WAIT_MS = 10_000 // upper bound on any idle wait, so async flags are never missed for long
const HTTP_TIMEOUT_MS = 15_000
const MQTT_CONNECT_TIMEOUT_S = 20
const REPORT_DELAY_S = 5 // post this long after the top of the hour
const BACKOFF_INITIAL_S = 5
const BACKOFF_MAX_S = 300
const FAILS_BEFORE_REAUTH = 3 // consecutive failures before starting again from authentication
const TOKEN_EXPIRY_MARGIN_S = 60 // refresh the token this long before it expires
const ACTIVITY_MAX = 20
const HOURS_PER_DAY = 24

// vtnCall() results that are not HTTP statuses.
const VTN_NO_RESPONSE = -1
const VTN_NO_TOKEN = -2 // the token request itself failed

export const VEN_STATES = [
  'DISABLED',
  'WAIT_TIME_SYNC',
  'AUTHENTICATING',
  'REGISTERING_VEN',
  'CONNECTING_MQTT',
  'DISCOVERING',
  'RUNNING',
  'BACKOFF',
] as const
export type VenState = (typeof VEN_STATES)[number]

export interface VenConfig {
  enabled: boolean
  vtn_base_url: string
  client_id: string
  client_secret: string
  ven_name: string
  forecast_source: 'net' | 'gross'
  mqtt_host_override: string
}

// Field limits (the firmware's buffer sizes, less the terminator).
const LIMITS: Record<keyof Omit<VenConfig, 'enabled'>, number> = {
  vtn_base_url: 127,
  client_id: 63,
  client_secret: 127,
  ven_name: 47,
  forecast_source: 7,
  mqtt_host_override: 127,
}

interface Activity {
  ts: number
  kind: 'state' | 'report' | 'mqtt' | 'error' | 'info'
  text: string
}

type Cmd = 'wake' | 'restart' | 'reset' | 'send_now'
type ReportResult = 'sent' | 'skipped' | 'failed'

/** Fill `starts` with the unix start of every hour slot in the local day `date` (23, 24 or 25). */
export function openadrDaySlots(date: string): number[] {
  const start = dayStart(date)
  const end = dayStart(addDays(date, 1))
  const out: number[] = []
  for (let t = start; t < end; t += 3600) out.push(t)
  return out
}

/** RFC 3339 UTC, "YYYY-MM-DDTHH:MM:SSZ". */
export function formatUtc(t: number): string {
  return new Date(t * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function defaultVenName(): string {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.internal || !ni.mac || ni.mac === '00:00:00:00:00:00') continue
      return `hems-${ni.mac.split(':').slice(3).join('')}`
    }
  }
  return `hems-${os.hostname().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6) || '000000'}`
}

const defaultConfig = (): VenConfig => ({
  enabled: false,
  vtn_base_url: '',
  client_id: '',
  client_secret: '',
  ven_name: defaultVenName(),
  forecast_source: 'net',
  mqtt_host_override: '',
})

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (o: unknown, k: string): string | undefined => (isObj(o) && typeof o[k] === 'string' ? (o[k] as string) : undefined)

export class OpenAdrVen {
  #cfg: VenConfig = defaultConfig()
  #run: VenConfig = defaultConfig() // config the state machine is running with

  // Status (what status_to_json reports).
  #state: VenState = 'DISABLED'
  #lastError = ''
  #venId = ''
  #programId = ''
  #programName = ''
  #eventId = ''
  #lastReportTs = 0
  #lastReportHttp = 0
  #nextReportTs = 0
  #retryTs = 0
  #sourceUsed = ''
  #activity: Activity[] = [] // newest last

  // State machine.
  #token: string | undefined
  #tokenExpiry = 0
  #httpErr = ''
  #mqtt: MqttClient | undefined
  #mqttConnected = false
  #mqttConnGen = 0
  #mqttErrorLogged = false
  #mqttDeadline = 0
  #resyncPending = false
  #subGen = 0
  #programSubGen = 0
  #programSubId = ''
  #programTarget = ''
  #resumeState: VenState = 'AUTHENTICATING'
  #backoffS = BACKOFF_INITIAL_S
  #failCount = 0
  #forecastHour = 0
  #actualHour = 0
  #sendNow = false
  #retriedAfter404 = false

  #queue: Cmd[] = []
  #wake: (() => void) | undefined
  #stopped = true
  #loop: Promise<void> | undefined

  constructor(
    private storage: Storage,
    /** Push a WebSocket frame to the UI. */
    private broadcast: (msg: unknown) => void = () => {},
  ) {}

  // ---- lifecycle ------------------------------------------------------------------

  async start(): Promise<void> {
    const saved = await this.storage.documents.get<Partial<VenConfig>>(CONFIG_DOC)
    if (saved) this.#cfg = { ...defaultConfig(), ...saved }
    if (!this.#cfg.ven_name) this.#cfg.ven_name = defaultVenName()
    const ids = await this.storage.documents.get<{ ven_id?: string; program_id?: string; event_id?: string }>(IDS_DOC)
    this.#venId = ids?.ven_id ?? ''
    this.#programId = ids?.program_id ?? ''
    this.#eventId = ids?.event_id ?? ''
    this.#stopped = false
    this.#loop = this.task()
  }

  async stop(): Promise<void> {
    this.#stopped = true
    this.#wake?.()
    await this.#loop
    this.mqttStop()
  }

  // ---- status and activity --------------------------------------------------------

  statusJson() {
    return {
      state: this.#state,
      last_error: this.#lastError,
      ven_id: this.#venId,
      program_id: this.#programId,
      program_name: this.#programName,
      event_id: this.#eventId,
      event_found: this.#eventId !== '',
      mqtt_connected: this.#mqttConnected,
      last_report_ts: this.#lastReportTs,
      last_report_http: this.#lastReportHttp,
      next_report_ts: this.#state === 'RUNNING' ? this.#nextReportTs : 0,
      retry_ts: this.#state === 'BACKOFF' ? this.#retryTs : 0,
      forecast_source_used: this.#sourceUsed,
      activity: [...this.#activity].reverse(), // newest first
    }
  }

  private activity(kind: Activity['kind'], text: string): void {
    log.info('openadr', `[${kind}] ${text}`)
    this.#activity.push({ ts: nowUnix(), kind, text: text.slice(0, 119) })
    if (this.#activity.length > ACTIVITY_MAX) this.#activity.shift()
    this.broadcast({ type: 'openadr_status', data: this.statusJson() })
  }

  private setState(state: VenState): void {
    const changed = this.#state !== state
    this.#state = state
    if (changed) this.activity('state', state)
  }

  /** Record an error and retry `resume` after an exponentially growing delay. */
  private fail(resume: VenState, msg: string): void {
    // Whatever keeps failing, starting again with a new token is what a manual reset would do.
    if (++this.#failCount >= FAILS_BEFORE_REAUTH && resume !== 'AUTHENTICATING') {
      this.#failCount = 0
      this.#token = undefined
      resume = 'AUTHENTICATING'
      this.activity('info', `Failed ${FAILS_BEFORE_REAUTH} times in a row, starting again from authentication`)
    }
    this.#resumeState = resume
    this.#lastError = msg.slice(0, 159)
    this.#retryTs = nowUnix() + this.#backoffS
    this.activity('error', `${msg} (retry in ${this.#backoffS} s)`)
    this.setState('BACKOFF')
    this.#backoffS = Math.min(this.#backoffS * 2, BACKOFF_MAX_S)
  }

  // ---- persisted IDs --------------------------------------------------------------

  private async saveIds(): Promise<void> {
    await this.storage.documents
      .put(IDS_DOC, { ven_id: this.#venId, program_id: this.#programId, event_id: this.#eventId })
      .catch(e => log.warn('openadr', `Cannot save IDs: ${(e as Error).message}`))
  }

  private async setId(key: 'venId' | 'programId' | 'eventId', value: string): Promise<void> {
    const cur = key === 'venId' ? this.#venId : key === 'programId' ? this.#programId : this.#eventId
    if (cur === value) return
    if (key === 'venId') this.#venId = value
    else if (key === 'programId') this.#programId = value
    else this.#eventId = value
    await this.saveIds()
  }

  private async clearIds(): Promise<void> {
    this.#venId = this.#programId = this.#eventId = ''
    this.#programName = ''
    this.#programTarget = ''
    await this.saveIds()
  }

  // ---- HTTP -----------------------------------------------------------------------

  /** One request to the VTN. Returns the HTTP status, or -1 if there was no response (#httpErr says why). */
  private async httpDo(
    method: 'GET' | 'POST',
    path: string,
    contentType: string,
    body: string | undefined,
    auth: boolean,
  ): Promise<{ status: number; text: string }> {
    const base = this.#run.vtn_base_url.replace(/\/+$/, '')
    const headers: Record<string, string> = {}
    if (auth && this.#token) headers.Authorization = `Bearer ${this.#token}`
    if (body !== undefined) headers['Content-Type'] = contentType
    try {
      const res = await fetch(base + path, {
        method,
        headers,
        body,
        // Report a redirect instead of following it: the VEN should not send its
        // credentials wherever it points, and the user needs to know the base URL is wrong.
        redirect: 'manual',
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      })
      return { status: res.status, text: await res.text() }
    } catch (e) {
      const err = e as Error & { cause?: { code?: string; message?: string } }
      this.#httpErr = (err.cause?.code ?? err.cause?.message ?? err.name ?? err.message).slice(0, 71)
      log.warn('openadr', `${base}${path} failed: ${this.#httpErr}`)
      return { status: VTN_NO_RESPONSE, text: '' }
    }
  }

  /** Contract step 1. Returns the HTTP status (200 on success) or -1. */
  private async authenticate(): Promise<number> {
    this.#token = undefined
    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.#run.client_id,
      client_secret: this.#run.client_secret,
    }).toString()
    const res = await this.httpDo('POST', '/auth/token', 'application/x-www-form-urlencoded', form, false)
    if (res.status !== 200) return res.status
    let json: unknown
    try {
      json = JSON.parse(res.text)
    } catch {
      json = undefined
    }
    const tok = str(json, 'access_token')
    if (tok) this.#token = tok
    const life = isObj(json) && typeof json.expires_in === 'number' ? json.expires_in : 0
    this.#tokenExpiry = life > 2 * TOKEN_EXPIRY_MARGIN_S ? nowUnix() + life - TOKEN_EXPIRY_MARGIN_S : 0
    if (!this.#token) {
      this.#httpErr = 'ESP_ERR_INVALID_RESPONSE'
      return VTN_NO_RESPONSE
    }
    return 200
  }

  /**
   * An authenticated call. A token close to its stated expiry is replaced first;
   * on 401 the token is refreshed and the call retried once.
   */
  private async vtnCall(method: 'GET' | 'POST', path: string, body?: string): Promise<{ status: number; text: string }> {
    if (this.#token && this.#tokenExpiry && nowUnix() >= this.#tokenExpiry) this.#token = undefined
    if (!this.#token) {
      const st = await this.authenticate()
      if (st !== 200) return { status: st === VTN_NO_RESPONSE ? VTN_NO_RESPONSE : VTN_NO_TOKEN, text: '' }
    }
    const res = await this.httpDo(method, path, 'application/json', body, true)
    if (res.status !== 401) return res
    this.activity('info', `${path} returned 401, re-authenticating`)
    if ((await this.authenticate()) !== 200) return { status: VTN_NO_TOKEN, text: '' }
    return this.httpDo(method, path, 'application/json', body, true)
  }

  private static isRedirect(status: number): boolean {
    return [301, 302, 303, 307, 308].includes(status)
  }

  /** Turn a failed VTN call into the right recovery. */
  private async failHttp(resume: VenState, what: string, status: number): Promise<void> {
    if (status === VTN_NO_RESPONSE) this.fail(resume, `${what}: no response from VTN (${this.#httpErr})`)
    else if (OpenAdrVen.isRedirect(status))
      this.fail(resume, `${what}: HTTP ${status} redirect; if the VTN now requires HTTPS, change its base URL to https://`)
    else if (status === VTN_NO_TOKEN) this.fail('AUTHENTICATING', `${what}: could not get a token from the VTN`)
    else if (status === 401) {
      this.#token = undefined
      this.fail('AUTHENTICATING', `${what}: HTTP 401 after re-authenticating`)
    } else if (status === 404) {
      await this.clearIds()
      this.fail('REGISTERING_VEN', `${what}: HTTP 404, cached IDs cleared`)
    } else this.fail(resume, `${what}: HTTP ${status}`)
  }

  private static parse(text: string): unknown {
    try {
      return JSON.parse(text)
    } catch {
      return undefined
    }
  }

  // ---- MQTT -----------------------------------------------------------------------

  private mqttStop(): void {
    if (this.#mqtt) {
      this.#mqtt.removeAllListeners()
      this.#mqtt.on('error', () => undefined)
      this.#mqtt.end(true)
      this.#mqtt = undefined
    }
    this.#mqttConnected = false
  }

  /** GET a topics endpoint and subscribe to its `all` topic. Topic names are never cached or hardcoded. */
  private async subscribeFrom(path: string): Promise<boolean> {
    const res = await this.vtnCall('GET', path)
    if (res.status !== 200) {
      await this.failHttp('CONNECTING_MQTT', path, res.status)
      return false
    }
    const json = OpenAdrVen.parse(res.text)
    const all = str(isObj(json) ? json.topics : undefined, 'all')
    if (!all || !this.#mqtt) {
      this.fail('CONNECTING_MQTT', `Could not subscribe using ${path}`)
      return false
    }
    this.#mqtt.subscribe(all, { qos: 1 })
    log.info('openadr', `Subscribed to ${all}`)
    return true
  }

  // ---- state machine steps --------------------------------------------------------
  // Each step does one state's work and returns how long to wait (ms) before
  // stepping again. A failed step calls fail()/failHttp(), which moves to BACKOFF.

  private async stepAuthenticate(): Promise<number> {
    const status = await this.authenticate()
    if (status !== 200) {
      if (status === VTN_NO_RESPONSE) this.fail('AUTHENTICATING', `POST /auth/token: no response from VTN (${this.#httpErr})`)
      else if (OpenAdrVen.isRedirect(status)) await this.failHttp('AUTHENTICATING', 'POST /auth/token', status)
      else this.fail('AUTHENTICATING', `POST /auth/token: HTTP ${status}`)
      return 0
    }
    this.setState('REGISTERING_VEN')
    return 0
  }

  /** Contract step 2: find the ven by name, or create it. */
  private async stepRegisterVen(): Promise<number> {
    let res = await this.vtnCall('GET', `/vens?venName=${encodeURIComponent(this.#run.ven_name)}`)
    if (res.status !== 200) {
      await this.failHttp('REGISTERING_VEN', 'GET /vens', res.status)
      return 0
    }
    const list = OpenAdrVen.parse(res.text)
    let ven: unknown = Array.isArray(list) ? list[0] : undefined
    if (!ven) {
      const body = JSON.stringify({ objectType: 'VEN_VEN_REQUEST', venName: this.#run.ven_name })
      res = await this.vtnCall('POST', '/vens', body)
      if (res.status !== 201 && res.status !== 200) {
        await this.failHttp('REGISTERING_VEN', 'POST /vens', res.status)
        return 0
      }
      ven = OpenAdrVen.parse(res.text)
      this.activity('info', `Created ven ${this.#run.ven_name}`)
    }
    const id = str(ven, 'id')
    if (!id) {
      this.fail('REGISTERING_VEN', 'VTN returned a ven without an id')
      return 0
    }
    await this.setId('venId', id)

    // The VTN stamps the ven with the program it belongs to.
    this.#programTarget = ''
    const targets = isObj(ven) && Array.isArray(ven.targets) ? ven.targets : []
    for (const t of targets) {
      if (typeof t === 'string' && t.startsWith('PROGRAM_NAME:')) {
        this.#programTarget = t.slice(0, 95)
        break
      }
    }
    this.setState('CONNECTING_MQTT')
    return 0
  }

  /**
   * Contract steps 3 and 4: connect to the broker from GET /notifiers (client ID
   * = venName), then subscribe to the ven's event and program topics. A VTN that
   * offers no broker sends no notifications, so this step is skipped.
   */
  private async stepConnectMqtt(): Promise<number> {
    if (!this.#mqtt) {
      let uri = ''
      const override = this.#run.mqtt_host_override
      if (override) uri = override.includes('://') ? override : `mqtt://${override}:1883`
      else {
        const res = await this.vtnCall('GET', '/notifiers')
        if (res.status !== 200) {
          await this.failHttp('CONNECTING_MQTT', 'GET /notifiers', res.status)
          return 0
        }
        const json = OpenAdrVen.parse(res.text)
        const uris = isObj(json) && isObj(json.mqtt) && Array.isArray(json.mqtt.uris) ? json.mqtt.uris : []
        if (typeof uris[0] === 'string') uri = uris[0]
        if (!uri) {
          this.activity('info', 'VTN offers no MQTT broker, continuing without notifications')
          this.setState('DISCOVERING')
          return 0
        }
      }

      this.#mqttErrorLogged = false
      try {
        const client = mqtt.connect(uri, { clientId: this.#run.ven_name, reconnectPeriod: 5000, connectTimeout: MQTT_CONNECT_TIMEOUT_S * 1000 })
        this.#mqtt = client
        client.on('connect', () => {
          this.#mqttErrorLogged = false
          this.#mqttConnected = true
          this.#mqttConnGen++
          this.activity('mqtt', 'Connected to broker')
          this.wake()
        })
        client.on('close', () => {
          // Also fires for every failed reconnect attempt; only report the edge.
          if (this.#mqttConnected) {
            this.#mqttConnected = false
            this.activity('mqtt', 'Disconnected from broker')
          }
        })
        client.on('error', err => {
          if (this.#mqttErrorLogged) return
          this.#mqttErrorLogged = true
          const code = (err as Error & { code?: string | number }).code
          this.activity('mqtt', typeof code === 'number' ? `Broker refused the connection (code ${code})` : `Broker connection failed: ${err.message}`)
        })
        client.on('message', topic => {
          // Notifications are only a nudge: the truth is re-read over REST.
          this.activity('mqtt', `Notification on ${topic}`)
          this.#resyncPending = true
          this.wake()
        })
      } catch (e) {
        this.mqttStop()
        this.fail('CONNECTING_MQTT', `Could not start MQTT client for ${uri}: ${(e as Error).message}`)
        return 0
      }
      this.#mqttDeadline = nowUnix() + MQTT_CONNECT_TIMEOUT_S
      this.activity('mqtt', `Connecting to ${uri}`)
    }

    if (!this.#mqttConnected) {
      if (nowUnix() > this.#mqttDeadline) {
        // Drop the client so the next attempt re-reads the broker address.
        this.mqttStop()
        this.fail('CONNECTING_MQTT', 'MQTT broker did not accept the connection')
        return 0
      }
      return 500
    }

    const gen = this.#mqttConnGen
    if (!(await this.subscribeFrom(`/notifiers/mqtt/topics/vens/${this.#venId}/events`))) return 0
    if (!(await this.subscribeFrom(`/notifiers/mqtt/topics/vens/${this.#venId}/programs`))) return 0
    this.#subGen = gen
    this.setState('DISCOVERING')
    return 0
  }

  /** True if the event asks for a DEMAND forecast report. */
  private static eventWantsForecast(event: unknown): boolean {
    const descs = isObj(event) && Array.isArray(event.reportDescriptors) ? event.reportDescriptors : []
    return descs.some(d => {
      const payload = str(d, 'payloadType')
      const reading = str(d, 'readingType')
      return payload === 'FORECAST' && (!reading || reading === 'DEMAND')
    })
  }

  /** Contract steps 5 and 6: find the program and the event that requests the forecast. */
  private async stepDiscover(): Promise<number> {
    if (!this.#programTarget) {
      this.fail('REGISTERING_VEN', 'The ven has no PROGRAM_NAME target, so there is no program to report to')
      return 0
    }
    let res = await this.vtnCall('GET', `/programs?targets=${encodeURIComponent(this.#programTarget)}`)
    if (res.status !== 200) {
      await this.failHttp('DISCOVERING', 'GET /programs', res.status)
      return 0
    }
    const programs = OpenAdrVen.parse(res.text)
    const program = Array.isArray(programs) ? programs[0] : undefined
    const programId = str(program, 'id')
    if (!programId) {
      this.fail('DISCOVERING', `No program found for ${this.#programTarget}`)
      return 0
    }
    this.#programName = (str(program, 'programName') ?? '').slice(0, 63)
    await this.setId('programId', programId)

    // Subscribe to the program's event topic once per connection, if there is one.
    if (this.#mqtt && (this.#programSubGen !== this.#subGen || this.#programSubId !== this.#programId)) {
      if (!(await this.subscribeFrom(`/notifiers/mqtt/topics/programs/${this.#programId}/events`))) return 0
      this.#programSubGen = this.#subGen
      this.#programSubId = this.#programId
    }

    res = await this.vtnCall('GET', `/events?programId=${encodeURIComponent(this.#programId)}`)
    if (res.status !== 200) {
      await this.failHttp('DISCOVERING', 'GET /events', res.status)
      return 0
    }
    const events = OpenAdrVen.parse(res.text)
    const event = Array.isArray(events) ? events.find(e => OpenAdrVen.eventWantsForecast(e)) : undefined
    const eventId = str(event, 'id')
    if (!eventId) {
      await this.setId('eventId', '')
      this.fail('DISCOVERING', `Program ${this.#programName} has no event requesting a DEMAND forecast`)
      return 0
    }
    await this.setId('eventId', eventId)

    // The backoff is only relaxed by a report that gets through (or a restart).
    this.#lastError = ''
    this.setState('RUNNING')
    return 0
  }

  // ---- reports --------------------------------------------------------------------

  /** A day's forecast demand in kW per local hour (positive is import) for `source`, or null if none is stored. */
  private async forecastDemandKw(source: string, date: string): Promise<{ kw: number[]; used: string } | null> {
    const hourly = async (kind: 'surplus' | 'consumption') => {
      const recs = await this.storage.forecasts.read(kind, date)
      return recs && recs.length === HOURS_PER_DAY ? recs.map(r => r.mw / 1000) : null // W
    }
    let used: string
    if (source !== 'gross') {
      const w = await hourly('surplus')
      if (w) return { kw: w.map(v => -v / 1000), used: 'net' }
      used = 'gross_fallback'
    } else used = 'gross'
    const w = await hourly('consumption')
    return w ? { kw: w.map(v => v / 1000), used } : null
  }

  /** The demand forecast the VEN reports for a local day, in W per hour (positive is import). */
  async forecastDemandW(date: string): Promise<{ w: number[]; source: string; enabled: boolean } | null> {
    const r = await this.forecastDemandKw(this.#cfg.forecast_source, date)
    return r ? { w: r.kw.map(k => k * 1000), source: r.used, enabled: this.#cfg.enabled } : null
  }

  /** Average grid power in kW over the hour starting at `hourStart`, from the minute log. */
  private async actualDemandKw(hourStart: number): Promise<number | null> {
    const recs = await this.storage.series.readMinutes(GRID_STREAM, localDate(hourStart))
    let sum = 0
    let n = 0
    for (const r of recs ?? []) {
      if (r.t >= hourStart && r.t < hourStart + 3600) {
        sum += r.mw
        n++
      }
    }
    return n ? sum / n / 1e6 : null
  }

  private static interval(id: number, start: number, payloadType: string, kw: number) {
    return {
      id,
      intervalPeriod: { start: formatUtc(start), duration: 'PT1H' },
      payloads: [{ type: payloadType, values: [Math.round(kw * 1000) / 1000] }],
    }
  }

  /** A report body (contract step 7), named after the UTC hour `nameTime`. */
  private reportBody(namePrefix: string, nameTime: number, payloadType: string, intervals: unknown[]) {
    return {
      eventId: this.#eventId,
      clientName: this.#run.ven_name,
      reportName: `${namePrefix} ${formatUtc(nameTime).slice(0, 13)}`,
      payloadDescriptors: [{ payloadType, readingType: 'DEMAND', units: 'KW' }],
      resources: [{ resourceName: 'AGGREGATED_REPORT', intervals }],
    }
  }

  private async reportPost(body: unknown, label: string): Promise<ReportResult> {
    const res = await this.vtnCall('POST', '/reports', JSON.stringify(body))
    if (res.status > 0) {
      this.#lastReportTs = nowUnix()
      this.#lastReportHttp = res.status
    }
    if (res.status === 201 || res.status === 200) {
      this.#retriedAfter404 = false
      this.#backoffS = BACKOFF_INITIAL_S
      this.#failCount = 0
      this.#lastError = ''
      this.activity('report', `${label}: HTTP ${res.status}`)
      return 'sent'
    }
    if (res.status === 404) {
      // The event, program or ven is gone (the VTN may have been reset). Register
      // and discover again, then retry once; a second 404 waits for the next tick.
      this.activity('report', `${label}: HTTP 404, re-registering`)
      this.#lastError = 'POST /reports: HTTP 404, cached IDs cleared'
      await this.clearIds()
      if (this.#retriedAfter404) {
        const now = nowUnix()
        this.#forecastHour = this.#actualHour = now - (now % 3600)
        this.#sendNow = false
      }
      this.#retriedAfter404 = !this.#retriedAfter404
      this.setState('REGISTERING_VEN')
      return 'failed'
    }
    this.activity('report', `${label}: ${res.status < 0 ? 'not sent' : 'rejected'}`)
    await this.failHttp('RUNNING', 'POST /reports', res.status)
    return 'failed'
  }

  /** Forecast for today's local day: one PT1H interval per hour slot from local midnight (23 or 25 on a DST day). */
  private async sendForecast(now: number): Promise<ReportResult> {
    const date = localDate(now)
    const starts = openadrDaySlots(date)
    const f = starts.length ? await this.forecastDemandKw(this.#run.forecast_source, date) : null
    this.#sourceUsed = f ? f.used : ''
    if (!f) {
      this.#lastError = 'No forecast stored for today'
      this.activity('error', `No forecast stored for ${date}, nothing sent`)
      return 'skipped'
    }
    // On the 25-hour day the repeated hour reads its record twice; on the 23-hour day one is unused.
    const intervals = starts.map((s, i) => OpenAdrVen.interval(i, s, 'FORECAST', f.kw[localHour(s)]))
    const used = f.used === 'gross_fallback' ? 'gross (no surplus forecast)' : f.used
    return this.reportPost(this.reportBody('Forecast', now, 'FORECAST', intervals), `Forecast, ${starts.length} intervals, ${used}`)
  }

  /** Actual for the hour that just completed. */
  private async sendActual(hourStart: number): Promise<ReportResult> {
    const kw = await this.actualDemandKw(hourStart)
    if (kw === null) {
      this.activity('info', `No grid data for ${formatUtc(hourStart)}, actual not sent`)
      return 'skipped'
    }
    const body = this.reportBody('Actual', hourStart, 'DIRECT_READ', [OpenAdrVen.interval(0, hourStart, 'DIRECT_READ', kw)])
    return this.reportPost(body, `Actual for ${formatUtc(hourStart)}`)
  }

  /** RUNNING: post both reports once per hour, a few seconds after the hour, and straight away the first time. */
  private async stepRunning(): Promise<number> {
    let now = nowUnix()
    const hour = now - (now % 3600)
    const due = now >= hour + REPORT_DELAY_S || this.#forecastHour === 0

    if (this.#sendNow || (due && this.#forecastHour !== hour)) {
      const onDemand = this.#sendNow
      this.#sendNow = false
      if ((await this.sendForecast(now)) === 'failed') {
        this.#sendNow = onDemand // still owed once the VEN is running again
        return 0
      }
      if (due) this.#forecastHour = hour
    }
    if (due && this.#actualHour !== hour) {
      if ((await this.sendActual(hour - 3600)) === 'failed') return 0
      this.#actualHour = hour
    }

    const next = (this.#forecastHour === hour ? hour + 3600 : hour) + REPORT_DELAY_S
    this.#nextReportTs = next
    now = nowUnix()
    return next > now ? (next - now) * 1000 : 0
  }

  private async step(): Promise<number> {
    switch (this.#state) {
      case 'DISABLED':
        return Infinity
      case 'WAIT_TIME_SYNC':
        if (!clockIsSet()) return 2000
        this.setState('AUTHENTICATING')
        return 0
      case 'AUTHENTICATING':
        return this.stepAuthenticate()
      case 'REGISTERING_VEN':
        return this.stepRegisterVen()
      case 'CONNECTING_MQTT':
        return this.stepConnectMqtt()
      case 'DISCOVERING':
        return this.stepDiscover()
      case 'RUNNING':
        return this.stepRunning()
      case 'BACKOFF': {
        const now = nowUnix()
        if (now < this.#retryTs) return (this.#retryTs - now) * 1000
        this.setState(this.#resumeState)
        return 0
      }
    }
  }

  // ---- task -----------------------------------------------------------------------

  /** (Re)start the state machine from the saved config. */
  private restart(): void {
    this.mqttStop()
    this.#token = undefined
    this.#run = { ...this.#cfg }
    this.#lastError = ''
    this.#sourceUsed = ''
    this.#backoffS = BACKOFF_INITIAL_S
    this.#failCount = 0
    this.#forecastHour = 0 // post a forecast as soon as the VEN is running again
    this.#sendNow = false
    this.#retriedAfter404 = false
    this.#resyncPending = false
    if (!this.#run.enabled) this.setState('DISABLED')
    else if (!this.#run.vtn_base_url) {
      this.#lastError = 'VTN base URL is not set'
      this.setState('DISABLED')
    } else this.setState('WAIT_TIME_SYNC')
  }

  private async handleCmd(cmd: Cmd): Promise<void> {
    switch (cmd) {
      case 'restart':
        this.restart()
        break
      case 'reset':
        await this.clearIds()
        this.activity('info', 'Registration reset, cached IDs cleared')
        this.restart()
        break
      case 'send_now':
        if (this.#state === 'DISABLED') this.activity('info', 'Send now ignored: OpenADR is disabled')
        else {
          this.#sendNow = true
          if (this.#state !== 'RUNNING') this.activity('info', 'Forecast will be sent once the VEN is running')
        }
        break
      case 'wake':
        break
    }
  }

  /** React to what the MQTT client has flagged since the last step. */
  private handleMqttFlags(): void {
    const state = this.#state === 'BACKOFF' ? this.#resumeState : this.#state
    const pastMqtt = state === 'DISCOVERING' || state === 'RUNNING'
    // The broker connection was re-established: subscriptions are gone, and
    // anything may have changed. Re-run registration (contract recovery 3).
    if (pastMqtt && this.#mqttConnected && this.#mqttConnGen !== this.#subGen) {
      this.#resyncPending = false
      this.activity('mqtt', 'Reconnected, re-subscribing and resyncing')
      this.setState('REGISTERING_VEN')
      return
    }
    if (this.#resyncPending) {
      this.#resyncPending = false
      if (this.#state === 'RUNNING') this.setState('DISCOVERING')
      else if (this.#state === 'BACKOFF') this.#retryTs = 0 // it may be what we were waiting for
    }
  }

  private wake(): void {
    this.#wake?.()
  }

  private post(cmd: Cmd): void {
    this.#queue.push(cmd)
    this.wake()
  }

  private waitFor(ms: number): Promise<void> {
    if (this.#queue.length || this.#stopped) return Promise.resolve()
    return new Promise(resolve => {
      const t = Number.isFinite(ms) ? setTimeout(done, ms) : undefined
      function done() {
        clearTimeout(t)
        resolve()
      }
      this.#wake = done
    })
  }

  private async task(): Promise<void> {
    this.restart()
    while (!this.#stopped) {
      try {
        this.handleMqttFlags()
        let wait = await this.step()
        if (wait > MAX_STEP_WAIT_MS && this.#state !== 'DISABLED') wait = MAX_STEP_WAIT_MS
        await this.waitFor(wait)
        this.#wake = undefined
        while (this.#queue.length && !this.#stopped) await this.handleCmd(this.#queue.shift()!)
      } catch (e) {
        log.warn('openadr', `VEN step failed: ${(e as Error).message}`)
        await this.waitFor(MAX_STEP_WAIT_MS)
      }
    }
  }

  // ---- public API -----------------------------------------------------------------

  /** Config, with `secret_set` in place of the client secret. */
  configJson() {
    const c = this.#cfg
    return {
      enabled: c.enabled,
      vtn_base_url: c.vtn_base_url,
      client_id: c.client_id,
      secret_set: c.client_secret !== '',
      ven_name: c.ven_name,
      forecast_source: c.forecast_source,
      mqtt_host_override: c.mqtt_host_override,
    }
  }

  /**
   * Apply a config object (same keys as configJson, plus `client_secret`), save
   * it and restart the state machine. Absent keys keep their value, as does an
   * empty `client_secret`. False if a value is malformed.
   */
  async configUpdate(body: unknown): Promise<boolean> {
    if (!isObj(body)) return false
    const cfg: VenConfig = { ...this.#cfg }
    if ('enabled' in body) {
      if (typeof body.enabled !== 'boolean') return false
      cfg.enabled = body.enabled
    }
    let secret = ''
    for (const key of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
      if (!(key in body)) continue
      const v = body[key]
      if (typeof v !== 'string' || v.length > LIMITS[key]) return false
      if (key === 'client_secret') secret = v
      else (cfg as unknown as Record<string, string>)[key] = v
    }
    if (secret) cfg.client_secret = secret // an empty secret keeps the stored one
    if (!cfg.ven_name) cfg.ven_name = defaultVenName()
    if (cfg.forecast_source !== 'net' && cfg.forecast_source !== 'gross') return false
    if (cfg.vtn_base_url && !cfg.vtn_base_url.startsWith('http://') && !cfg.vtn_base_url.startsWith('https://')) return false

    await this.storage.documents.put(CONFIG_DOC, cfg)
    this.#cfg = cfg
    this.post('restart')
    return true
  }

  /** Post the forecast report as soon as the VEN is running. */
  sendNowCmd(): void {
    this.post('send_now')
  }

  /** Forget the cached ven/program/event IDs and register again. */
  resetCmd(): void {
    this.post('reset')
  }
}
