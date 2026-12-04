// mDNS responder: makes the server reachable as <hostname>.local (default
// home-energy-manager.local) and advertises the web UI as an _http._tcp
// service — what the firmware's (commented-out) mdns_hostname_set /
// mdns_service_add in main.cpp were for.
//
// One socket per IPv4 interface, so each answer goes out on the interface the
// query arrived on and carries that interface's own addresses (a multi-homed
// host must not hand a LAN client its Docker/Hyper-V bridge address).
// Sockets share UDP 5353 with matter.js's own mDNS and the OS responder
// (SO_REUSEADDR). The interface list is rescanned periodically so DHCP
// changes and late-arriving interfaces are picked up.

import makeMdns from 'multicast-dns'
import os from 'node:os'
import { log } from '../util/log.js'

type Mdns = ReturnType<typeof makeMdns>
type Answer = Parameters<Mdns['respond']>[0] extends infer P ? (P extends { answers?: (infer A)[] } ? A : never) : never

export interface MdnsConfig {
  /** Host label without ".local"; empty disables the responder. */
  hostname: string
  /** DNS-SD instance name for the _http._tcp service. */
  instanceName: string
  httpPort: number
}

const TTL_HOST = 120
const TTL_SERVICE = 4500
const RESCAN_MS = 30_000
const HTTP_SERVICE = '_http._tcp.local'
const SERVICES_ENUM = '_services._dns-sd._udp.local'

interface Iface {
  name: string
  ipv4: string
  netmask: string
  ipv6: string[]
}

/** Non-internal interfaces with an IPv4 address, plus their IPv6 addresses. */
export function scanInterfaces(): Iface[] {
  const out: Iface[] = []
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    const list = (addrs ?? []).filter(a => !a.internal)
    const ipv6 = list.filter(a => a.family === 'IPv6').map(a => a.address.split('%')[0])
    for (const a of list) if (a.family === 'IPv4') out.push({ name, ipv4: a.address, netmask: a.netmask, ipv6 })
  }
  return out
}

const toInt = (ip: string) => ip.split('.').reduce((acc, o) => ((acc << 8) | Number(o)) >>> 0, 0)

export function sameSubnet(a: string, b: string, netmask: string): boolean {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(a) || !/^\d+\.\d+\.\d+\.\d+$/.test(b)) return false
  const m = toInt(netmask)
  return (toInt(a) & m) === (toInt(b) & m)
}

/** DNS-SD instance labels may contain spaces etc.; only dots need escaping here. */
const instanceFqdn = (instance: string) => `${instance.replace(/\./g, '\\.')}.${HTTP_SERVICE}`

/** Build the response for one query (empty when nothing asked is ours). Exported for tests. */
export function answerQuery(
  questions: { name: string; type: string }[],
  cfg: MdnsConfig,
  iface: Pick<Iface, 'ipv4' | 'ipv6'>,
): { answers: Answer[]; additionals: Answer[] } {
  const host = `${cfg.hostname}.local`.toLowerCase()
  const instance = instanceFqdn(cfg.instanceName)
  const answers: Answer[] = []
  const additionals: Answer[] = []
  const hostA = (): Answer[] => [{ name: host, type: 'A', ttl: TTL_HOST, flush: true, data: iface.ipv4 } as Answer]
  const hostAAAA = (): Answer[] =>
    iface.ipv6.map(ip => ({ name: host, type: 'AAAA', ttl: TTL_HOST, flush: true, data: ip }) as Answer)
  const srv = { name: instance, type: 'SRV', ttl: TTL_HOST, flush: true, data: { port: cfg.httpPort, target: host, priority: 0, weight: 0 } } as Answer
  const txt = { name: instance, type: 'TXT', ttl: TTL_SERVICE, flush: true, data: ['path=/'] } as Answer

  for (const q of questions) {
    const name = q.name.toLowerCase()
    const any = q.type === 'ANY'
    if (name === host) {
      if (any || q.type === 'A') answers.push(...hostA())
      if (any || q.type === 'AAAA') answers.push(...hostAAAA())
    } else if (name === HTTP_SERVICE.toLowerCase() && (any || q.type === 'PTR')) {
      answers.push({ name: HTTP_SERVICE, type: 'PTR', ttl: TTL_SERVICE, data: instance } as Answer)
      additionals.push(srv, txt, ...hostA(), ...hostAAAA())
    } else if (name === instance.toLowerCase()) {
      if (any || q.type === 'SRV') answers.push(srv)
      if (any || q.type === 'TXT') answers.push(txt)
      additionals.push(...hostA(), ...hostAAAA())
    } else if (name === SERVICES_ENUM && (any || q.type === 'PTR')) {
      answers.push({ name: SERVICES_ENUM, type: 'PTR', ttl: TTL_SERVICE, data: HTTP_SERVICE } as Answer)
    }
  }
  return { answers, additionals: answers.length ? additionals : [] }
}

export class MdnsResponder {
  #sockets = new Map<string, { mdns: Mdns; iface: Iface }>()
  #timer: NodeJS.Timeout | undefined

  constructor(private cfg: MdnsConfig) {}

  start(): void {
    if (!this.cfg.hostname) return
    this.rescan()
    this.#timer = setInterval(() => this.rescan(), RESCAN_MS)
    log.info('mdns', `Responding as ${this.cfg.hostname}.local (http://${this.cfg.hostname}.local:${this.cfg.httpPort})`)
  }

  async stop(): Promise<void> {
    clearInterval(this.#timer)
    for (const key of [...this.#sockets.keys()]) await this.close(key, true)
  }

  private rescan(): void {
    const current = new Map(scanInterfaces().map(i => [`${i.name}/${i.ipv4}`, i]))
    for (const key of [...this.#sockets.keys()]) if (!current.has(key)) void this.close(key, true)
    for (const [key, iface] of current) {
      const existing = this.#sockets.get(key)
      if (existing) {
        existing.iface = iface // IPv6 set may have changed
        continue
      }
      this.open(key, iface)
    }
  }

  private open(key: string, iface: Iface): void {
    let mdns: Mdns
    try {
      mdns = makeMdns({ interface: iface.ipv4, bind: '0.0.0.0', reuseAddr: true, loopback: true })
    } catch (e) {
      log.warn('mdns', `Cannot open mDNS on ${iface.name} (${iface.ipv4}): ${(e as Error).message}`)
      return
    }
    const entry = { mdns, iface }
    this.#sockets.set(key, entry)
    mdns.on('error', (e: Error) => log.warn('mdns', `${iface.name} (${iface.ipv4}): ${e.message}`))
    mdns.on('warning', (e: Error) => log.debug('mdns', `${iface.name}: ${e.message}`))
    mdns.on('ready', () => this.announce(entry.mdns, entry.iface, TTL_HOST))
    mdns.on('query', (query, rinfo) => {
      // Every socket on 0.0.0.0:5353 may see every query: answer only for the querier's subnet.
      if (!sameSubnet(rinfo.address, entry.iface.ipv4, entry.iface.netmask)) return
      const { answers, additionals } = answerQuery(query.questions, this.cfg, entry.iface)
      if (!answers.length) return
      if (rinfo.port !== 5353) {
        // Legacy unicast query (e.g. a plain DNS client): reply directly, echoing id and questions.
        mdns.respond({ id: query.id, questions: query.questions, answers, additionals } as never, rinfo)
      } else {
        mdns.respond({ answers, additionals })
      }
    })
  }

  /** Unsolicited announcement (ttl > 0) or goodbye (ttl 0). */
  private announce(mdns: Mdns, iface: Iface, ttl: number): void {
    const { answers, additionals } = answerQuery(
      [
        { name: `${this.cfg.hostname}.local`, type: 'ANY' },
        { name: HTTP_SERVICE, type: 'PTR' },
      ],
      this.cfg,
      iface,
    )
    const all = [...answers, ...additionals].map(r => (ttl === 0 ? { ...r, ttl: 0 } : r))
    mdns.respond({ answers: all as Answer[] }, () => undefined)
  }

  private close(key: string, goodbye: boolean): Promise<void> {
    const entry = this.#sockets.get(key)
    if (!entry) return Promise.resolve()
    this.#sockets.delete(key)
    if (goodbye) {
      try {
        this.announce(entry.mdns, entry.iface, 0)
      } catch {
        /* socket may already be gone */
      }
    }
    return new Promise(resolve => setTimeout(() => entry.mdns.destroy(() => resolve()), goodbye ? 100 : 0))
  }
}
