// Entry point. Startup order mirrors firmware main.cpp: storage and persisted
// state first, then the Matter controller, logging, scheduled jobs, and
// finally the HTTP server.

import { loadConfig } from './config.js'

const config = loadConfig()
// Must be set before any Date work: every per-day file is keyed by local date.
process.env.TZ = config.timezone

const { Hems } = await import('./hems.js')
const { buildServer } = await import('./api/http.js')
const { log } = await import('./util/log.js')

const hems = new Hems(config)
await hems.load()
await hems.start()

const app = await buildServer(hems)
await app.listen({ port: config.httpPort, host: config.httpHost })
log.info('hems', `Listening on http://${config.httpHost}:${config.httpPort} (data: ${config.dataDir}, tz: ${config.timezone})`)

let stopping = false
async function shutdown(signal: string) {
  if (stopping) return
  stopping = true
  log.info('hems', `${signal} received; shutting down`)
  const force = setTimeout(() => process.exit(1), 10_000)
  force.unref()
  try {
    await app.close()
    await hems.stop()
  } catch (e) {
    log.error('hems', `Shutdown error: ${(e as Error).message}`)
  }
  process.exit(0)
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
