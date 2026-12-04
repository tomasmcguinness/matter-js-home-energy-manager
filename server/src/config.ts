// Runtime configuration. Sources, later overriding earlier:
//   1. defaults below
//   2. JSON file: $HEMS_CONFIG, else ./hems.config.json if present
//   3. environment variables (HEMS_*)
//
// The firmware hardcoded the site location / array size in solar_forecast.c;
// here it is configuration.

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { SolarSite } from './domain/solarForecast.js'
import type { MatterConfig } from './matter/controller.js'

export interface HemsConfig {
  /** HTTP port for the UI, REST API, WebSocket and MCP endpoint. */
  httpPort: number
  httpHost: string
  /** IANA timezone; all per-day data is keyed by local date in this zone. */
  timezone: string
  /** Root directory for all persisted data. */
  dataDir: string
  storage: { driver: 'json' }
  /** Built React UI to serve (ui/dist). */
  uiDir: string
  solar: SolarSite
  matter: Omit<MatterConfig, 'storagePath'> & { enabled: boolean }
  /** Display name reported to companion apps and in the mDNS service. */
  name: string
  /** mDNS host label: the UI is reachable at http://<hostname>.local. Empty disables. */
  mdns: { hostname: string }
}

const repoRoot = path.resolve(import.meta.dirname, '..', '..')

const DEFAULTS: HemsConfig = {
  httpPort: 8080,
  httpHost: '0.0.0.0',
  timezone: 'Europe/London',
  dataDir: path.join(repoRoot, 'data'),
  storage: { driver: 'json' },
  uiDir: path.join(repoRoot, 'ui', 'dist'),
  solar: { latitude: 52.423957, longitude: -1.7856016, declination: 45, azimuth: 0, kwp: 4.8 },
  matter: {
    enabled: true,
    fabricLabel: 'Home Energy Manager',
    fabricId: 112233,
    port: 5580,
    regulatoryCountryCode: 'XX',
  },
  name: 'Home Energy Manager',
  mdns: { hostname: 'home-energy-manager' },
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] }

function merge<T>(base: T, over: DeepPartial<T> | undefined): T {
  if (!over) return base
  const out = { ...base } as Record<string, unknown>
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue
    const b = (base as Record<string, unknown>)[k]
    out[k] = b && typeof b === 'object' && !Array.isArray(b) && typeof v === 'object' ? merge(b, v as never) : v
  }
  return out as T
}

function envNum(name: string): number | undefined {
  const v = process.env[name]
  if (v === undefined || v === '') return undefined
  const n = Number(v)
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`)
  return n
}

export function loadConfig(): HemsConfig {
  let fileCfg: DeepPartial<HemsConfig> | undefined
  const file = process.env.HEMS_CONFIG ?? path.resolve('hems.config.json')
  if (existsSync(file)) {
    fileCfg = JSON.parse(readFileSync(file, 'utf8')) as DeepPartial<HemsConfig>
  } else if (process.env.HEMS_CONFIG) {
    throw new Error(`Config file not found: ${file}`)
  }

  const env: DeepPartial<HemsConfig> = {
    httpPort: envNum('HEMS_HTTP_PORT'),
    httpHost: process.env.HEMS_HTTP_HOST,
    timezone: process.env.HEMS_TZ ?? process.env.TZ,
    dataDir: process.env.HEMS_DATA_DIR,
    uiDir: process.env.HEMS_UI_DIR,
    solar: {
      latitude: envNum('HEMS_SOLAR_LAT'),
      longitude: envNum('HEMS_SOLAR_LON'),
      declination: envNum('HEMS_SOLAR_TILT'),
      azimuth: envNum('HEMS_SOLAR_AZIMUTH'),
      kwp: envNum('HEMS_SOLAR_KWP'),
    },
    mdns: { hostname: process.env.HEMS_MDNS_HOSTNAME },
    matter: {
      enabled: process.env.HEMS_MATTER === undefined ? undefined : process.env.HEMS_MATTER !== '0',
      port: envNum('HEMS_MATTER_PORT'),
    },
  }
  const cfg = merge(merge(DEFAULTS, fileCfg), env)
  cfg.dataDir = path.resolve(cfg.dataDir)
  cfg.uiDir = path.resolve(cfg.uiDir)
  return cfg
}
