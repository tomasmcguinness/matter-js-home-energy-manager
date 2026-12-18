// Matter controller built on matter.js (replaces matter_controller.cpp,
// subscription_manager.cpp and commands/*).
//
// The HEM is a Matter *controller* only, as in the firmware: it commissions
// meters / inverter bridges / tariff sources into its own fabric, reads their
// endpoint structure, and keeps a subscription to each. matter.js maintains the
// subscriptions and a cached copy of every attribute; we mirror the attributes
// the HEMS uses into the ValueCache (same units as the firmware: mW, mV, mA,
// half-percent) and route Commodity Tariff / Commodity Price data to the tariff
// service.
//
// Uses the ServerNode + ControllerBehavior API (the legacy
// CommissioningController is deprecated in matter.js 0.18).

import {
  ChangeNotificationService,
  ClientNode,
  ControllerBehavior,
  Environment,
  Endpoint,
  NodeId,
  ServerNode,
  Seconds,
  StorageManager,
  VendorId,
} from '@matter/main'
import { FabricAuthority, FabricBuilder, FabricManager } from '@matter/protocol'
import { FabricId, ManualPairingCodeCodec, QrPairingCodeCodec } from '@matter/types'
import { asBuffer, nextCertificateIdFor, operationalGroupKey, type FirmwareFabric } from './fabricImport.js'
import type { DeviceRegistry, EndpointStructure } from '../domain/deviceRegistry.js'
import type { SemanticTag } from '../storage/types.js'
import type { TariffService } from '../domain/tariff.js'
import type { ValueCache } from '../domain/valueCache.js'
import { APPLIANCE_BEHAVIORS, type ApplianceStateService } from '../domain/applianceState.js'
import { SubEvent, type SubscriptionLog } from '../domain/subscriptionLog.js'
import {
  EPM_ACTIVE_CURRENT,
  EPM_ACTIVE_POWER,
  EPM_CLUSTER,
  EPM_VOLTAGE,
  PS_BAT_PERCENT,
  PS_CLUSTER,
} from '../domain/valueCache.js'
import { log } from '../util/log.js'
import { nowUnix } from '../util/time.js'

export interface MatterConfig {
  /** Directory for the fabric, credentials and peer cache. */
  storagePath: string
  fabricLabel: string
  /** Presented name, used as Basic Information NodeLabel when set (else fabricLabel). */
  nodeLabel?: string
  fabricId: number
  /** UDP port for Matter operational traffic. */
  port: number
  regulatoryCountryCode: string
}

export class CommissionError extends Error {
  constructor(
    readonly kind: 'invalid_code' | 'timeout' | 'failed' | 'busy',
    message: string,
  ) {
    super(message)
  }
}

export interface CommissioningWindow {
  manualCode: string
  qrCode: string
  timeout: number
}

/** Attributes mirrored into the ValueCache: behavior id -> attribute -> (cluster, attribute id). */
const MIRRORED: Record<string, { cluster: number; attrs: Record<string, number> }> = {
  electricalPowerMeasurement: {
    cluster: EPM_CLUSTER,
    attrs: { voltage: EPM_VOLTAGE, activeCurrent: EPM_ACTIVE_CURRENT, activePower: EPM_ACTIVE_POWER },
  },
  powerSource: { cluster: PS_CLUSTER, attrs: { batPercentRemaining: PS_BAT_PERCENT } },
}

const TARIFF_ATTRS = ['tariffInfo', 'tariffUnit', 'dayEntries', 'tariffPeriods', 'tariffComponents', 'currentDay', 'nextDay']
const PRICE_ATTRS = ['currency', 'tariffUnit', 'currentPrice', 'priceForecast']

const toNum = (v: unknown): number | undefined =>
  typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : undefined

/** One Descriptor TagList entry (SemanticTagStruct), or nothing if it is malformed. */
function toSemanticTag(raw: unknown): SemanticTag[] {
  const t = (raw ?? {}) as Record<string, unknown>
  const namespaceId = toNum(t.namespaceId)
  const tag = toNum(t.tag)
  if (namespaceId === undefined || tag === undefined) return []
  const out: SemanticTag = { namespaceId, tag }
  const mfgCode = toNum(t.mfgCode)
  if (mfgCode !== undefined) out.mfgCode = mfgCode
  if (typeof t.label === 'string' && t.label) out.label = t.label
  return [out]
}

/** Decode a QR ("MT:...") or manual (11/21-digit) pairing code. */
export function parsePairingCode(code: string): { passcode: number; discriminator?: number; shortDiscriminator?: number } {
  const trimmed = code.trim()
  try {
    if (trimmed.toUpperCase().startsWith('MT:')) {
      const qr = QrPairingCodeCodec.decode(trimmed)[0]
      return { passcode: qr.passcode, discriminator: qr.discriminator }
    }
    const manual = ManualPairingCodeCodec.decode(trimmed.replace(/[\s-]/g, ''))
    return { passcode: manual.passcode, discriminator: manual.discriminator, shortDiscriminator: manual.shortDiscriminator }
  } catch (e) {
    throw new CommissionError('invalid_code', `Invalid onboarding payload: ${(e as Error).message}`)
  }
}

export class MatterController {
  #server: ServerNode | undefined
  #statusTimer: NodeJS.Timeout | undefined
  #windowBusy = false
  /** Fires after a node is commissioned and interrogated. */
  onCommissioned?: (info: { nodeId: number; vendorName: string; productName: string }) => void
  /** Linked appliance devices (Operational State, Mode, Reachable reports). */
  appliances?: ApplianceStateService
  /** Subscription diagnostics. */
  subLog?: SubscriptionLog
  /** Last connection state seen per node, for established/terminated events. */
  #connected = new Map<number, boolean>()

  constructor(
    private config: MatterConfig,
    private registry: DeviceRegistry,
    private values: ValueCache,
    private tariff: TariffService,
  ) {}

  get started(): boolean {
    return this.#server !== undefined
  }

  /** Basic Information NodeLabel: the presented name if set, else the fabric label (max 32 chars). */
  #nodeLabel(): string {
    return (this.config.nodeLabel?.trim() || this.config.fabricLabel).slice(0, 32)
  }

  /** Create (but do not start) the controller node over the configured storage. */
  async #createNode(controllerExtra: Record<string, unknown> = {}): Promise<ServerNode> {
    const environment = Environment.default
    environment.vars.set('storage.path', this.config.storagePath)
    // matter.js logs at debug by default; MATTER_LOG_LEVEL=debug|info|notice|warn|error overrides.
    environment.vars.set('log.level', process.env.MATTER_LOG_LEVEL ?? 'notice')

    const node = (await ServerNode.create(ServerNode.RootEndpointWithoutGroupcast.with(ControllerBehavior), {
      environment,
      id: 'hems-controller',
      network: { port: this.config.port },
      commissioning: { enabled: false },
      basicInformation: {
        vendorName: 'Home Energy Manager',
        productName: 'HEMS Controller',
        nodeLabel: this.#nodeLabel(),
      },
      controller: { adminFabricLabel: this.config.fabricLabel, nodeIdAssignment: 'sequential', ...controllerExtra },
    } as never)) as ServerNode
    // Stored state wins over creation options; re-apply so a renamed HEM shows its new name.
    await node.set({ basicInformation: { nodeLabel: this.#nodeLabel() } } as never)
    return node

  }

  async start(): Promise<void> {
    // matter.js does not persist this option; the registry carries the sequence
    // (continuing the firmware's, after an import) so ids are never reused.
    const server = await this.#createNode({ nextNodeId: NodeId(this.registry.nextNodeId) })

    // Finds our fabric by its root certificate (an imported one included) and
    // issues the controller a fresh NOC; creates a new fabric on first run.
    const fabricAuthority = await server.env.load(FabricAuthority)
    await fabricAuthority.defaultFabric({
      adminFabricLabel: this.config.fabricLabel,
      adminFabricId: FabricId(BigInt(this.config.fabricId)),
    })

    const changes = server.env.get(ChangeNotificationService)
    changes.change.on(change => {
      try {
        if (change.kind === 'update') this.onUpdate(change.endpoint, change.behavior.id, change.properties)
        else if (change.kind === 'readable') this.seedEndpoint(change.endpoint)
        else if (change.kind === 'event') this.onEvent(change.endpoint, change.behavior.id, change.event.name, change.payload)
      } catch (e) {
        log.warn('matter', `Change handler failed: ${(e as Error).message}`)
      }
    })

    await server.start()
    this.#server = server
    log.info('matter', `Controller online; ${server.peers.commissioned.length} commissioned peer(s)`)

    for (const peer of server.peers.commissioned) {
      this.seedPeer(peer)
      this.adoptIfUnknown(peer)
    }
    this.#statusTimer = setInterval(() => this.refreshStatus(), 5000)
    this.refreshStatus()
  }

  /**
   * A peer the device registry does not know (e.g. one adopted from the
   * firmware's fabric) is interrogated once its structure has been read.
   */
  private adoptIfUnknown(peer: ClientNode): void {
    const nodeId = MatterController.peerNodeId(peer)
    if (nodeId === undefined || this.registry.find(nodeId)) return
    const run = () =>
      this.interrogate(nodeId)
        .then(info => log.info('matter', `Adopted node ${nodeId} (${info.vendorName} ${info.productName})`))
        .catch(e => log.warn('matter', `Reading node ${nodeId} failed: ${(e as Error).message}`))
    if (peer.lifecycle.isSeeded) void run()
    else peer.lifecycle.seeded.once(() => void run())
  }

  /**
   * Take over the ESP32 firmware's fabric: install its certificate authority
   * and fabric (same root, fabric id, controller node id and IPK) into empty
   * matter.js storage and register its devices as commissioned peers. Runs
   * offline — nothing is advertised or contacted; the next start() connects.
   */
  async importFirmwareFabric(f: FirmwareFabric): Promise<{ peers: number; compressedFabricId: string }> {
    if (this.#server) throw new Error('Stop the controller before importing a fabric')
    if (!f.icacKeyPair && !f.rootKeyPair) throw new Error('No CA key to issue certificates with')
    // Continue the firmware's node-id sequence so a re-used id never meets old history.
    const next = Math.max(f.nextNodeId ?? 1, ...f.nodeIds.map(n => n + 1))
    const server = await this.#createNode({ nextNodeId: NodeId(next) })
    try {
      const certs = server.env.get(StorageManager).createContext('certificates')
      if (Object.keys(await certs.values()).length > 0) {
        throw new Error('This data directory already has a Matter certificate authority; import into an empty one')
      }
      const u8 = (b: Buffer) => new Uint8Array(b)
      const kp = (k: { publicKey: Buffer; privateKey: Buffer }) => ({ publicKey: u8(k.publicKey), privateKey: u8(k.privateKey) })
      await certs.set({
        rootCertId: f.rootCertId,
        rootKeyIdentifier: u8(f.rootKeyIdentifier),
        rootCertBytes: u8(f.rcac),
        nextCertificateId: nextCertificateIdFor(f),
        rootKeyPair: kp(f.rootKeyPair),
        ...(f.icac && f.icacKeyPair && f.icacKeyIdentifier && f.icacCertId !== undefined
          ? { icacCertId: f.icacCertId, icacKeyPair: kp(f.icacKeyPair), icacKeyIdentifier: u8(f.icacKeyIdentifier), icacCertBytes: u8(f.icac) }
          : {}),
      } as never)

      const authority = await server.env.load(FabricAuthority)
      if (!asBuffer(authority.ca.rootCert).equals(f.rcac)) throw new Error('Imported CA did not load')
      if (authority.fabrics.length > 0) throw new Error('This data directory already has a controller fabric')

      const fabrics = server.env.get(FabricManager)
      const builder = await FabricBuilder.create(fabrics.crypto)
      await builder.setRootCert(u8(f.rcac))
      builder
        .setRootNodeId(NodeId(f.controllerNodeId))
        .setIdentityProtectionKey(u8(f.ipk))
        .setRootVendorId(VendorId(f.vendorId))
        .setLabel(this.config.fabricLabel)
      await builder.setOperationalCert(
        await authority.ca.generateNoc(builder.publicKey, FabricId(f.fabricId), NodeId(f.controllerNodeId)),
        authority.ca.icacCert,
      )
      const fabric = await builder.build(fabrics.allocateFabricIndex())

      // matter.js must derive the same identity the devices know.
      const cfid = Buffer.alloc(8)
      cfid.writeBigUInt64BE(BigInt(fabric.globalId))
      if (!cfid.equals(f.compressedFabricId)) throw new Error('Compressed fabric id mismatch after import')
      if (!asBuffer(fabric.operationalIdentityProtectionKey).equals(operationalGroupKey(f.ipk, f.compressedFabricId))) {
        throw new Error('Operational IPK mismatch after import')
      }
      fabrics.addFabric(fabric)
      await fabric.persist(false)

      for (const id of f.nodeIds) {
        const peer = await server.peers.forAddress(fabric.addressOf(NodeId(id)))
        await peer.set({ network: { autoSubscribe: true } } as never)
      }
      await this.registry.reserveNodeIdsBelow(next)
      log.info('matter', `Imported fabric ${cfid.toString('hex').toUpperCase()} with ${f.nodeIds.length} peer(s)`)
      return { peers: f.nodeIds.length, compressedFabricId: cfid.toString('hex').toUpperCase() }
    } finally {
      await server.close()
    }
  }

  async stop(): Promise<void> {
    clearInterval(this.#statusTimer)
    await this.#server?.close()
    this.#server = undefined
  }

  private get server(): ServerNode {
    if (!this.#server) throw new Error('Matter controller not started')
    return this.#server
  }

  // ---- peer helpers ---------------------------------------------------------------

  static peerNodeId(peer: ClientNode): number | undefined {
    const id = peer.peerAddress?.nodeId
    return id === undefined ? undefined : Number(id)
  }

  peer(nodeId: number): ClientNode | undefined {
    return this.#server?.peers.commissioned.find(p => MatterController.peerNodeId(p) === nodeId)
  }

  private peerOf(endpoint: Endpoint): ClientNode | undefined {
    let e: Endpoint | undefined = endpoint
    while (e && !(e instanceof ClientNode)) e = e.owner
    return e
  }

  /** All endpoints of a peer (the root node itself is endpoint 0). */
  private endpointsOf(peer: ClientNode): Endpoint[] {
    const out = new Map<number, Endpoint>()
    const visit = (e: Endpoint) => {
      const n = e.maybeNumber
      if (n === undefined || out.has(n)) return
      out.set(n, e)
      for (const child of e.parts) visit(child as Endpoint)
    }
    visit(peer as unknown as Endpoint)
    for (const e of peer.endpoints) visit(e as Endpoint)
    return [...out.values()].sort((a, b) => a.maybeNumber! - b.maybeNumber!)
  }

  /** Whether a node has a live subscription right now. */
  isConnected(nodeId: number): boolean {
    return this.peer(nodeId)?.lifecycle.isConnected ?? false
  }

  /** Nodes with a live subscription. */
  connectedNodes(): number[] {
    const out: number[] = []
    for (const peer of this.#server?.peers.commissioned ?? []) {
      const id = MatterController.peerNodeId(peer)
      if (id !== undefined && peer.lifecycle.isConnected) out.push(id)
    }
    return out
  }

  private refreshStatus(): void {
    for (const peer of this.#server?.peers.commissioned ?? []) {
      const id = MatterController.peerNodeId(peer)
      if (id === undefined) continue
      const up = peer.lifecycle.isConnected
      this.registry.setSubscribed(id, up)
      const was = this.#connected.get(id) ?? false
      if (up === was) continue
      this.#connected.set(id, up)
      if (up) {
        this.subLog?.record(id, SubEvent.ESTABLISHED)
        // Values reported before the drop were invalidated; re-read what matter.js holds.
        this.seedPeer(peer)
      } else {
        // As the firmware does when a subscription ends: what the cache holds is
        // no longer live, so pages and loggers stop treating it as current.
        this.subLog?.record(id, SubEvent.TERMINATED)
        this.values.invalidateNode(id)
      }
    }
  }

  // ---- value routing --------------------------------------------------------------

  private seedPeer(peer: ClientNode): void {
    for (const e of this.endpointsOf(peer)) this.seedEndpoint(e)
  }

  private seedEndpoint(endpoint: Endpoint): void {
    for (const behaviorId of [...Object.keys(MIRRORED), 'commodityTariff', 'commodityPrice', ...APPLIANCE_BEHAVIORS]) {
      this.onUpdate(endpoint, behaviorId, undefined)
    }
  }

  private onUpdate(endpoint: Endpoint, behaviorId: string, properties: string[] | undefined): void {
    const peer = this.peerOf(endpoint)
    const nodeId = peer ? MatterController.peerNodeId(peer) : undefined
    const endpointId = endpoint.maybeNumber
    if (nodeId === undefined || endpointId === undefined) return
    const state = endpoint.maybeStateOf(behaviorId) as Record<string, unknown> | undefined
    if (!state) return

    const mirrored = MIRRORED[behaviorId]
    if (mirrored) {
      const now = nowUnix()
      for (const [attr, attrId] of Object.entries(mirrored.attrs)) {
        if (properties && !properties.includes(attr)) continue
        const raw = state[attr]
        const v = toNum(raw)
        if (v !== undefined) this.values.set(nodeId, endpointId, mirrored.cluster, attrId, v, now)
        // A null report (e.g. the meter can't measure right now) drops the old value.
        else if (raw === null && properties) this.values.invalidate(nodeId, endpointId, mirrored.cluster, attrId)
      }
      return
    }
    if (APPLIANCE_BEHAVIORS.includes(behaviorId)) {
      this.appliances?.onState(nodeId, endpointId, behaviorId, state, properties)
      return
    }
    const pick = (names: string[]) => {
      const out: Record<string, unknown> = {}
      for (const n of names) if ((!properties || properties.includes(n)) && n in state) out[n] = state[n]
      return out
    }
    if (behaviorId === 'commodityTariff') this.tariff.onTariffState(nodeId, endpointId, pick(TARIFF_ATTRS))
    else if (behaviorId === 'commodityPrice') this.tariff.prices.onPriceState(nodeId, endpointId, pick(PRICE_ATTRS))
  }

  private onEvent(endpoint: Endpoint, behaviorId: string, eventName: string, payload: unknown): void {
    if (behaviorId !== 'commodityPrice' || eventName.toLowerCase() !== 'pricechange') return
    const peer = this.peerOf(endpoint)
    const nodeId = peer ? MatterController.peerNodeId(peer) : undefined
    const endpointId = endpoint.maybeNumber
    if (nodeId === undefined || endpointId === undefined) return
    this.tariff.prices.onPriceChangeEvent(nodeId, endpointId, payload)
  }

  // ---- operations -------------------------------------------------------------

  /** Commission a device that is already on the IP network from a QR or manual code. Returns its node id. */
  async commission(pairingCode: string): Promise<number> {
    const code = parsePairingCode(pairingCode)
    log.info('matter', 'Commissioning on-network device')
    let peer: ClientNode
    try {
      peer = await this.server.peers.commission({
        passcode: code.passcode,
        ...(code.discriminator !== undefined
          ? { discriminator: code.discriminator }
          : { shortDiscriminator: code.shortDiscriminator }),
        discoveryCapabilities: { onIpNetwork: true },
        timeout: Seconds(60),
        autoSubscribe: true,
        regulatoryCountryCode: this.config.regulatoryCountryCode,
        // Like the firmware (pairing_command.cpp), accept test/uncertified devices.
        onAttestationFailure: () => true,
      } as never)
    } catch (e) {
      const msg = (e as Error).message ?? String(e)
      if (/timeout|timed out|not found|no device/i.test(msg)) throw new CommissionError('timeout', `Commissioning timed out: ${msg}`)
      if (/in progress/i.test(msg)) throw new CommissionError('busy', msg)
      throw new CommissionError('failed', `Commissioning failed: ${msg}`)
    }
    const nodeId = MatterController.peerNodeId(peer)
    if (nodeId === undefined) throw new CommissionError('failed', 'Commissioned node has no operational address')
    const info = await this.interrogate(nodeId)
    this.seedPeer(peer)
    this.onCommissioned?.({ nodeId, ...info })
    log.info('matter', `Commissioned node ${nodeId} (${info.vendorName} ${info.productName})`)
    return nodeId
  }

  /**
   * Read the node's structure (Descriptor on every endpoint, BasicInformation on
   * the root, Bridged NodeLabel) into the device registry.
   */
  async interrogate(nodeId: number): Promise<{ vendorName: string; productName: string }> {
    const peer = this.peer(nodeId)
    if (!peer) throw new CommissionError('failed', `Node ${nodeId} not found`)
    if (!peer.lifecycle.isSeeded) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Timed out waiting for node structure')), 60_000)
        peer.lifecycle.seeded.once(() => {
          clearTimeout(t)
          resolve()
        })
      })
    }
    const basic = (peer.maybeStateOf('basicInformation') ?? {}) as Record<string, unknown>
    const info = {
      vendorName: typeof basic.vendorName === 'string' ? basic.vendorName : '',
      productName: typeof basic.productName === 'string' ? basic.productName : '',
    }
    const endpoints: EndpointStructure[] = []
    for (const e of this.endpointsOf(peer)) {
      const d = (e.maybeStateOf('descriptor') ?? {}) as Record<string, unknown>
      const bridged = (e.maybeStateOf('bridgedDeviceBasicInformation') ?? {}) as Record<string, unknown>
      const deviceTypes = Array.isArray(d.deviceTypeList)
        ? d.deviceTypeList.map(dt => toNum((dt as Record<string, unknown>).deviceType)).filter((x): x is number => x !== undefined)
        : []
      endpoints.push({
        endpointId: e.maybeNumber!,
        label: typeof bridged.nodeLabel === 'string' ? bridged.nodeLabel : '',
        deviceTypes,
        serverClusters: Array.isArray(d.serverList) ? d.serverList.map(Number) : [],
        parts: Array.isArray(d.partsList) ? d.partsList.map(Number) : [],
        tags: Array.isArray(d.tagList) ? d.tagList.flatMap(t => toSemanticTag(t)) : [],
      })
    }
    await this.registry.upsertFromInterrogation(nodeId, info, endpoints)
    return info
  }

  /** Remove the node from our fabric (RemoveFabric on the device), then locally. */
  async decommission(nodeId: number): Promise<void> {
    const peer = this.peer(nodeId)
    if (!peer) return
    await peer.decommission()
    this.values.forgetNode(nodeId)
    this.#connected.delete(nodeId)
    this.subLog?.record(nodeId, SubEvent.REMOVED)
  }

  /** Forget a node locally without talking to it (it is offline or unreachable). */
  async forget(nodeId: number): Promise<void> {
    const peer = this.peer(nodeId)
    if (peer) await peer.delete()
    this.values.forgetNode(nodeId)
    this.#connected.delete(nodeId)
    this.subLog?.record(nodeId, SubEvent.REMOVED)
  }

  /** Remove a node: decommission if reachable, else forget it locally. */
  async remove(nodeId: number): Promise<void> {
    try {
      await this.decommission(nodeId)
    } catch (e) {
      log.warn('matter', `Unpair of node ${nodeId} failed (${(e as Error).message}); forgetting locally`)
      await this.forget(nodeId)
    }
  }

  /** Open an Enhanced Commissioning Window so a second controller can join (multi-admin). */
  async openCommissioningWindow(nodeId: number, timeoutS = 900): Promise<CommissioningWindow> {
    if (this.#windowBusy) throw new CommissionError('busy', 'A commissioning window request is already in progress')
    const peer = this.peer(nodeId)
    if (!peer) throw new CommissionError('failed', `Node ${nodeId} not found`)
    this.#windowBusy = true
    try {
      const w = await peer.openEnhancedCommissioningWindow(Seconds(timeoutS))
      return { manualCode: w.manualPairingCode, qrCode: w.qrPairingCode, timeout: timeoutS }
    } catch (e) {
      const msg = (e as Error).message ?? String(e)
      if (/timeout|timed out/i.test(msg)) throw new CommissionError('timeout', "The device didn't respond in time")
      throw new CommissionError('failed', `Failed to open commissioning window: ${msg}`)
    } finally {
      this.#windowBusy = false
    }
  }

  /** Make sure a node's data is flowing (e.g. a newly assigned tariff source). */
  async ensureConnected(nodeId: number): Promise<void> {
    const peer = this.peer(nodeId)
    if (!peer) return
    if (!peer.lifecycle.isConnected) await peer.enable().catch(() => undefined)
    this.seedPeer(peer)
  }

  /** Delete every peer and the fabric data (factory reset). */
  async eraseAll(): Promise<void> {
    if (this.#server) {
      for (const peer of [...this.#server.peers.commissioned]) {
        await peer.delete().catch(() => undefined)
      }
      clearInterval(this.#statusTimer)
      await this.#server.erase()
      this.#server = undefined
    }
  }
}
