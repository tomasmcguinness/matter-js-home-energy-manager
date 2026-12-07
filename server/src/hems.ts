// Composition root: builds every service once and wires them together. The API
// layer, MCP server and jobs all receive this object.

import path from 'node:path'
import type { HemsConfig } from './config.js'
import { createStorage, type Storage } from './storage/index.js'
import { ValueCache } from './domain/valueCache.js'
import { Topology } from './domain/topology.js'
import { DeviceRegistry } from './domain/deviceRegistry.js'
import { TariffService } from './domain/tariff.js'
import { PowerLogger } from './domain/powerLogger.js'
import { EnergyAnalytics } from './domain/energy.js'
import { ForecastSolarProvider, type SolarForecastProvider } from './domain/solarForecast.js'
import { Jobs } from './domain/jobs.js'
import { MatterController } from './matter/controller.js'
import { MdnsResponder } from './net/mdnsResponder.js'
import { ApplianceStateService } from './domain/applianceState.js'
import { SubscriptionLog } from './domain/subscriptionLog.js'
import { OpenAdrVen } from './domain/openAdr.js'
import { log } from './util/log.js'

export class Hems {
  readonly storage: Storage
  readonly values = new ValueCache()
  readonly topology: Topology
  readonly devices: DeviceRegistry
  readonly tariff: TariffService
  readonly appliances: ApplianceStateService
  readonly subLog: SubscriptionLog
  readonly openAdr: OpenAdrVen
  readonly powerLogger: PowerLogger
  readonly energy: EnergyAnalytics
  readonly solarProvider: SolarForecastProvider
  readonly jobs: Jobs
  readonly matter: MatterController
  readonly mdns: MdnsResponder
  /** Broadcast hook set by the WebSocket server. */
  broadcast: (msg: unknown) => void = () => {}

  constructor(
    readonly config: HemsConfig,
    overrides: { storage?: Storage; solarProvider?: SolarForecastProvider } = {},
  ) {
    this.storage = overrides.storage ?? createStorage({ driver: config.storage.driver, dataDir: config.dataDir })
    this.topology = new Topology(this.storage.config, this.values)
    this.devices = new DeviceRegistry(this.storage.config)
    this.tariff = new TariffService(this.storage)
    this.appliances = new ApplianceStateService(this.storage, this.topology, this.values)
    this.subLog = new SubscriptionLog(this.storage)
    this.openAdr = new OpenAdrVen(this.storage, msg => this.broadcast(msg))
    this.powerLogger = new PowerLogger(this.storage, this.topology, this.values, () => this.appliances.logMinute())
    this.energy = new EnergyAnalytics(
      this.storage,
      this.tariff,
      () => this.powerLogger.streams(),
      this.values,
      () => new Map(this.topology.appliances().map(a => [a.graphId, a.name])),
    )
    this.solarProvider = overrides.solarProvider ?? new ForecastSolarProvider(config.solar)
    this.jobs = new Jobs(this)
    this.matter = new MatterController(
      { ...config.matter, storagePath: path.join(config.dataDir, 'matter') },
      this.devices,
      this.values,
      this.tariff,
    )
    this.mdns = new MdnsResponder({ hostname: config.mdns.hostname, instanceName: config.name, httpPort: config.httpPort })
    this.matter.onCommissioned = ({ vendorName, productName }) =>
      this.broadcast({ type: 'device_commissioned', data: { vendorName, productName } })
    this.matter.appliances = this.appliances
    this.matter.subLog = this.subLog
    const connected = (nodeId: number) => this.matter.isConnected(nodeId)
    this.appliances.setConnectivity(connected)
    this.tariff.prices.isConnected = connected
    this.subLog.setSubscribedNodes(() => this.matter.connectedNodes())

    // Re-derive the tariff source after any graph edit; subscribe to a newly assigned one.
    this.topology.on('changed', () => {
      if (this.tariff.refreshSource(this.topology)) {
        const src = this.tariff.source
        if (src && this.matter.started) void this.matter.ensureConnected(src.nodeId)
      }
      this.powerLogger.refreshStreams()
      // Linked appliance devices: make sure a newly linked node is connected and its state read.
      void this.appliances.refreshLinks().then(changed => {
        if (!this.matter.started) return
        for (const n of changed) if (this.appliances.linkedNodes().includes(n)) void this.matter.ensureConnected(n)
      })
    })
  }

  /** Load persisted state (no network, no timers). */
  async load(): Promise<void> {
    await this.topology.load()
    await this.devices.load()
    await this.tariff.load()
    this.tariff.refreshSource(this.topology)
    this.powerLogger.refreshStreams()
    await this.appliances.refreshLinks()
  }

  /** Start background work: Matter, logging timers, scheduled jobs. */
  async start(): Promise<void> {
    this.subLog.start() // BOOT before anything can subscribe
    if (this.config.matter.enabled) {
      try {
        await this.matter.start()
      } catch (e) {
        log.error('hems', `Matter controller failed to start: ${(e as Error).message}`)
      }
    } else {
      log.warn('hems', 'Matter disabled by configuration (HEMS_MATTER=0)')
    }
    this.tariff.prices.start()
    this.powerLogger.start()
    this.energy.start()
    this.jobs.start()
    await this.openAdr.start()
    try {
      this.mdns.start()
    } catch (e) {
      log.warn('hems', `mDNS responder failed to start: ${(e as Error).message}`)
    }
  }

  async stop(): Promise<void> {
    await this.mdns.stop()
    await this.openAdr.stop()
    this.jobs.stop()
    this.energy.stop()
    await this.powerLogger.stop()
    this.tariff.stop()
    await this.matter.stop()
    await this.subLog.stop()
  }

  /** Remove all devices, graph, history and fabric data. */
  async factoryReset(): Promise<void> {
    await this.openAdr.stop()
    this.energy.stop()
    this.jobs.stop()
    await this.powerLogger.stop()
    await this.matter.eraseAll()
    await this.storage.wipe()
    this.values.clear()
  }
}
